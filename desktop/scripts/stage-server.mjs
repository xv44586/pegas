import { cp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { replaceBuildDirectory } from '../../scripts/build-output.mjs';
import { stageMigrations } from '../../scripts/migration-artifacts.mjs';
import { stageCuaRuntime } from './stage-cua-runtime.mjs';
import { stagePiRuntime } from './stage-pi-runtime.mjs';

const serverDir = fileURLToPath(new URL('../../server/', import.meta.url));
const migrations = join(serverDir, 'src', 'storage', 'migrations');

async function bundleServer(output) {
  await build({
    entryPoints: {
      index: join(serverDir, 'src', 'index.ts'),
      'playwright-mcp-stdio': join(serverDir, 'src', 'mcp', 'playwright-mcp-stdio.ts'),
      'install-playwright': join(serverDir, 'src', 'mcp', 'install-playwright.ts'),
    },
    outdir: output,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: ['playwright', '@playwright/mcp'],
    banner: { js: 'import { createRequire as createNodeRequire } from "node:module"; const require = createNodeRequire(import.meta.url);' },
  });
  const require = createRequire(join(serverDir, 'package.json'));
  const mcpManifest = require.resolve('@playwright/mcp/package.json');
  const requireFromMcp = createRequire(mcpManifest);
  const packages = [
    ['@playwright/mcp', mcpManifest],
    ['playwright', require.resolve('playwright/package.json')],
    ['playwright-core', requireFromMcp.resolve('playwright-core/package.json')],
  ];
  for (const [name, manifest] of packages) {
    await cp(dirname(manifest), join(output, 'node_modules', name), { recursive: true });
  }
}

if (process.argv[2]) {
  const output = resolve(process.argv[2]);
  await bundleServer(output);
  // A caller-provided directory can contain neighboring, caller-owned files.
  await replaceBuildDirectory(join(output, 'migrations'), (staging) => stageMigrations(migrations, staging));
} else {
  const output = fileURLToPath(new URL('../dist/server-runtime', import.meta.url));
  await replaceBuildDirectory(output, async (staging) => {
    await bundleServer(staging);
    stageMigrations(migrations, join(staging, 'migrations'));
  });
  if (process.platform === 'darwin' || process.platform === 'win32') {
    await stagePiRuntime(fileURLToPath(new URL('../dist/pi-runtime', import.meta.url)));
  }
  if (process.platform === 'darwin') {
    await stageCuaRuntime(fileURLToPath(new URL('../release/.cua-runtime', import.meta.url)));
  }
}
