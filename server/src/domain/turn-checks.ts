export interface TurnCheckFinding {
  code: 'empty_delivery' | 'unhandled_tool_error' | 'step_budget_near_limit' | 'terse_delivery_after_tools';
  severity: 'warn' | 'fail';
  message: string;
}

export interface TurnCheckReport {
  status: 'pass' | 'warn' | 'fail';
  flaggedCount: number;
  checks: TurnCheckFinding[];
}

export interface TurnCheckInput {
  summary: string;
  toolSteps: number;
  budgetLimit: number;
  failedToolCalls: number;
}

export interface UsageReceiptInput {
  executorId: string;
  provider?: string | null;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
  toolSteps: number;
}

export interface UsageReceipt {
  executorId: string;
  provider: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheHitRatio: number;
  estimatedCostUsd: number;
  durationMs: number;
  toolSteps: number;
  line: string;
}

const ERROR_ACK_PATTERN =
  /\b(?:error|fail(?:ed|ure)?|warn(?:ing)?|fallback|retry|retried|timeout|blocked|partial|issue|caveat)\b|失败|错误|异常|警告|降级|重试|阻塞|超时|部分完成/i;

export function evaluateTurnChecks(input: TurnCheckInput): TurnCheckReport {
  const checks: TurnCheckFinding[] = [];
  const trimmed = input.summary.trim();

  if (trimmed.length === 0) {
    checks.push({
      code: 'empty_delivery',
      severity: 'fail',
      message: 'Delivery summary is empty.',
    });
  } else {
    if (input.failedToolCalls > 0 && !ERROR_ACK_PATTERN.test(trimmed)) {
      checks.push({
        code: 'unhandled_tool_error',
        severity: 'warn',
        message: `${input.failedToolCalls} tool call(s) failed during the run, but the final summary did not mention any error or fallback.`,
      });
    }
    if (input.toolSteps >= 3 && trimmed.length < 24) {
      checks.push({
        code: 'terse_delivery_after_tools',
        severity: 'warn',
        message: `Delivery summary is unusually short (${trimmed.length} chars) after ${input.toolSteps} tool steps.`,
      });
    }
  }

  if (input.budgetLimit > 0 && input.toolSteps > 0 && input.toolSteps / input.budgetLimit >= 0.9) {
    checks.push({
      code: 'step_budget_near_limit',
      severity: 'warn',
      message: `Used ${input.toolSteps}/${input.budgetLimit} tool steps (>= 90% of step budget).`,
    });
  }

  const hasFail = checks.some((c) => c.severity === 'fail');
  const status: TurnCheckReport['status'] = hasFail ? 'fail' : checks.length > 0 ? 'warn' : 'pass';
  return { status, flaggedCount: checks.length, checks };
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.max(0, Math.round(n)));
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  return `${(safe / 1000).toFixed(1)}s`;
}

export function formatUsageReceipt(input: UsageReceiptInput): UsageReceipt {
  const inputTokens = Math.max(0, Math.round(input.inputTokens));
  const outputTokens = Math.max(0, Math.round(input.outputTokens));
  const cacheReadTokens = Math.max(0, Math.round(input.cacheReadTokens));
  const cacheHitRatio =
    inputTokens > 0 ? Number(Math.min(1, Math.max(0, cacheReadTokens / inputTokens)).toFixed(4)) : 0;
  const estimatedCostUsd = Math.max(0, Number(input.estimatedCostUsd) || 0);
  const durationMs = Math.max(0, Math.round(input.durationMs));
  const toolSteps = Math.max(0, Math.round(input.toolSteps));
  const model = input.model?.trim() || null;
  const provider = input.provider?.trim() || null;

  const parts: string[] = [input.executorId];
  if (model) parts.push(model);
  if (inputTokens > 0 || outputTokens > 0) {
    parts.push(`${formatCompactTokens(inputTokens)} in / ${formatCompactTokens(outputTokens)} out`);
  }
  if (cacheHitRatio > 0) {
    parts.push(`cache ${Math.round(cacheHitRatio * 100)}%`);
  }
  if (estimatedCostUsd > 0) {
    parts.push(`$${estimatedCostUsd.toFixed(4)}`);
  }
  parts.push(formatDuration(durationMs));
  if (toolSteps > 0) {
    parts.push(`${toolSteps} ${toolSteps === 1 ? 'tool' : 'tools'}`);
  }

  return {
    executorId: input.executorId,
    provider,
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheHitRatio,
    estimatedCostUsd,
    durationMs,
    toolSteps,
    line: parts.join(' · '),
  };
}

export class RunTelemetryTracker {
  readonly #startedAt = Date.now();
  #provider: string | null = null;
  #model: string | null = null;
  #inputTokens = 0;
  #outputTokens = 0;
  #cacheReadTokens = 0;
  #estimatedCostUsd = 0;
  #failedToolCalls = 0;

  recordToolResult(ok: boolean): void {
    if (!ok) this.#failedToolCalls += 1;
  }

  recordUsage(ev: {
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    estimatedCostUsd?: number;
  }): void {
    if (ev.provider) this.#provider = ev.provider;
    if (ev.model) this.#model = ev.model;
    this.#inputTokens += Math.max(0, ev.inputTokens || 0);
    this.#outputTokens += Math.max(0, ev.outputTokens || 0);
    this.#cacheReadTokens += Math.max(0, ev.cacheReadTokens || 0);
    this.#estimatedCostUsd += Math.max(0, ev.estimatedCostUsd ?? 0);
  }

  finalize(input: {
    executorId: string;
    summary: string;
    toolSteps: number;
    budgetLimit: number;
  }): { turnChecks: TurnCheckReport; usageReceipt: UsageReceipt } {
    const turnChecks = evaluateTurnChecks({
      summary: input.summary,
      toolSteps: input.toolSteps,
      budgetLimit: input.budgetLimit,
      failedToolCalls: this.#failedToolCalls,
    });
    const usageReceipt = formatUsageReceipt({
      executorId: input.executorId,
      provider: this.#provider,
      model: this.#model,
      inputTokens: this.#inputTokens,
      outputTokens: this.#outputTokens,
      cacheReadTokens: this.#cacheReadTokens,
      estimatedCostUsd: this.#estimatedCostUsd,
      durationMs: Date.now() - this.#startedAt,
      toolSteps: input.toolSteps,
    });
    return { turnChecks, usageReceipt };
  }
}
