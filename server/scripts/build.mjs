import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaceBuildDirectory } from '../../scripts/build-output.mjs';
import { stageMigrations } from '../../scripts/migration-artifacts.mjs';

const server = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const tsc = require.resolve('typescript/bin/tsc');

await replaceBuildDirectory(join(server, 'dist'), (staging) => {
  execFileSync(process.execPath, [tsc, '--outDir', staging], { cwd: server, stdio: 'inherit' });
  stageMigrations(join(server, 'src', 'storage', 'migrations'), join(staging, 'storage', 'migrations'));
});
