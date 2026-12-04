import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runRatchetsCheck } from '../scripts/checks/ratchets.mjs';
import noExplicitAnyRule from '../scripts/checks/ratchets/no-explicit-any.mjs';

describe('desktop TypeScript ratchets', () => {
  it('counts any types across declarations and expressions without counting value identifiers', () => {
    const sample = [
      'type Alias = any;',
      'type Grouped = (any | string);',
      'type Tuple = [any, string];',
      'type Intersected = { x: number } & any;',
      'function fallback<T = any>() {}',
      'type Handler = (value: string) => any;',
      'const any = 1;',
      'const flags = 2 | any;',
      'type Key = { any: string };',
      'const label = "as any";',
      '// type Example = any;',
    ].join('\n');

    expect(noExplicitAnyRule.count(sample, 'desktop/src/main.ts')).toEqual({
      count: 6,
      lines: [1, 2, 3, 4, 5, 6],
    });
    expect(noExplicitAnyRule.count('const view = <span>any</span>; const data = null as any;', 'web/src/View.tsx')).toEqual({
      count: 1,
      lines: [1],
    });
  });

  it('reports violations in desktop main and preload through the real ratchet scanner', async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'pegas-desktop-ratchets-'));
    try {
      const src = join(fixture, 'desktop', 'src');
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, 'main.ts'), 'type Args = [any, string];\n');
      writeFileSync(join(src, 'preload.ts'), '// @ts-expect-error fixture\n');

      const rulesDir = fileURLToPath(new URL('../scripts/checks/ratchets/', import.meta.url));
      const result = await runRatchetsCheck(fixture, { rulesDir });
      expect(result.ok).toBe(false);
      expect(result.violations).toEqual([
        expect.objectContaining({ rule: 'no-explicit-any', file: 'desktop/src/main.ts', lines: [1], baseline: 0 }),
        expect.objectContaining({ rule: 'no-ts-suppress', file: 'desktop/src/preload.ts', lines: [1], baseline: 0 }),
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
