import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ContextBreakdown, PastMessageDigest, Project, Task } from '@pegas/contracts';
import type { AssembledContext } from '../executor/adapter.js';
import type { PrivacyMasker } from './privacy-masker.js';
import { loadProjectInstructions } from './project-instructions.js';
import type { LoadedRoleProfile } from './profile-loader.js';

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

function readCappedFile(path: string, maxChars: number, masker: PrivacyMasker): string {
  if (!existsSync(path)) return '';
  const content = masker.mask(readFileSync(path, 'utf-8').trim());
  return content.length <= maxChars ? content : content.slice(0, maxChars) + '\n[TRUNCATED]';
}

export class ContextAssembler {
  constructor(
    private readonly memoryDir: string,
    private readonly projectsDir: string,
    private readonly artifactsDir: string,
    private readonly masker: PrivacyMasker,
  ) {}

  assembleAndFreeze(params: {
    task: Task;
    runId: string;
    project: Project | null;
    attachments?: AssembledContext['attachments'];
    attachmentCatalog?: AssembledContext['attachmentCatalog'];
    upstreamDeliveries?: AssembledContext['upstreamDeliveries'];
    profile?: LoadedRoleProfile | null;
    pastMessages?: PastMessageDigest[];
    progressMarkdown?: string;
    systemPromptText?: string;
    toolsAndMcpText?: string;
    currentDir?: string;
    windowSize?: number;
  }): { context: AssembledContext; snapshotPath: string } {
    const userManual = readCappedFile(join(this.memoryDir, 'manual.md'), 1800, this.masker);
    const userPinned = readCappedFile(join(this.memoryDir, 'pinned.md'), 1500, this.masker);
    const userPreferences = this.masker.mask([userManual, userPinned].filter(Boolean).join('\n\n'));

    let projectSummary: string | null = null;
    const nativeInstructionHints: string[] = [];
    const secondaryReadOnlyPaths: string[] = [];
    let projectInstructionsBody = '';

    if (params.project) {
      const pManual = readCappedFile(join(this.projectsDir, params.project.id, 'manual.md'), 2400, this.masker);
      const pPinned = readCappedFile(join(this.projectsDir, params.project.id, 'pinned.md'), 3000, this.masker);
      const rawProjectSummary = [`Project: ${params.project.name}`, params.project.description, pManual, pPinned]
        .filter(Boolean)
        .join('\n\n');
      projectSummary = this.masker.mask(rawProjectSummary);

      const primaryWs = params.project.workspacePaths.find((w) => w.isPrimary) ?? params.project.workspacePaths[0];
      if (primaryWs) {
        const targetDir = params.currentDir
          ?? (params.task.workspaceMode.kind === 'directory' ? params.task.workspaceMode.targetPath : undefined);
        const loaded = loadProjectInstructions(primaryWs.path, targetDir);
        if (loaded.content) {
          projectInstructionsBody = this.masker.mask(loaded.content);
          nativeInstructionHints.push(...loaded.files);
        }
      }
      for (const ws of params.project.workspacePaths) {
        if (!ws.isPrimary) secondaryReadOnlyPaths.push(ws.path);
        for (const hint of ['README.md', 'docs/architecture.md']) {
          const full = join(ws.path, hint);
          if (existsSync(full) && !nativeInstructionHints.includes(full)) nativeInstructionHints.push(full);
        }
      }
    }

    const taskBrief = this.masker.mask(params.task.clarifiedGoal ?? params.task.intent);
    const upstreamDeliveries = (params.upstreamDeliveries ?? []).map((u) => ({
      ...u,
      title: this.masker.mask(u.title),
      summary: this.masker.mask(u.summary),
    }));
    const upstreamText = upstreamDeliveries.map((u) => `${u.title}: ${u.summary}`).join('\n');
    const pastMessagesText = (params.pastMessages ?? []).length > 0
      ? this.masker.mask((params.pastMessages ?? []).map((m) => `- [${m.sentAt}] (${m.kind}) ${m.summaryText}`).join('\n'))
      : '';
    const progressText = this.masker.mask((params.progressMarkdown ?? '').trim());

    const profileHeader = params.profile
      ? [
          params.profile.systemPrompt,
          `Role Profile: ${params.profile.meta.id}`,
        ].filter(Boolean).join('\n')
      : [
          'You are a Pegas Worker.',
          `Worker Profile: ${params.task.workerProfile}`,
          'Follow user manual.md rules first, execute tools cleanly, and return a concise Markdown final summary.',
        ].join('\n');

    const systemPromptText = this.masker.mask(params.systemPromptText ?? profileHeader);
    const toolsAndMcpText = this.masker.mask(params.toolsAndMcpText ?? '');
    const manualAndPinnedText = this.masker.mask([
      userManual ? `## User Manual (manual.md)\n${userManual}` : '',
      userPinned ? `## Pinned User Memory (pinned.md)\n${userPinned}` : '',
      projectSummary ? `## Project Context & Memory\n${projectSummary}` : '',
    ].filter(Boolean).join('\n\n'));
    const taskAndHistoryText = this.masker.mask([
      `## User Task Input\n${taskBrief}`,
      progressText ? `## Previous Progress Checkpoint (progress.md)\n${progressText}` : '',
      pastMessagesText ? `## Past Messages (Already Sent — Do Not Repeat)\n${pastMessagesText}` : '',
      projectInstructionsBody ? `## Project Instructions (AGENTS.md / CLAUDE.md)\n${projectInstructionsBody}` : '',
      nativeInstructionHints.length > 0 ? `## Native Repo Instructions\n${nativeInstructionHints.join('\n')}` : '',
      upstreamText ? `## Upstream Deliveries\n${upstreamText}` : '',
    ].filter(Boolean).join('\n\n'));

    const userPrefTok = estimateTokens(userPreferences);
    const projSumTok = estimateTokens(projectSummary ?? '');
    const taskBriefTok = estimateTokens(taskBrief);
    const upstreamTok = estimateTokens(upstreamText);
    const systemPrompt = estimateTokens(systemPromptText);
    const manualAndPinned = userPrefTok + projSumTok;
    const toolsAndMcp = estimateTokens(toolsAndMcpText);
    const projectInstructionsText = this.masker.mask(projectInstructionsBody);
    const projectInstructions = estimateTokens(projectInstructionsText);
    const taskAndHistory = Math.max(0, estimateTokens(taskAndHistoryText) - projectInstructions);
    const toolResults = 0;
    const windowSize = params.windowSize ?? 128_000;

    const tokenBreakdown: ContextBreakdown = {
      systemPrompt,
      manualAndPinned,
      toolsAndMcp,
      projectInstructions,
      taskAndHistory,
      toolResults,
      userPreferences: userPrefTok,
      projectSummary: projSumTok,
      taskBrief: taskBriefTok,
      upstreamDeliveries: upstreamTok,
      total: systemPrompt + manualAndPinned + toolsAndMcp + projectInstructions + taskAndHistory + toolResults,
      windowSize,
      compactAtTokens: Math.round(windowSize * 0.85),
      cacheHitRatio: 0,
      source: 'estimated',
    };

    const context: AssembledContext = {
      userPreferences,
      projectSummary,
      nativeInstructionHints,
      secondaryReadOnlyPaths,
      taskBrief,
      attachments: params.attachments ?? [],
      attachmentCatalog: params.attachmentCatalog,
      upstreamDeliveries,
      tokenBreakdown,
      sections: {
        systemPrompt: systemPromptText,
        manualAndPinned: manualAndPinnedText || '(暂无用户或项目记忆)',
        toolsAndMcp: toolsAndMcpText,
        ...(projectInstructionsText ? { projectInstructions: projectInstructionsText } : {}),
        taskAndHistory: taskAndHistoryText,
      },
    };

    const snapDir = join(this.artifactsDir, params.task.id, params.runId);
    mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    const snapshotPath = join(snapDir, 'context-snapshot.json');
    writeFileSync(snapshotPath, this.masker.mask(JSON.stringify(context, null, 2)), { mode: 0o600 });

    return { context, snapshotPath };
  }
}
