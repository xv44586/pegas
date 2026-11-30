export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadMultiplier?: number;      // e.g. 0.1
  cacheWrite5mMultiplier?: number;   // e.g. 1.25
  cacheWrite1hMultiplier?: number;   // e.g. 2.0
  longContextThreshold?: number;     // e.g. 200_000
  longContextMultiplier?: number;    // e.g. 2.0
}

export interface TokenUsageSample {
  model: string;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  ttftMs?: number;
  durationMs?: number;
  isEstimated?: boolean;
}

const BUILTIN_PRICING: Record<string, ModelPricing> = {
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadMultiplier: 0.5 },
  'deepseek-chat': { inputPerMillion: 0.27, outputPerMillion: 1.1, cacheReadMultiplier: 0.25 },
  'claude-sonnet-4': {
    inputPerMillion: 3.0,
    outputPerMillion: 15.0,
    cacheReadMultiplier: 0.1,
    cacheWrite5mMultiplier: 1.25,
    cacheWrite1hMultiplier: 2.0,
    longContextThreshold: 200_000,
    longContextMultiplier: 2.0,
  },
  'gemini-2.5-flash': { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadMultiplier: 0.25 },
};

// Returns null when unpriced — never fakes $0.00!
export function calculateTieredCostUsd(
  sample: TokenUsageSample,
  customOverrides: Record<string, ModelPricing> = {},
): number | null {
  const key = Object.keys({ ...BUILTIN_PRICING, ...customOverrides }).find(
    (k) => sample.model === k || sample.model.startsWith(`${k}-`) || sample.model.endsWith(`/${k}`),
  );
  if (!key) return null;
  const pricing = customOverrides[key] ?? BUILTIN_PRICING[key];
  if (!pricing) return null;

  const cacheRead = sample.cacheReadTokens ?? 0;
  const cw5m = sample.cacheWrite5mTokens ?? 0;
  const cw1h = sample.cacheWrite1hTokens ?? 0;
  const totalIn = sample.uncachedInputTokens + cacheRead + cw5m + cw1h;
  const tierMult =
    pricing.longContextThreshold && totalIn > pricing.longContextThreshold
      ? (pricing.longContextMultiplier ?? 2.0)
      : 1.0;

  const inRate = pricing.inputPerMillion * tierMult;
  const outRate = pricing.outputPerMillion * tierMult;
  const cost =
    (sample.uncachedInputTokens * inRate +
      cacheRead * inRate * (pricing.cacheReadMultiplier ?? 0.25) +
      cw5m * inRate * (pricing.cacheWrite5mMultiplier ?? 1.25) +
      cw1h * inRate * (pricing.cacheWrite1hMultiplier ?? 2.0) +
      (sample.outputTokens + (sample.reasoningTokens ?? 0)) * outRate) /
    1_000_000;

  return Number(cost.toFixed(6));
}

export function summarizeHonestCost(records: Array<{ costUsd: number | null }>): {
  knownTotalUsd: number;
  unpricedCount: number;
  displayText: string;
} {
  let knownTotalUsd = 0;
  let unpricedCount = 0;
  for (const r of records) {
    if (r.costUsd === null) unpricedCount += 1;
    else knownTotalUsd += r.costUsd;
  }
  const rounded = knownTotalUsd.toFixed(4);
  const displayText = unpricedCount > 0 ? `≈ $${rounded}+（含 ${unpricedCount} 次未定价调用）` : `$${rounded}`;
  return { knownTotalUsd: Number(rounded), unpricedCount, displayText };
}
