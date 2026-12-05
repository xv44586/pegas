import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PrivacyMasker } from '../../domain/privacy-masker.js';
import type { AssembledContext } from '../adapter.js';

export function buildPiTaskPrompt(context: AssembledContext): string {
  const sections: string[] = [context.taskBrief];
  if (context.upstreamDeliveries.length > 0) {
    const lines = context.upstreamDeliveries.map((u) => {
      const files = u.artifactPaths.length > 0 ? `\n  产物: ${u.artifactPaths.join(', ')}` : '';
      return `- [${u.title}] (${u.taskId}):\n  ${u.summary}${files}`;
    });
    sections.push(`## 上游 / 前序任务交付上下文\n${lines.join('\n')}`);
  }
  sections.push(formatPromptAttachments(context.attachments, context.taskBrief));
  return new PrivacyMasker().mask(sections.filter(Boolean).join('\n\n'));
}

function formatPromptAttachments(attachments: AssembledContext['attachments'], taskText: string): string {
  const refs = (attachments ?? []).filter((attachment) => !taskText.includes(attachment.path));
  return refs.length ? `## 附件\n${refs.map((attachment) => `- ${attachment.originalName}: ${attachment.path}`).join('\n')}` : '';
}

export function buildEnrichedPath(basePath = process.env.PATH ?? ''): string {
  const home = homedir();
  const extra = [
    dirname(process.execPath),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const existing = basePath.split(delimiter).filter(Boolean);
  const merged: string[] = [];
  for (const dir of [...extra, ...existing]) {
    if (dir && !merged.includes(dir)) merged.push(dir);
  }
  return merged.join(delimiter);
}
