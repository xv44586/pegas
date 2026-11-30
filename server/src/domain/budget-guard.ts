export interface BudgetLimits {
  maxRunUsd: number;
  maxRunToolSteps: number;
  maxDailyUsd: number;
}

export interface BudgetCheckInput {
  runUsd: number;
  runToolSteps: number;
  dailyUsd: number;
}

export type BudgetVerdict =
  | { ok: true }
  | { ok: false; reason: 'run_usd' | 'run_steps' | 'daily_usd'; message: string };

export function checkBudget(limits: BudgetLimits, current: BudgetCheckInput): BudgetVerdict {
  if (current.runUsd >= limits.maxRunUsd) {
    return {
      ok: false,
      reason: 'run_usd',
      message: `Single Run spend ($${current.runUsd.toFixed(2)}) reached limit ($${limits.maxRunUsd.toFixed(2)}).`,
    };
  }
  if (current.runToolSteps >= limits.maxRunToolSteps) {
    return {
      ok: false,
      reason: 'run_steps',
      message: `Single Run tool steps (${current.runToolSteps}) reached limit (${limits.maxRunToolSteps}).`,
    };
  }
  if (current.dailyUsd >= limits.maxDailyUsd) {
    return {
      ok: false,
      reason: 'daily_usd',
      message: `Daily spend ($${current.dailyUsd.toFixed(2)}) reached limit ($${limits.maxDailyUsd.toFixed(2)}).`,
    };
  }
  return { ok: true };
}
