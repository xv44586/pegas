import { lineNumberAt, stripStringsAndComments } from '../ratchets.mjs';

const EMPTY_CATCH_BLOCK_RE = /\bcatch(?:\s*\([^)]*\))?\s*\{\s*\}/g;
const SILENT_PROMISE_CATCH_RE =
  /\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*\}|undefined\b|void\s+0\b)\s*\)/g;

export default {
  name: 'no-silent-catch',
  include: ['server/src/**/*.ts'],
  message:
    'Avoid silent catch blocks in server/src. Handle/log the error, or add a brief inline comment explaining why ignoring it is safe.',
  count(text) {
    const withComments = stripStringsAndComments(text, { keepComments: true });
    const codeOnly = stripStringsAndComments(text, { keepComments: false });
    const lines = [];

    EMPTY_CATCH_BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = EMPTY_CATCH_BLOCK_RE.exec(withComments)) !== null) {
      if (codeOnly[match.index] === ' ') continue;
      lines.push(lineNumberAt(withComments, match.index));
    }

    SILENT_PROMISE_CATCH_RE.lastIndex = 0;
    while ((match = SILENT_PROMISE_CATCH_RE.exec(withComments)) !== null) {
      if (codeOnly[match.index] === ' ') continue;
      const after = match.index + match[0].length;
      const lineEnd = withComments.indexOf('\n', after);
      const restOfLine = withComments.slice(after, lineEnd === -1 ? withComments.length : lineEnd);
      if (/\/\/|\/\*/.test(restOfLine)) continue;
      lines.push(lineNumberAt(withComments, match.index));
    }

    lines.sort((a, b) => a - b);
    return { count: lines.length, lines };
  },
};
