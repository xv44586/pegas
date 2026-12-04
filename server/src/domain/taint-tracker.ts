import type { ActionTaintContext, LastingWriteKind } from '@pegas/contracts';

export const MAX_TAINT_SCAN_CHARS = 64 * 1024;

export type ActionTaintContextWithScan = ActionTaintContext & {
  scanTruncated?: boolean;
};

const IGNORED_LOCAL_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
]);

// Curated public TLDs for bare-domain extraction (deliberately excludes common source/data file extensions
// such as ts, js, py, sh, md, rs, go, rb, pl, cc, json, yaml, sql, txt, etc.).
const OUTBOUND_DOMAIN_TLDS = new Set([
  'com', 'org', 'net', 'io', 'co', 'ai', 'dev', 'app', 'xyz', 'info', 'biz', 'cloud',
  'site', 'online', 'tech', 'gg', 'tv', 'uk', 'de', 'fr', 'jp', 'cn', 'kr', 'au', 'ca',
  'nl', 'ru', 'eu', 'edu', 'gov', 'mil', 'int', 'pro', 'top', 'club', 'shop', 'store',
  'work', 'run', 'live', 'world', 'space', 'digital', 'agency', 'studio', 'systems',
  'solutions', 'services', 'network', 'security', 'finance', 'media', 'news', 'blog',
  'wiki', 'chat', 'mail', 'email', 'bot', 'host', 'zone', 'fun', 'icu', 'vip', 'ltd',
  'inc', 'lol', 'wtf', 'hk', 'tw', 'sg', 'br', 'ch', 'se', 'es', 'mx', 'nz', 'za', 'il',
  'ae', 'cz', 'be', 'dk', 'ie', 'pt', 'gr', 'tr', 'ar', 'cl', 'pe', 'ua', 'ro', 'hu',
  'sk', 'bg', 'hr', 'si', 'lt', 'lv', 'ee', 'lu', 'mt', 'cy', 'page', 'link',
]);

const URL_RE = /(?:https?|wss?|ftp):\/\/[^\s"'<>()[\]{},;\\]+/gi;
const EMAIL_RE = /\b([a-zA-Z0-9][a-zA-Z0-9._%+-]{0,63})@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)\b/g;
const BARE_DOMAIN_RE = /(?:^|[\s"'`(\[{<,;:=])((?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,24})(?=$|[\s"'`)\]}>,;:/?#])/g;

function truncateScanInput(text: string): string {
  return text.length > MAX_TAINT_SCAN_CHARS ? text.slice(0, MAX_TAINT_SCAN_CHARS) : text;
}

function safePercentDecodeOnce(text: string): string {
  if (!text.includes('%')) return text;
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
}

function isIgnoredHost(host: string): boolean {
  if (!host) return true;
  if (IGNORED_LOCAL_HOSTS.has(host)) return true;
  if (host.endsWith('.local') || host.endsWith('.localhost')) return true;
  return false;
}

function normalizeHost(rawHost: string, stripWww = true): string | null {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host || isIgnoredHost(host)) return null;
  if (stripWww && host.startsWith('www.') && host.split('.').length >= 3) {
    host = host.slice(4);
  }
  if (isIgnoredHost(host)) return null;
  return host;
}

function normalizeEmail(local: string, domain: string): string | null {
  const cleanDomain = normalizeHost(domain, false);
  if (!cleanDomain) return null;
  const parts = cleanDomain.split('.');
  const tld = parts[parts.length - 1] ?? '';
  if (!/^[a-z]{2,24}$/.test(tld)) return null;
  return `${local.toLowerCase()}@${cleanDomain}`;
}

function tryParseUrlHost(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return normalizeHost(parsed.hostname, true);
  } catch {
    return null;
  }
}

function scanSingleVariant(text: string, out: Set<string>): void {
  // 1. Explicit URLs (any valid scheme + hostname or public IP)
  URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(text)) !== null) {
    const cleaned = match[0].replace(/[.,;:!?)\]}'"]+$/g, '');
    const host = tryParseUrlHost(cleaned);
    if (host) out.add(host);
  }

  // 2. Email addresses (skip URL userinfo like https://user@host.com)
  EMAIL_RE.lastIndex = 0;
  while ((match = EMAIL_RE.exec(text)) !== null) {
    const prevChar = match.index > 0 ? text[match.index - 1] : '';
    if (prevChar === '/' || prevChar === ':') continue;
    const local = match[1] ?? '';
    const domain = match[2] ?? '';
    const email = normalizeEmail(local, domain);
    if (email) out.add(email);
  }

  // 3. Bare outbound domains (strictly filtered by curated public TLDs)
  BARE_DOMAIN_RE.lastIndex = 0;
  while ((match = BARE_DOMAIN_RE.exec(text)) !== null) {
    const rawDomain = match[1] ?? '';
    const parts = rawDomain.toLowerCase().split('.');
    const tld = parts[parts.length - 1] ?? '';
    if (!OUTBOUND_DOMAIN_TLDS.has(tld)) continue;
    const host = normalizeHost(rawDomain, true);
    if (host) out.add(host);
  }
}

function scanSegmentIntoSet(segment: string, out: Set<string>): void {
  scanSingleVariant(segment, out);

  const decodedOnce = safePercentDecodeOnce(segment);
  if (decodedOnce !== segment) {
    scanSingleVariant(truncateScanInput(decodedOnce), out);
    const decodedTwice = safePercentDecodeOnce(decodedOnce);
    if (decodedTwice !== decodedOnce) {
      scanSingleVariant(truncateScanInput(decodedTwice), out);
    }
  }
}

export function extractTargets(text: string): string[] {
  if (!text) return [];
  const bounded = truncateScanInput(text);
  const out = new Set<string>();
  scanSegmentIntoSet(bounded, out);
  return Array.from(out).sort();
}

export function extractTargetsWindowed(text: string): { targets: string[]; truncated: boolean } {
  if (!text) return { targets: [], truncated: false };
  if (text.length <= MAX_TAINT_SCAN_CHARS) {
    const out = new Set<string>();
    scanSegmentIntoSet(text, out);
    return { targets: Array.from(out).sort(), truncated: false };
  }

  const headSize = Math.floor(MAX_TAINT_SCAN_CHARS / 2);
  const tailSize = MAX_TAINT_SCAN_CHARS - headSize;
  const out = new Set<string>();
  scanSegmentIntoSet(text.slice(0, headSize), out);
  scanSegmentIntoSet(text.slice(-tailSize), out);
  return { targets: Array.from(out).sort(), truncated: true };
}

function isHostMatchingSet(candidate: string, set: ReadonlySet<string>): boolean {
  if (set.has(candidate)) return true;
  for (const entry of set) {
    if (candidate.endsWith(`.${entry}`)) return true;
  }
  return false;
}

function serializePayload(actionPayload: string | Record<string, unknown>): string {
  if (typeof actionPayload === 'string') return actionPayload;
  try {
    return JSON.stringify(actionPayload);
  } catch {
    return String(actionPayload);
  }
}

export class RunTaintTracker {
  #observedExternalContent = false;
  #scanTruncated = false;
  readonly #trustedHosts = new Set<string>();
  readonly #trustedEmails = new Set<string>();
  readonly #externalHosts = new Set<string>();
  readonly #externalEmails = new Set<string>();

  get observedExternalContent(): boolean {
    return this.#observedExternalContent;
  }

  get scanTruncated(): boolean {
    return this.#scanTruncated;
  }

  get trustedTargets(): string[] {
    return [...this.#trustedHosts, ...this.#trustedEmails].sort();
  }

  get externalTargets(): string[] {
    return [...this.#externalHosts, ...this.#externalEmails].sort();
  }

  recordTrustedText(text: string): void {
    if (!text) return;
    for (const target of extractTargetsWindowed(text).targets) {
      this.#addTrustedNormalized(target);
    }
  }

  recordTrustedTargets(targets: Iterable<string>): void {
    for (const raw of targets) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const extracted = extractTargets(trimmed);
      if (extracted.length > 0) {
        for (const t of extracted) this.#addTrustedNormalized(t);
        continue;
      }
      const atIdx = trimmed.indexOf('@');
      if (atIdx > 0 && atIdx < trimmed.length - 1) {
        const email = normalizeEmail(trimmed.slice(0, atIdx), trimmed.slice(atIdx + 1));
        if (email) this.#trustedEmails.add(email);
      } else if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,24}$/.test(trimmed)) {
        const host = normalizeHost(trimmed, true);
        if (host) this.#trustedHosts.add(host);
      }
    }
  }

  recordExternalObservation(text: string): void {
    this.#observedExternalContent = true;
    if (!text) return;
    if (text.length > MAX_TAINT_SCAN_CHARS) {
      this.#scanTruncated = true;
    }
    for (const target of extractTargets(text)) {
      const atIdx = target.indexOf('@');
      if (atIdx > 0) {
        this.#externalEmails.add(target);
        const domainHost = normalizeHost(target.slice(atIdx + 1), true);
        if (domainHost) this.#externalHosts.add(domainHost);
      } else {
        this.#externalHosts.add(target);
      }
    }
  }

  computeOutsideOnlyTargets(actionPayload: string | Record<string, unknown>): string[] {
    if (!this.#observedExternalContent) return [];
    const serialized = serializePayload(actionPayload);
    const { targets: candidates } = extractTargetsWindowed(serialized);
    if (candidates.length === 0) return [];

    const outsideOnly: string[] = [];
    for (const candidate of candidates) {
      const atIdx = candidate.indexOf('@');
      if (atIdx > 0) {
        const domain = candidate.slice(atIdx + 1);
        const trusted = this.#trustedEmails.has(candidate);
        const fromExternal =
          this.#externalEmails.has(candidate) || isHostMatchingSet(domain, this.#externalHosts);
        if (!trusted && fromExternal) {
          outsideOnly.push(candidate);
        }
      } else {
        const trusted = isHostMatchingSet(candidate, this.#trustedHosts);
        const fromExternal = isHostMatchingSet(candidate, this.#externalHosts);
        if (!trusted && fromExternal) {
          outsideOnly.push(candidate);
        }
      }
    }
    return outsideOnly.sort();
  }

  buildTaintContext(
    actionPayload: string | Record<string, unknown>,
    opts?: { lastingWriteKind?: LastingWriteKind; ownerIntentDigest?: string },
  ): ActionTaintContextWithScan {
    const serialized = serializePayload(actionPayload);
    const payloadTruncated = serialized.length > MAX_TAINT_SCAN_CHARS;
    const ctx: ActionTaintContextWithScan = {
      observedExternalContent: this.#observedExternalContent,
      outsideOnlyTargets: this.computeOutsideOnlyTargets(serialized),
    };
    if (this.#scanTruncated || payloadTruncated) {
      ctx.scanTruncated = true;
    }
    if (opts?.lastingWriteKind) {
      ctx.lastingWriteKind = opts.lastingWriteKind;
    }
    if (opts?.ownerIntentDigest) {
      ctx.ownerIntentDigest = opts.ownerIntentDigest;
    }
    return ctx;
  }

  #addTrustedNormalized(target: string): void {
    if (target.includes('@')) {
      this.#trustedEmails.add(target);
    } else {
      this.#trustedHosts.add(target);
    }
  }
}
