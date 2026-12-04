import type { SessionPrivacyRedactor } from './privacy-redact.js';

const maxChatLength = 64 * 1024;
const separator = /[\s。！？；，、]/gu;

function lastBoundary(value: string, from: number): number {
  let boundary = 0;
  for (const match of value.slice(0, from).matchAll(separator)) boundary = match.index + match[0].length;
  return boundary;
}

export class ChatStreamRedactor {
  #pending = '';
  #length = 0;

  constructor(private readonly redactor: SessionPrivacyRedactor) {}

  push(text: string): string {
    this.#length += text.length;
    if (this.#length > maxChatLength) throw new Error('Chat reply is too large.');
    this.#pending += text;
    const value = this.#pending;
    let cut = lastBoundary(value, value.length);

    // Ordinary credentials cannot cross a separator. These three forms can.
    let protectedFrom = 0;
    let protectedUntil = 0;
    for (const match of value.matchAll(/-----BEGIN(?= |$)|\b(?:Bearer|Basic)(?=\s)|[a-z][a-z0-9+.-]*:\/\//gi)) {
      if (match.index >= cut) break;
      const suffix = value.slice(match.index + match[0].length);
      let end: number;
      if (match[0].toUpperCase() === '-----BEGIN') {
        const label = /^ ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/.exec(suffix);
        const newline = suffix.search(/[\r\n]/u);
        const footer = label ? `-----END ${label[1]}-----` : '';
        const closing = footer ? suffix.indexOf(footer, label?.[0].length) : -1;
        end = closing >= 0 ? closing + footer.length : !label && newline >= 0 ? newline : Infinity;
      } else {
        const token = match[0].endsWith('://') ? /^[^/\s]*/u : /^\s+[A-Za-z0-9._~+/=-]*/u;
        const remaining = suffix.match(token)?.[0].length ?? 0;
        end = remaining === suffix.length ? Infinity : remaining;
      }
      if (match.index > protectedUntil) protectedFrom = match.index;
      protectedUntil = Math.max(protectedUntil, match.index + match[0].length + end);
      if (protectedUntil > cut) {
        cut = lastBoundary(value, protectedFrom);
        break;
      }
    }

    this.#pending = value.slice(cut);
    return this.redactor.redact(value.slice(0, cut));
  }

  finish(): string {
    const text = this.redactor.redact(this.#pending);
    this.#pending = '';
    return text;
  }
}
