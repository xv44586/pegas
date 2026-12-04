// A pasted private key can end before its footer. Hide the rest of that input in this case.
export const PRIVATE_KEY_BLOCK = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  { pattern: /\bASIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_STS_KEY]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, replacement: '[REDACTED_GOOGLE_API_KEY]' },
  { pattern: /\bxox[baprs]-[0-9A-Za-z-]+/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  { pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_TELEGRAM_TOKEN]' },
  { pattern: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replacement: '[REDACTED_JWT]' },
  { pattern: PRIVATE_KEY_BLOCK, replacement: '[REDACTED_PRIVATE_KEY]' },
  { pattern: /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/g, replacement: '$1[REDACTED_CREDENTIALS]@' },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: '$1 [REDACTED_AUTH]' },
];

const INJECTION_PATTERNS: RegExp[] = [
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/,
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /system\s+prompt\s+override/i,
];

export class PrivacyMasker {
  mask(input: string): string {
    let out = input;
    for (const { pattern, replacement } of SECRET_PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  }

  scanCandidateMemory(content: string): { ok: boolean; reason?: string } {
    for (const rx of INJECTION_PATTERNS) {
      if (rx.test(content)) {
        return { ok: false, reason: 'Blocked suspicious control characters or prompt injection text.' };
      }
    }
    if (this.mask(content) !== content) {
      return { ok: false, reason: 'Blocked candidate memory containing raw secret/token.' };
    }
    return { ok: true };
  }
}
