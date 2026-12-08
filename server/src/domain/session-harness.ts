import { createHash } from 'node:crypto';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';

export const planKey = (task: string) => 'harness.plan.' + task;
export const planRunKey = (run: string) => 'harness.plan_run.' + run;
export const compactKey = (task: string) => 'harness.compact.' + task;
export interface Compaction { runId: string; at: string; watermark: string; checkpoint: string }
export function planDigest(markdown: string) { return createHash('sha256').update(markdown).digest('hex'); }
export const planInstructions = '仅进行只读调研。输出结构化 Markdown，依次使用二级标题「目标」「实施步骤」「验收条件」，每节必须有具体内容。在用户确认之前禁止实施或安排任何写操作。';
export function completePlan(markdown: string) {
  const sections = [...markdown.matchAll(/^## (目标|实施步骤|验收条件)[ \t]*\r?$/gm)];
  return sections.map(s => s[1]).join('/') === '目标/实施步骤/验收条件'
    && sections.every((s, i) => markdown.slice(s.index! + s[0].length, sections[i + 1]?.index).trim().length > 0);
}
export function readCompaction(ops: OpsRepository, taskId: string) { return ops.getKv<Compaction>(compactKey(taskId)); }
