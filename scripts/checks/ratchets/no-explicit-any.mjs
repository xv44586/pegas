import ts from 'typescript';

export default {
  name: 'no-explicit-any',
  include: [
    'packages/contracts/src/**/*.{ts,tsx}',
    'server/src/**/*.{ts,tsx}',
    'web/src/**/*.{ts,tsx}',
    'desktop/src/**/*.ts',
  ],
  message:
    'Avoid explicit `any`. Define a Zod contract in @pegas/contracts or type as `unknown` and narrow explicitly.',
  count(text, relPath = 'source.ts') {
    if (!/\bany\b/.test(text)) return { count: 0, lines: [] };
    const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest);
    const lines = [];

    function visit(node) {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
      }
      ts.forEachChild(node, visit);
    }

    visit(source);
    return { count: lines.length, lines };
  },
};
