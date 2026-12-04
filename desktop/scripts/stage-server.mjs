import { cp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { stagePiRuntime } from './stage-pi-runtime.mjs';

const serverDir = new URL('../../server/', import.meta.url);
const outputDir = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]) + sep)
  : new URL('../dist/server-runtime/', import.meta.url);
await build({
  entryPoints: {
    index: fileURLToPath(new URL('src/index.ts', serverDir)),
    'playwright-mcp-stdio': fileURLToPath(new URL('src/mcp/playwright-mcp-stdio.ts', serverDir)),
    'install-playwright': fileURLToPath(new URL('src/mcp/install-playwright.ts', serverDir)),
  },
  outdir: fileURLToPath(outputDir),
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  external: ['playwright', '@playwright/mcp'],
  banner: { js: 'import { createRequire as createNodeRequire } from "node:module"; const require = createNodeRequire(import.meta.url);' },
});
await cp(new URL('src/storage/migrations/', serverDir), new URL('migrations/', outputDir), { recursive: true });
const require = createRequire(new URL('package.json', serverDir));
const mcpManifest = require.resolve('@playwright/mcp/package.json');
const requireFromMcp = createRequire(mcpManifest);
await Promise.all([
  ['@playwright/mcp', mcpManifest],
  ['playwright', require.resolve('playwright/package.json')],
  ['playwright-core', requireFromMcp.resolve('playwright-core/package.json')],
].map(([name, manifest]) =>
  cp(dirname(manifest), new URL(`node_modules/${name}/`, outputDir), { recursive: true })));

if (!process.argv[2] && process.platform === 'darwin') {
  await stagePiRuntime(fileURLToPath(new URL('../dist/pi-runtime', import.meta.url)));
}
