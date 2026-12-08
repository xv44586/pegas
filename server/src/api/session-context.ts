import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ServerDeps } from './server.js';
import { compactKey, type Compaction } from '../domain/session-harness.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { HttpError } from '../domain/errors.js';
import { formatProgressCheckpoint, writeProgressCheckpoint, type ProgressCheckpoint } from '../domain/progress-checkpoint.js';

function scrub(text: string) {
  return new PrivacyMasker().mask(text)
    .replace(/(["']?(?:password|passwd|api[_-]?key|access[_-]?token|authorization|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1[REDACTED]')
    .replaceAll(homedir() + '/', '~/');
}
function promptSnapshot(deps: ServerDeps, taskId: string, runId: string) {
  const run = deps.tasks.getRun(runId);
  if (!run?.contextSnapshotPath) return { unavailable: '该轮没有保存 Prompt 快照。' };
  const expected = join(realpathSync(deps.config.artifactsDir), taskId, runId, 'context-snapshot.json');
  if (realpathSync(run.contextSnapshotPath) !== expected) throw new HttpError(409, 'snapshot_changed', '快照归属已变化。');
  const snap = JSON.parse(readFileSync(expected, 'utf8'));
  const sections = snap.sections ?? { taskAndHistory: snap.taskBrief };
  return Object.fromEntries(Object.entries(sections).filter(([,v]) => typeof v === 'string')
    .map(([k,v]) => [k, scrub(v as string).slice(0, 20000)]));
}
export function diagnosticTrace(deps: ServerDeps, taskId: string, runId: string) {
  const run = deps.tasks.getRun(runId);
  if (!run || run.taskId !== taskId) throw new HttpError(404, 'missing_run', '找不到对应轮次。');
  const tools = deps.tx.db.prepare("SELECT summary, created_at FROM run_audit_entries WHERE task_id=? AND run_id=? AND entry_type='tool_call' ORDER BY created_at LIMIT 250").all(taskId, runId);
  return { runId, status: run.status, prompt: promptSnapshot(deps, taskId, runId),
    tools: tools.map(r => ({ at: r.created_at, summary: scrub(String(r.summary)).slice(0, 700) })),
    error: run.errorMessage ? scrub(run.errorMessage).slice(0, 3000) : null };
}
const compactions = new Map<string, Promise<Compaction>>();
export async function compactSession(deps: ServerDeps, taskId: string, runId: string) {
  const { ops, tasks } = deps;
  const task = tasks.getTask(taskId);
  const run = tasks.getRun(runId);
  if (!ops || !task || task.activeRunId !== runId || !run || run.taskId !== taskId) throw new HttpError(409, 'run_changed', '请重新打开当前轮次。');
  const prior = ops.getKv<Compaction>(compactKey(taskId));
  const latest = deps.tx.db.prepare('SELECT MAX(id) AS last FROM run_audit_entries WHERE run_id=?').get(runId);
  const watermark = JSON.stringify([task.status, latest?.last ?? 0, tasks.listTaskEventsPage(taskId, 1).events[0]?.id]);
  if (prior?.runId === runId && prior.watermark === watermark) return prior;
  const pending = compactions.get(runId);
  if (pending) return pending;
  const apply = async () => {
    const recent = tasks.listTaskEventsPage(taskId, 80).events.filter(e => ['user_message', 'delivery_card', 'clarification_question'].includes(e.kind));
    const toolSteps = tasks.listAuditByTask(taskId, 100).filter(r => r.runId === runId && r.entryType === 'tool_call').slice(0, 8)
      .map(row => {
        try { const info = JSON.parse(row.detailJson); return String(info.toolName ?? '工具') + ' · ' + (info.isError ? '失败' : '已返回'); }
        catch { return '工具已返回'; }
      });
    const at = new Date().toISOString();
    const cp = { taskId, runId, executorId: run.executorId, status: run.status === 'failed' ? 'failed' : task.status === 'completed' ? 'completed' : 'running',
      completedSteps: [...toolSteps, run.summary ?? '', ...recent.filter(e => e.kind === 'delivery_card').slice(-4).map(e => e.content)].filter(Boolean).map(s => scrub(s).slice(0, 500)),
      remainingSteps: [scrub(task.clarifiedGoal ?? task.intent).slice(0, 700)],
      keyDecisions: recent.filter(e => e.kind === 'user_message' && (e.metadata.taskOrigin || e.metadata.v3SteerStatus === 'applied')).slice(-5).map(e => scrub(e.content).slice(0, 300)),
      blockedReason: run.errorMessage && scrub(run.errorMessage), pendingApprovalId: null, executorSessionRef: null, updatedAt: at } satisfies ProgressCheckpoint;
    const checkpoint = formatProgressCheckpoint(cp);
    if (task.status === 'running' && !await deps.runManager?.compact(taskId, runId, checkpoint)) {
      throw new HttpError(409, 'worker_busy', '本轮暂时无法压缩，请在执行器就绪后重试。');
    }
    if (tasks.getTask(taskId)?.activeRunId !== runId) throw new HttpError(409, 'run_changed', '执行轮次已变化。');
    writeProgressCheckpoint(deps.config.artifactsDir, cp);
    const compacted = { runId, at, checkpoint, watermark };
    ops.setKv(compactKey(taskId), compacted);
    return compacted;
  };
  const promise = apply();
  compactions.set(runId, promise);
  try { return await promise; } finally { compactions.delete(runId); }
}
