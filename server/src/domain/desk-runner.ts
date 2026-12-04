import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DeskReportStatusInputSchema, type DeskReportStatusInput, type Task } from '@pegas/contracts';
import type { SseHub } from '../api/sse-hub.js';
import type { PegasConfig } from '../config.js';
import type { ExecutorRegistry } from '../executor/registry.js';
import type { LocalMcpHub } from '../mcp/mcp-hub.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { DeskRepository } from '../storage/repositories/desk-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { RoleProfileLoader } from './profile-loader.js';
import { recordApprovalLock } from './approval-lock.js';
import { writeProgressCheckpoint } from './progress-checkpoint.js';
import { scanSingleDeskDir, type DeskTriggerEvent } from './desk-watcher.js';

export function buildDeskPatrolPrompt(ev: DeskTriggerEvent): string {
  const { desk, scan, prev, diff } = ev;
  const diffLines = [
    ...diff.added.map((f) => `+ ${f}`),
    ...diff.modified.map((f) => `~ ${f}`),
    ...diff.removed.map((f) => `- ${f}`),
  ];
  const fileNames = Object.keys(scan.manifest).sort();
  const prevBlock = prev
    ? [
        '## Previous Execution Snapshot (Semantic Comparison Rules)',
        `- Previous Status: ${prev.status}${prev.progress ? ` (progress: ${prev.progress})` : ''}`,
        prev.last_note ? `- Previous Note: ${prev.last_note}` : '',
        '- Semantic Rule: If only typos/punctuation changed and status was completed -> return status="skipped". If goal/scope/count changed -> re-execute as new task. If status was in_progress -> continue next batch.',
        '```markdown',
        prev.rule_snapshot.slice(0, 1500),
        '```',
      ].filter(Boolean).join('\n')
    : '## Previous Execution Snapshot\n(First patrol for this directory)';

  return [
    'System-triggered Desk Patrol (headless background run). Do NOT ask user questions or wait for replies.',
    `## Read-Only Rules (${desk.rules_filename}) — NEVER MODIFY THIS FILE`,
    scan.ruleText,
    `## Directory Diff (${scan.subdir})`,
    diffLines.length > 0 ? diffLines.join('\n') : '(No file diff; triggered by rule change or in_progress resume)',
    `Current files: ${fileNames.length > 0 ? fileNames.join(', ') : '(none)'}`,
    prevBlock,
    `## Output Rule`,
    `Write all generated artifacts strictly under "${join(scan.targetDir, desk.output_dirname)}". NEVER edit ${desk.rules_filename}.`,
    'At completion, call lazy MCP tool desk_report_status or end your final summary with JSON {"status":"completed|in_progress|skipped|failed","progress":"optional","note":"one-line summary"}.',
  ].join('\n\n');
}

function parseReportFromText(text: string): DeskReportStatusInput {
  const m = /\{[\s\S]*"status"\s*:\s*"(in_progress|completed|skipped|failed)"[\s\S]*\}/.exec(text);
  if (m?.[0]) {
    try {
      const parsed = DeskReportStatusInputSchema.safeParse(JSON.parse(m[0]));
      if (parsed.success) return parsed.data;
    } catch {
      // Fall through to default completed note
    }
  }
  return { status: 'completed', note: text.trim().slice(0, 200) || 'Desk patrol completed.' };
}

export class DeskRunner {
  readonly #reportsByRun = new Map<string, DeskReportStatusInput>();

  constructor(
    private readonly config: PegasConfig,
    private readonly deskRepo: DeskRepository,
    private readonly tasks: TaskRepository,
    private readonly executors: ExecutorRegistry,
    private readonly profiles: RoleProfileLoader,
    private readonly sse: SseHub,
    private readonly alwaysOn?: AlwaysOnRepository,
    private readonly mcpHub?: LocalMcpHub,
    private readonly runTimeoutMs = 5 * 60_000,
    private readonly ops?: OpsRepository,
  ) {
    // Register lazy desk_report_status tool without inflating top-level 7-tool list
    this.mcpHub?.registerExternalTools([{
      name: 'desk_report_status',
      server: 'pegas_desk',
      description: 'Report Desk patrol status (in_progress | completed | skipped | failed), progress, and one-line note.',
      eager: false,
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          status: { type: 'string', enum: ['in_progress', 'completed', 'skipped', 'failed'] },
          progress: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['status', 'note'],
      },
    }]);
    this.mcpHub?.registerExternalHandler('desk_report_status', async (args) => {
      const parsed = DeskReportStatusInputSchema.safeParse(args);
      if (!parsed.success) return { ok: false, content: parsed.error.issues[0]?.message ?? 'Invalid status report' };
      const rid = String(args.runId ?? 'latest');
      this.#reportsByRun.set(rid, parsed.data);
      return { ok: true, content: 'Recorded desk patrol status.' };
    });
  }

  async runPatrol(ev: DeskTriggerEvent): Promise<{ runId: string; status: DeskReportStatusInput['status']; note: string }> {
    const { desk, scan, prev } = ev;
    const runId = `drun-${randomUUID().slice(0, 8)}`;
    const startedMs = Date.now();
    const outDir = join(scan.targetDir, desk.output_dirname);
    mkdirSync(outDir, { recursive: true, mode: 0o700 });

    // Mark snapshot running before starting Worker
    this.deskRepo.upsertSnapshot({
      desk_id: desk.id,
      subdir: scan.subdir,
      rule_hash: prev?.rule_hash ?? scan.ruleHash,
      rule_snapshot: prev?.rule_snapshot ?? scan.ruleText,
      files_hash: prev?.files_hash ?? scan.filesHash,
      files_manifest_json: prev?.files_manifest_json ?? JSON.stringify(scan.manifest),
      status: 'running',
      progress: prev?.progress ?? null,
      last_note: prev?.last_note ?? null,
      last_run_id: runId,
      last_checked_at: startedMs,
      updated_at: startedMs,
    });

    const profile = this.profiles.load(desk.role_id);
    const prompt = buildDeskPatrolPrompt(ev);
    const execId = this.executors.listIds().includes('builtin') ? 'builtin' : (this.executors.listIds()[0] ?? 'mock');
    const adapter = this.executors.get(execId);
    const approvalPolicy = 'ask' as const; // Allow _out/ writes; high-risk shell/destructive actions still emit approval_needed and are denied under deny_on_prompt

    let finalSummary = '';
    let failedError: string | null = null;
    let parkedApprovalNote: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    try {
      const handle = await adapter.startRun({
        runId,
        taskId: null,
        workerProfile: desk.role_id,
        executionMode: 'standard',
        workingDirectory: scan.targetDir,
        approvalPolicy,
        allocatedPorts: { api: 0, web: 0 },
        capabilityFilePath: this.config.tmpDir,
        mcpHubUrl: `http://${this.config.host}:${this.config.port}/mcp/hub/${runId}`,
        resumeSessionRef: null,
        allowedConnectionIds: [],
        managedToolsPath: this.config.toolsDir,
        budgetLimits: { maxUsd: this.config.maxRunUsd, maxToolSteps: profile.meta.maxSteps },
        context: {
          userPreferences: '',
          projectSummary: `Desk: ${desk.name} (${scan.subdir})`,
          nativeInstructionHints: [],
          secondaryReadOnlyPaths: [],
          taskBrief: prompt,
          attachments: [],
          upstreamDeliveries: [],
          tokenBreakdown: {
            systemPrompt: 0, manualAndPinned: 0, toolsAndMcp: 0, taskAndHistory: Math.ceil(prompt.length / 3),
            toolResults: 0, userPreferences: 0, projectSummary: 0, taskBrief: Math.ceil(prompt.length / 3),
            upstreamDeliveries: 0, total: Math.ceil(prompt.length / 3), windowSize: 128000, compactAtTokens: 108800,
            cacheHitRatio: 0, source: 'estimated',
          },
          sections: {
            systemPrompt: profile.systemPrompt,
            manualAndPinned: '',
            toolsAndMcp: '',
            taskAndHistory: prompt,
          },
        },
      });

      timer = setTimeout(() => {
        void handle.cancel();
      }, this.runTimeoutMs);
      timer.unref();

      for await (const item of handle.events()) {
        if (item.type === 'completed') finalSummary = item.summary;
        else if (item.type === 'failed') failedError = item.error;
        else if (item.type === 'approval_needed' && desk.approval_policy === 'deny_on_prompt') {
          failedError = `Denied by desk deny_on_prompt policy: ${item.summary}`;
          await handle.cancel();
          break;
        } else if (item.type === 'approval_needed' && desk.approval_policy === 'ask_human') {
          if (!this.ops) {
            failedError = `Desk ask_human requires OpsRepository to persist approval: ${item.summary}`;
            await handle.cancel();
            break;
          }
          const nowIso = new Date().toISOString();
          const parkTaskId = `task-${randomUUID().slice(0, 8)}`;
          const parkRunId = `run-${randomUUID().slice(0, 8)}`;
          const approvalSummary = `[书桌:${desk.name}] ${item.summary}`;
          const notifyText = `⚠ 书桌权限审批 [${desk.name}/${scan.subdir}]：${item.summary}`;
          const approvalNote = `等待人工审批 (${item.approvalId}): ${item.summary}`;
          const postScan = scanSingleDeskDir(desk.dir_path, scan.subdir, desk.rules_filename, desk.output_dirname) ?? scan;
          this.ops.inTransaction(() => {
            this.tasks.insertTask({
              id: parkTaskId,
              projectId: null,
              title: `[书桌审批] ${desk.name} (${scan.subdir})`,
              intent: `书桌巡检「${desk.name}/${scan.subdir}」触发权限审批：${item.summary}`,
              clarifiedGoal: `目录：${scan.targetDir}\n产物目录：${join(scan.targetDir, desk.output_dirname)}\n规则 (${desk.rules_filename})：\n${scan.ruleText.slice(0, 1200)}\n待审操作：${item.summary}`,
              workspaceMode: { kind: 'directory', targetPath: scan.targetDir },
              workerProfile: desk.role_id,
              executionMode: 'standard',
              executorId: execId,
              status: 'waiting_approval',
              mergedAt: null,
              reopenedCount: 0,
              upstreamTaskIds: [],
              activeRunId: parkRunId,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
            this.tasks.insertRun({
              id: parkRunId,
              taskId: parkTaskId,
              executorId: execId,
              executionMode: 'standard',
              status: 'waiting_approval',
              pgid: null,
              leaseExpiresAt: null,
              branchName: null,
              worktreePath: scan.targetDir,
              worktreeCleanedAt: null,
              executorSessionRef: null,
              contextSnapshotPath: null,
              summary: item.summary,
              errorMessage: null,
              startedAt: nowIso,
              finishedAt: nowIso,
              createdAt: nowIso,
            });
            this.ops!.createApproval({
              id: item.approvalId,
              taskId: parkTaskId,
              runId: parkRunId,
              actionKind: item.actionKind,
              summary: approvalSummary,
              payloadPreview: item.payloadPreview,
              status: 'pending',
              createdAt: nowIso,
            });
            const lock = recordApprovalLock(this.ops!, item.approvalId, {
              actionKind: item.actionKind,
              summary: approvalSummary,
              payloadPreview: item.payloadPreview,
            });
            this.deskRepo.upsertSnapshot({
              desk_id: desk.id, subdir: scan.subdir, rule_hash: scan.ruleHash, rule_snapshot: scan.ruleText,
              files_hash: postScan.filesHash, files_manifest_json: JSON.stringify(postScan.manifest),
              status: 'in_progress', progress: 'waiting_approval', last_note: approvalNote.slice(0, 200),
              last_run_id: parkRunId, last_checked_at: Date.now(), updated_at: Date.now(),
            });
            this.alwaysOn?.enqueueOutbox({
              targetChannel: 'all', priority: 'urgent', kind: 'approval_request', taskId: parkTaskId,
              runId: parkRunId, timelineEventId: null, dedupeKey: `desk-apr:${item.approvalId}`,
              summaryText: notifyText,
              payload: { title: `书桌审批 · ${desk.name}`, markdown: notifyText, actions: [] },
            });
            writeProgressCheckpoint(this.config.artifactsDir, {
              taskId: parkTaskId,
              runId: parkRunId,
              executorId: execId,
              status: 'parked_for_approval',
              completedSteps: [`Scanned desk ${desk.name}/${scan.subdir}`],
              remainingSteps: [item.summary, `Write outputs under ${join(scan.targetDir, desk.output_dirname)} without editing ${desk.rules_filename}`],
              keyDecisions: [`deskId=${desk.id}`, `subdir=${scan.subdir}`, `targetDir=${scan.targetDir}`],
              blockedReason: item.summary,
              pendingApprovalId: item.approvalId,
              approvalDigest: lock.sha256,
              executorSessionRef: null,
              updatedAt: nowIso,
            });
          });
          parkedApprovalNote = approvalNote;
          this.sse.broadcast({ type: 'task_updated', taskId: parkTaskId, status: 'waiting_approval' });
          this.sse.broadcast({ type: 'approval_requested', approvalId: item.approvalId, taskId: parkTaskId, summary: item.summary });
          await handle.cancel();
          break;
        }
      }
    } catch (err) {
      failedError = err instanceof Error ? err.message : String(err);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const finishedMs = Date.now();
    const reported = this.#reportsByRun.get(runId) ?? this.#reportsByRun.get('latest') ?? null;
    this.#reportsByRun.delete(runId);
    this.#reportsByRun.delete('latest');

    if (parkedApprovalNote) return { runId, status: 'in_progress', note: parkedApprovalNote.slice(0, 200) };
    const report: DeskReportStatusInput = failedError
      ? { status: 'failed', note: failedError.slice(0, 200) }
      : (reported ?? parseReportFromText(finalSummary));

    // Post-Run Re-Hash files to prevent self-oscillation, keeping rule_hash aligned to scan.ruleText
    const postScan = scanSingleDeskDir(desk.dir_path, scan.subdir, desk.rules_filename, desk.output_dirname) ?? scan;
    this.deskRepo.upsertSnapshot({
      desk_id: desk.id,
      subdir: scan.subdir,
      rule_hash: scan.ruleHash,
      rule_snapshot: scan.ruleText,
      files_hash: postScan.filesHash,
      files_manifest_json: JSON.stringify(postScan.manifest),
      status: report.status,
      progress: report.progress ?? null,
      last_note: report.note,
      last_run_id: runId,
      last_checked_at: finishedMs,
      updated_at: finishedMs,
    });

    if (report.status !== 'skipped') {
      const durationSec = Math.max(1, Math.round((finishedMs - startedMs) / 1000));
      const cardText = `🗂 书桌巡检 [${desk.name}/${scan.subdir}] (${report.status}, ${durationSec}s)：${report.note}`;
      this.alwaysOn?.enqueueOutbox({
        targetChannel: 'all',
        priority: report.status === 'failed' ? 'urgent' : 'normal',
        kind: 'delivery_card',
        taskId: null,
        runId: null,
        timelineEventId: null,
        dedupeKey: `desk:${runId}`,
        summaryText: cardText,
        payload: { title: `书桌 · ${desk.name}`, markdown: cardText, actions: [{ label: '转入对话', actionId: `promote:${desk.id}:${scan.subdir}`, style: 'primary' }] },
      });
      this.sse.broadcast({ type: 'heartbeat', at: new Date(finishedMs).toISOString() });
    }

    return { runId, status: report.status, note: report.note };
  }

  promoteToTask(deskId: string, subdir: string): Task | null {
    const desk = this.deskRepo.getDesk(deskId);
    const snap = this.deskRepo.getSnapshot(deskId, subdir);
    if (!desk || !snap) return null;
    const now = new Date().toISOString();
    const taskId = `task-${randomUUID().slice(0, 8)}`;
    const task: Task = {
      id: taskId,
      projectId: null,
      title: `[书桌升格] ${desk.name} (${subdir})`,
      intent: `从书桌「${desk.name}」子目录「${subdir}」升格的会话。最近巡检状态：${snap.status}，摘要：${snap.last_note ?? '无'}`,
      clarifiedGoal: `目录：${join(desk.dir_path, subdir === '.' ? '' : subdir)}\n规则：${snap.rule_snapshot.slice(0, 600)}\n上次执行摘要：${snap.last_note ?? '无'}`,
      workspaceMode: { kind: 'none' },
      workerProfile: desk.role_id,
      executionMode: 'standard',
      executorId: 'builtin',
      status: 'completed',
      mergedAt: null,
      reopenedCount: 0,
      upstreamTaskIds: [],
      activeRunId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.insertTask(task);
    const evId = `ev-${randomUUID().slice(0, 8)}`;
    this.tasks.insertTimelineEvent({
      id: evId,
      taskId,
      runId: null,
      sourceChannel: 'web',
      externalMessageId: null,
      kind: 'delivery_card',
      content: `### 书桌巡检已升格为正式对话\n- **书桌**：${desk.name} (\`${subdir}\`)\n- **状态**：${snap.status}${snap.progress ? ` (${snap.progress})` : ''}\n- **上次摘要**：${snap.last_note ?? '无'}\n\n你可以直接在此继续追问或点击重跑。`,
      steerConsumedByRunId: null,
      metadata: { deskId, subdir, promotedFromRunId: snap.last_run_id },
      createdAt: now,
    });
    this.sse.broadcast({ type: 'task_updated', taskId, status: 'completed' });
    this.sse.broadcast({ type: 'timeline_updated', eventId: evId, taskId });
    return task;
  }
}
