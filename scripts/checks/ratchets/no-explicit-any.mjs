import { lineNumberAt, stripStringsAndComments } from '../ratchets.mjs';

const EXPLICIT_ANY_RE = /(?::\s*any\b|\bas\s+any\b|[<,]\s*any(?=\s*[>,[\]|&]))/g;

export default {
  name: 'no-explicit-any',
  include: [
    'packages/contracts/src/**/*.{ts,tsx}',
    'server/src/**/*.{ts,tsx}',
    'web/src/**/*.{ts,tsx}',
  ],
  message:
    'Avoid explicit `any`. Define a Zod contract in @pegas/contracts or type as `unknown` and narrow explicitly.',
  count(text) {
    const code = stripStringsAndComments(text);
    const lines = [];
    EXPLICIT_ANY_RE.lastIndex = 0;
    let match;
    while ((match = EXPLICIT_ANY_RE.exec(code)) !== null) {
      lines.push(lineNumberAt(code, match.index));
    }
    return { count: lines.length, lines };
  },
};
