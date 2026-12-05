import { BudgetProgressSchema, type BudgetProgress } from '@pegas/contracts';
import { checkBudget, type BudgetLimits } from '../domain/budget-guard.js';
import { HttpError } from '../domain/errors.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';

export function parseWorkerBudgetProgress(text: string, reportOnly = false): BudgetProgress | null {
  const frame = /\[PEGAS_PROGRESS\]([\s\S]*?)\[\/PEGAS_PROGRESS\]/.exec(text);
  if (reportOnly && frame && text.trim() !== frame[0]) return null;
  const framed = frame?.[1];
  try {
    const value = JSON.parse(framed ?? text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')) as { budgetProgress?: unknown; final?: unknown };
    if (reportOnly && !framed && value?.final) return null;
    const result = BudgetProgressSchema.safeParse(framed ? value : value?.budgetProgress);
    if (result.success) return result.data;
  } catch {
    // Streaming fragments and ordinary worker text are not checkpoint reports.
  }
  return null;
}

export function formatBudgetProgress(progress: BudgetProgress): string {
  const list = (items: string[], empty: string) => (items.length ? items : [empty]).map((item) => `- ${item}`).join('\n');
  return `## 已完成\n${list(progress.completed, '暂无已确认结果。')}\n\n## 剩余问题\n${list(progress.remaining, 'Worker 未报告其他未完成项。')}`;
}

export class WorkerStepBudget {
  steps = 0;
  spentUsd = 0;
  report: BudgetProgress | null = null;
  #warned = false;
  #buffer = '';
  #observations: string[] = [];
  #masker = new PrivacyMasker();

  constructor(readonly limit: number) {}

  get warningAt(): number {
    return Math.min(this.limit - 1, Math.max(1, Math.floor(this.limit * 0.9)));
  }

  get instruction(): string {
    return `本轮工具调用预算为 ${this.limit} 次。当收到预算提醒，或你发现接近上限时，先用一条不调用工具的进展消息汇报。格式为 [PEGAS_PROGRESS]{"completed":["已完成且可核实的结论"],"remaining":["未完成问题或明确的下一步"]}[/PEGAS_PROGRESS]。每组最多 12 项。汇报后只做剩余预算内最重要的工作。若任务已完成，请另外正常交付。`;
  }

  takeWarning(): string | null {
    if (this.#warned || this.warningAt < 1 || this.steps < this.warningAt) return null;
    this.#warned = true;
    return `工具调用已用 ${this.steps}/${this.limit}。现在先汇报已完成和剩余问题。\n${this.instruction}`;
  }

  captureText(text: string): boolean {
    this.#buffer = (this.#buffer + text).slice(-24000);
    const report = parseWorkerBudgetProgress(this.#buffer);
    if (!report) return false;
    this.#buffer = '';
    this.captureReport(report);
    return true;
  }

  captureReport(report: BudgetProgress): void {
    const clean = (values: string[]) => values.map((item) => this.#masker.mask(item).slice(0, 600));
    this.report = { completed: clean(report.completed), remaining: clean(report.remaining) };
    this.#observations = [];
  }

  recordObservation(tool: string, output: string): void {
    this.#observations.push(this.#masker.mask(`${tool}${output.trim() ? ` · ${output.trim()}` : ''}`).slice(0, 440));
    if (this.#observations.length > 8) this.#observations.shift();
  }

  fallback(goal: string): BudgetProgress {
    return {
      completed: this.#observations,
      remaining: [this.#masker.mask(`核实已有工具输出，并继续未完成的任务目标：${goal}`).slice(0, 600)],
    };
  }

  snapshot(goal: string): BudgetProgress {
    if (!this.report) return this.fallback(goal);
    const recent = this.#observations.slice(-3).map((entry) => `汇报后的工具证据：${entry}`);
    return { completed: [...this.report.completed.slice(0, 12 - recent.length), ...recent], remaining: this.report.remaining };
  }
}

export function reserveToolStep(ops: OpsRepository, budget: WorkerStepBudget, limits: BudgetLimits): void {
  const dailyUsd = ops.dailySpendUsd(new Date(Date.now() - 86_400_000).toISOString());
  const verdict = checkBudget(limits, { runUsd: budget.spentUsd, runToolSteps: budget.steps, dailyUsd });
  if (!verdict.ok) throw new HttpError(429, 'workspace_tool_budget', verdict.message);
  budget.steps += 1;
}
