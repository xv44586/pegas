import { cp } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { stagePiRuntime } from './stage-pi-runtime.mjs';

const serverDir = new URL('../../server/', import.meta.url);
const outputDir = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]) + sep)
  : new URL('../dist/server-runtime/', import.meta.url);
await build({
  entryPoints: [fileURLToPath(new URL('src/index.ts', serverDir))],
  outfile: fileURLToPath(new URL('index.mjs', outputDir)),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: { js: 'import { createRequire as createNodeRequire } from "node:module"; const require = createNodeRequire(import.meta.url);' },
});
await cp(new URL('src/storage/migrations/', serverDir), new URL('migrations/', outputDir), { recursive: true });

if (!process.argv[2] && process.platform === 'darwin') {
  await stagePiRuntime(fileURLToPath(new URL('../dist/pi-runtime', import.meta.url)));
}
