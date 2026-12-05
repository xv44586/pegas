import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);

it('rebuilds only current contract output and keeps the last successful build on a compile error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pegas contracts build '));
  try {
    const contracts = join(root, 'packages', 'contracts');
    const source = join(contracts, 'src');
    const output = join(contracts, 'dist');
    mkdirSync(source, { recursive: true });
    mkdirSync(join(root, 'scripts'));
    cpSync('packages/contracts', contracts, {
      recursive: true,
      filter: (path) => !['dist', 'node_modules', 'src'].includes(basename(path)),
    });
    cpSync('scripts/build-output.mjs', join(root, 'scripts', 'build-output.mjs'));
    cpSync('tsconfig.base.json', join(root, 'tsconfig.base.json'));
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction');

    const entry = join(source, 'index.ts');
    const stale = join(source, 'retired.ts');
    const adjacent = join(contracts, 'keep.txt');
    const build = () => exec(process.execPath, ['--run', 'build'], { cwd: contracts });
    const listOutput = () => readdirSync(output).sort();
    writeFileSync(entry, 'export const current = 1;\n');
    writeFileSync(stale, 'export const retired = true;\n');
    writeFileSync(adjacent, 'outside the build output\n');
    await build();
    expect(listOutput()).toContain('retired.js');

    rmSync(stale);
    writeFileSync(entry, 'export const current = 2;\n');
    await build();
    const currentFiles = ['index.d.ts', 'index.js', 'index.js.map'];
    expect(listOutput()).toEqual(currentFiles);
    const readOutput = () => currentFiles.map((file) => readFileSync(join(output, file), 'utf8'));
    const [declaration, javascript, sourceMap] = readOutput();
    expect(declaration).toContain('declare const current = 2');
    expect(javascript).toContain('export const current = 2');
    expect(JSON.parse(sourceMap!).sources).toEqual(['../src/index.ts']);

    writeFileSync(entry, 'export const current: number = false;\n');
    await expect(build()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('TS2322') });
    expect(listOutput()).toEqual(currentFiles);
    expect(readOutput()).toEqual([declaration, javascript, sourceMap]);
    expect(readFileSync(adjacent, 'utf8')).toBe('outside the build output\n');
    expect(readdirSync(contracts).filter((file) => file.startsWith('.dist-build-'))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
