import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runRatchetsCheck,
  runRatchetsFreeze,
  runRatchetsTighten,
} from '../scripts/checks/ratchets.mjs';
import noExplicitAnyRule from '../scripts/checks/ratchets/no-explicit-any.mjs';
import noSilentCatchRule from '../scripts/checks/ratchets/no-silent-catch.mjs';
import noTsSuppressRule from '../scripts/checks/ratchets/no-ts-suppress.mjs';
import webFileLinesRule from '../scripts/checks/ratchets/web-file-lines.mjs';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pegas-ratchets-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'scripts', 'checks', 'ratchets'), { recursive: true });
  return dir;
}

function writeFile(rootDir: string, relPath: string, content: string): void {
  const fullPath = path.join(rootDir, relPath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf-8');
}

function writePatternRule(rootDir: string, name = 'no-todo'): void {
  writeFile(
    rootDir,
    `scripts/checks/ratchets/${name}.mjs`,
    `export default {
  name: ${JSON.stringify(name)},
  include: ['src/**/*.ts'],
  exclude: ['src/ignored/**'],
  message: 'Remove TODO markers before committing.',
  pattern: /\\bTODO\\b/g,
};
`,
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ENG-06 Ratchets Engine', () => {
  it('fails check when an unlisted new file introduces a violation and reports exact metadata', async () => {
    const dir = createTempWorkspace();
    writePatternRule(dir);
    writeFile(dir, 'src/clean.ts', 'export const ok = 1;\n');
    writeFile(dir, 'src/new-feature.ts', 'const a = 1;\n// TODO fix me\nconst b = 2;\n// TODO again\n');
    writeFile(dir, 'src/ignored/skip.ts', '// TODO ignored by exclude\n');

    const res = await runRatchetsCheck(dir);
    expect(res.ok).toBe(false);
    expect(res.violations).toHaveLength(1);
    const [v] = res.violations;
    expect(v?.rule).toBe('no-todo');
    expect(v?.file).toBe('src/new-feature.ts');
    expect(v?.current).toBe(2);
    expect(v?.baseline).toBe(0);
    expect(v?.lines).toEqual([2, 4]);
    expect(v?.message).toBe('Remove TODO markers before committing.');
    expect(res.report).toContain('src/new-feature.ts');
    expect(res.report).toContain('current=2 > baseline=0');
    expect(res.report).toContain('lines: 2, 4');
    expect(res.report).toContain('Remove TODO markers before committing.');
  });

  it('passes when baselined files stay <= baseline and fails when count exceeds baseline', async () => {
    const dir = createTempWorkspace();
    writePatternRule(dir);
    writeFile(dir, 'src/legacy.ts', '// TODO one\n// TODO two\n');
    writeFile(
      dir,
      'scripts/checks/ratchets/no-todo.baseline.json',
      `${JSON.stringify({ 'src/legacy.ts': 2 }, null, 2)}\n`,
    );

    const equalRes = await runRatchetsCheck(dir);
    expect(equalRes.ok, equalRes.report).toBe(true);

    writeFile(dir, 'src/legacy.ts', '// TODO one\n');
    const lowerRes = await runRatchetsCheck(dir);
    expect(lowerRes.ok, lowerRes.report).toBe(true);
    expect(lowerRes.tightenable).toHaveLength(1);

    writeFile(dir, 'src/legacy.ts', '// TODO one\n// TODO two\n// TODO three\n');
    const higherRes = await runRatchetsCheck(dir);
    expect(higherRes.ok).toBe(false);
    expect(higherRes.violations).toHaveLength(1);
    expect(higherRes.violations[0]?.current).toBe(3);
    expect(higherRes.violations[0]?.baseline).toBe(2);
    expect(higherRes.violations[0]?.lines).toEqual([1, 2, 3]);
  });

  it('tighten lowers counts, removes zeroed/deleted files, and deletes empty baseline files', async () => {
    const dir = createTempWorkspace();
    writePatternRule(dir);
    writeFile(dir, 'src/a.ts', '// TODO one\n');
    writeFile(dir, 'src/b.ts', 'export const clean = true;\n');
    const baselinePath = path.join(dir, 'scripts', 'checks', 'ratchets', 'no-todo.baseline.json');
    writeFile(
      dir,
      'scripts/checks/ratchets/no-todo.baseline.json',
      `${JSON.stringify({ 'src/a.ts': 3, 'src/b.ts': 1, 'src/deleted.ts': 2 }, null, 2)}\n`,
    );

    const tightenRes = await runRatchetsTighten(dir);
    expect(tightenRes.ok, tightenRes.report).toBe(true);
    expect(JSON.parse(readFileSync(baselinePath, 'utf-8'))).toEqual({
      'src/a.ts': 1,
    });

    // Clean the last remaining file -> tighten removes the empty baseline file
    writeFile(dir, 'src/a.ts', 'export const cleanNow = true;\n');
    const tightenEmptyRes = await runRatchetsTighten(dir);
    expect(tightenEmptyRes.ok, tightenEmptyRes.report).toBe(true);
    expect(existsSync(baselinePath)).toBe(false);
  });

  it('tighten refuses to raise baseline and leaves baseline untouched when any file exceeds limit', async () => {
    const dir = createTempWorkspace();
    writePatternRule(dir);
    writeFile(dir, 'src/a.ts', '// TODO one\n// TODO two\n// TODO three\n');
    writeFile(dir, 'src/b.ts', 'export const clean = true;\n');
    const baselinePath = path.join(dir, 'scripts', 'checks', 'ratchets', 'no-todo.baseline.json');
    const originalBaseline = `${JSON.stringify({ 'src/a.ts': 2, 'src/b.ts': 1 }, null, 2)}\n`;
    writeFile(dir, 'scripts/checks/ratchets/no-todo.baseline.json', originalBaseline);

    const tightenRes = await runRatchetsTighten(dir);
    expect(tightenRes.ok).toBe(false);
    expect(tightenRes.violations).toHaveLength(1);
    expect(tightenRes.violations[0]?.file).toBe('src/a.ts');
    expect(readFileSync(baselinePath, 'utf-8')).toBe(originalBaseline);
  });

  it('freeze writes sorted JSON omitting zero-violation files and never writes empty baseline files', async () => {
    const dir = createTempWorkspace();
    writePatternRule(dir);
    writeFile(dir, 'src/z.ts', '// TODO z\n');
    writeFile(dir, 'src/a.ts', '// TODO a1\n// TODO a2\n');
    writeFile(dir, 'src/clean.ts', 'export const x = 42;\n');

    const baselinePath = path.join(dir, 'scripts', 'checks', 'ratchets', 'no-todo.baseline.json');
    const freezeRes = await runRatchetsFreeze(dir, 'no-todo');
    expect(freezeRes.ok).toBe(true);
    expect(freezeRes.fileCount).toBe(2);
    expect(freezeRes.totalCount).toBe(3);

    const raw = readFileSync(baselinePath, 'utf-8');
    expect(raw).toBe('{\n  "src/a.ts": 2,\n  "src/z.ts": 1\n}\n');

    // Remove all violations -> freeze removes stale baseline instead of writing {}
    unlinkSync(path.join(dir, 'src', 'a.ts'));
    unlinkSync(path.join(dir, 'src', 'z.ts'));
    const emptyFreezeRes = await runRatchetsFreeze(dir, 'no-todo');
    expect(emptyFreezeRes.ok).toBe(true);
    expect(emptyFreezeRes.fileCount).toBe(0);
    expect(emptyFreezeRes.removedEmpty).toBe(true);
    expect(existsSync(baselinePath)).toBe(false);
  });

  it('built-in Pegas rules accurately match violations while ignoring safe patterns', () => {
    // 1. no-explicit-any
    const anyText = [
      'const safe = "x: any as any <any>";',
      '// comment: any',
      'const jsxApostrophe = "<p>Don\'t break</p>";',
      'export function bad(x: any): Record<string, any> {',
      '  return x as any;',
      '}',
      'const g = Array<any>();',
    ].join('\n');
    const anyHit = noExplicitAnyRule.count(anyText);
    expect(anyHit.count).toBe(4);
    expect(anyHit.lines).toEqual([4, 4, 5, 7]);

    // 2. no-ts-suppress
    const suppressText = [
      'const literal = "// @ts-ignore";',
      '// @ts-ignore legacy',
      '/* @ts-expect-error */',
      '/// @ts-nocheck',
    ].join('\n');
    const suppressHit = noTsSuppressRule.count(suppressText);
    expect(suppressHit.count).toBe(3);
    expect(suppressHit.lines).toEqual([2, 3, 4]);

    // 3. no-silent-catch
    const catchText = [
      '// doc comment: never use catch {} or .catch(() => {})',
      'try { a(); } catch { /* expected */ }',
      'try { b(); } catch {}',
      'try { c(); } catch (err) {\n  \n}',
      'Promise.resolve().catch(() => {});',
      'Promise.resolve().catch(() => undefined);',
      'Promise.resolve().catch(() => undefined); // documented best effort',
      'Promise.resolve().catch(() => ({ ok: false }));',
    ].join('\n');
    const catchHit = noSilentCatchRule.count(catchText);
    expect(catchHit.count).toBe(4);
    expect(catchHit.lines).toEqual([3, 4, 7, 8]);

    // 4. web-file-lines
    const lines400 = Array.from({ length: 400 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    const lines401 = `${lines400}\nexport const extra = 1;`;
    expect(webFileLinesRule.count(lines400)).toEqual({ count: 0, lines: [] });
    expect(webFileLinesRule.count(lines401)).toEqual({ count: 401, lines: [401] });
  });

  it('passes cleanly on the real repository under 1 second', async () => {
    const res = await runRatchetsCheck(process.cwd());
    expect(res.rulesChecked).toBe(4);
    expect(res.ok, res.report).toBe(true);
    expect(res.durationMs).toBeLessThan(1000);
  });
});
