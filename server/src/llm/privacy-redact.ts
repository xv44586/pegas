import { createHash } from 'node:crypto';
import { PrivacyMasker } from '../domain/privacy-masker.js';

interface RedactRule {
  label: string;
  pattern: RegExp;
}

const DEFAULT_RULES: RedactRule[] = [
  { label: 'PRIVATE_KEY', pattern: /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g },
  { label: 'JWT', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { label: 'AWS_KEY', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'GH_TOKEN', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { label: 'API_KEY', pattern: /\b(?:[a-z]{2,8}_)?sk[-_][A-Za-z0-9_-]{16,}\b/gi },
  { label: 'URL_CRED', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/gi },
];

// Deterministic per-session regex redactor: preserves prompt KV-Cache & restores losslessly in memory only
export class SessionPrivacyRedactor {
  readonly #masker = new PrivacyMasker();
  readonly #secretToToken = new Map<string, string>();
  readonly #tokenToSecret = new Map<string, string>();
  readonly #rules: RedactRule[];

  constructor(extraPatterns: Array<{ label: string; pattern: RegExp }> = []) {
    this.#rules = [...DEFAULT_RULES, ...extraPatterns];
  }

  redact(input: string): string {
    let out = input;
    for (const rule of this.#rules) {
      out = out.replace(rule.pattern, (match) => {
        const existing = this.#secretToToken.get(match);
        if (existing) return existing;
        const hash = createHash('sha256').update(match).digest('hex').slice(0, 8);
        const placeholder = `{{${rule.label}_${hash}}}`;
        this.#secretToToken.set(match, placeholder);
        this.#tokenToSecret.set(placeholder, match);
        return placeholder;
      });
    }
    return this.#masker.mask(out);
  }

  restore(input: string): string {
    if (this.#tokenToSecret.size === 0) return input;
    return input.replace(/\{\{[A-Z0-9_]+_[a-f0-9]{8}\}\}/g, (tok) => this.#tokenToSecret.get(tok) ?? tok);
  }

  redactedCount(): number {
    return this.#secretToToken.size;
  }
}
