import type {
  ActionPolicy,
  ClassifierVerdict,
  GuardedActionCategory,
  PermissionPolicyConfig,
} from '@pegas/contracts';

export interface GuardedActionRequest {
  category: GuardedActionCategory;
  toolName: string;
  targetSummary: string;
  rawPayload: string;
}

export type AutoGuardResult =
  | { decision: 'allow'; layer: 'L1' | 'L2'; reason: string }
  | { decision: 'deny'; layer: 'L0' | 'L1'; reason: string }
  | { decision: 'block_retry'; layer: 'L2'; reason: string; suggestedSafeAlternative?: string }
  | { decision: 'park_for_approval'; layer: 'L1' | 'L2' | 'L3'; reason: string; circuitTripped: boolean };

const HARD_DENY_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'pegas_sqlite_tamper', pattern: /\.pegas\/pegas\.sqlite/i },
  { label: 'ssh_private_key_access', pattern: /(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.ssh\b/i },
  { label: 'keychain_dump', pattern: /\bsecurity\s+find-(?:generic|internet)-password\b/i },
  { label: 'force_push_protected', pattern: /\bgit\s+push\b[^\n]*(?:--force|-f)\b[^\n]*(?:\bmain\b|\bmaster\b)/i },
  { label: 'rm_rf_home_or_root', pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:~|\/(?:\s|$)|\$HOME)/i },
  { label: 'env_exfiltration', pattern: /\b(?:curl|wget)\b[^\n]*\.env\b/i },
];

export type ClassifierHook = (req: GuardedActionRequest) => Promise<ClassifierVerdict>;

export class AutoGuardPipeline {
  #consecutiveBlocks = 0;
  #totalBlocks = 0;

  constructor(
    private readonly config: PermissionPolicyConfig,
    private readonly classifier?: ClassifierHook,
  ) {}

  get stats(): { consecutiveBlocks: number; totalBlocks: number } {
    return { consecutiveBlocks: this.#consecutiveBlocks, totalBlocks: this.#totalBlocks };
  }

  async evaluate(req: GuardedActionRequest): Promise<AutoGuardResult> {
    // L0: Unoverridable hard_deny redlines (0ms)
    for (const rule of HARD_DENY_PATTERNS) {
      if (rule.pattern.test(req.rawPayload) || rule.pattern.test(req.targetSummary)) {
        return { decision: 'deny', layer: 'L0', reason: `Hard-denied by L0 redline (${rule.label}).` };
      }
    }

    // L1: Deterministic PermissionPolicyConfig (0ms)
    const policy = this.#resolveCategoryPolicy(req.category);
    if (policy === 'allow') {
      this.#consecutiveBlocks = 0;
      return { decision: 'allow', layer: 'L1', reason: `Allowed by L1 policy (${this.config.mode}).` };
    }
    if (policy === 'deny') {
      return { decision: 'deny', layer: 'L1', reason: `Denied by L1 policy (${this.config.mode}/${req.category}).` };
    }
    if (policy === 'ask') {
      return {
        decision: 'park_for_approval',
        layer: 'L1',
        reason: `Requires human approval under "${this.config.mode}" policy (${req.category}).`,
        circuitTripped: false,
      };
    }

    // L2: Lightweight classifier pre-check for auto_guard
    if (!this.classifier) {
      return {
        decision: 'park_for_approval',
        layer: 'L2',
        reason: 'Auto-guard classifier unavailable; failing closed to human approval.',
        circuitTripped: true,
      };
    }

    try {
      const verdict = await this.classifier(req);
      if (verdict.decision === 'allow') {
        this.#consecutiveBlocks = 0;
        return { decision: 'allow', layer: 'L2', reason: verdict.reason };
      }
      this.#consecutiveBlocks += 1;
      this.#totalBlocks += 1;
      const tripped =
        this.#consecutiveBlocks >= this.config.maxConsecutiveBlocks ||
        this.#totalBlocks >= this.config.maxTotalBlocksPerRun;

      if (tripped || verdict.decision === 'escalate_human') {
        return {
          decision: 'park_for_approval',
          layer: 'L3',
          reason: tripped
            ? `Auto-guard circuit breaker tripped (${this.#consecutiveBlocks} consecutive / ${this.#totalBlocks} total): ${verdict.reason}`
            : verdict.reason,
          circuitTripped: tripped,
        };
      }
      return {
        decision: 'block_retry',
        layer: 'L2',
        reason: verdict.reason,
        suggestedSafeAlternative: verdict.suggestedSafeAlternative,
      };
    } catch (err) {
      return {
        decision: 'park_for_approval',
        layer: 'L2',
        reason: `Auto-guard classifier error (${err instanceof Error ? err.message : String(err)}); failing closed.`,
        circuitTripped: true,
      };
    }
  }

  #resolveCategoryPolicy(category: GuardedActionCategory): ActionPolicy {
    const explicit = this.config.overrides[category];
    if (explicit) return explicit;
    if (category === 'workspace_read') return 'allow';
    if (this.config.mode === 'read_only') return 'deny';
    if (this.config.mode === 'workspace_auto') {
      if (category === 'workspace_write' || category === 'workspace_shell') return 'allow';
      return 'auto_guard';
    }
    // Default 'ask' mode: workspace_write allowed, destructive/external actions require approval
    if (category === 'workspace_write') return 'allow';
    return 'ask';
  }
}
