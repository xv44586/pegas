import { lineNumberAt, stripStringsAndComments } from '../ratchets.mjs';

const TS_SUPPRESS_RE = /(?:\/\/\/?|\/\*+)\s*@ts-(?:ignore|nocheck|expect-error)\b/g;

export default {
  name: 'no-ts-suppress',
  include: [
    'packages/contracts/src/**/*.{ts,tsx}',
    'server/src/**/*.{ts,tsx}',
    'web/src/**/*.{ts,tsx}',
    'desktop/src/**/*.ts',
  ],
  message:
    'Do not suppress TypeScript diagnostics (@ts-ignore / @ts-nocheck / @ts-expect-error). Fix the underlying type contract instead.',
  count(text) {
    const codeWithComments = stripStringsAndComments(text, { keepComments: true });
    const lines = [];
    TS_SUPPRESS_RE.lastIndex = 0;
    let match;
    while ((match = TS_SUPPRESS_RE.exec(codeWithComments)) !== null) {
      lines.push(lineNumberAt(codeWithComments, match.index));
    }
    return { count: lines.length, lines };
  },
};
