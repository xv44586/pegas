import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('loads the built Electron main entry outside the workspace with only Electron available', () => {
  const app = mkdtempSync(join(tmpdir(), 'pegas-desktop-package-'));
  const buildMain = fileURLToPath(new URL('../desktop/scripts/build-main.mjs', import.meta.url));
  const entry = join(app, 'dist', 'main.js');
  const electron = join(app, 'node_modules', 'electron', 'index.js');
  const env = { ...process.env, NODE_PATH: undefined, NODE_OPTIONS: undefined, PEGAS_HOME: join(app, 'data') };
  try {
    writeFileSync(join(app, 'package.json'), JSON.stringify({ type: 'module' }));
    mkdirSync(dirname(electron), { recursive: true });
    writeFileSync(electron, `module.exports = { app: {
      requestSingleInstanceLock: () => false,
      exit: code => console.log('Electron main loaded', code),
    } };`);
    execFileSync(process.execPath, [buildMain, entry], { env, timeout: 15_000 });
    const output = execFileSync(process.execPath, [entry], { cwd: app, env, encoding: 'utf8', timeout: 5_000 });
    expect(output.trim()).toBe('Electron main loaded 0');
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});
