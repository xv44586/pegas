import { execFile } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);

function createSmokeFixture(schemaVersion: number, graceful: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'pegas-smoke-signal-'));
  mkdirSync(join(root, 'scripts'));
  for (const script of ['smoke.mjs', 'migration-artifacts.mjs']) {
    cpSync(join('scripts', script), join(root, 'scripts', script));
  }
  const migration = '001_initial.sql';
  for (const directory of ['src', 'dist']) {
    const migrations = join(root, 'server', directory, 'storage', 'migrations');
    mkdirSync(migrations, { recursive: true });
    writeFileSync(join(migrations, migration), 'CREATE TABLE fixture (id INTEGER);\n');
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'server', 'dist', 'index.js'), `
    import { createServer } from 'node:http';
    createServer((req, res) => {
      if (req.url === '/healthz') return res.end(JSON.stringify({ ok: true, schemaVersion: ${schemaVersion} }));
      if (!req.headers.authorization) return res.writeHead(401).end();
      if (req.url === '/v1/sse') return res.writeHead(200, { 'content-type': 'text/event-stream' }).end();
      res.end();
    }).listen(Number(process.env.PEGAS_PORT), '127.0.0.1');
    ${graceful ? "process.on('SIGTERM', () => process.exit(0));" : ''}
  `);
  return {
    root,
    compiledMigrations: join(root, 'server', 'dist', 'storage', 'migrations'),
    run: () => exec(process.execPath, [join(root, 'scripts', 'smoke.mjs'), '--dist'], { timeout: 4000 }),
  };
}

it('accepts a clean candidate whose source has only migration 001', async () => {
  const fixture = createSmokeFixture(1, true);
  try {
    await expect(fixture.run()).resolves.toMatchObject({ stdout: expect.stringContaining('schemaVersion=1') });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it('rejects a compiled server when health reports a different schema from the source', async () => {
  const fixture = createSmokeFixture(999, true);
  try {
    await expect(fixture.run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('expected schemaVersion=1') });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it.each([
  ['unexpected', '001_retired.sql'],
  ['changed', '001_initial.sql'],
  ['missing', '001_initial.sql'],
])('rejects a compiled migration set with %s %s', async (change, file) => {
  const fixture = createSmokeFixture(1, true);
  try {
    const migration = join(fixture.compiledMigrations, file);
    if (change === 'missing') rmSync(migration);
    else writeFileSync(migration, 'CREATE TABLE retired (id INTEGER);\n');
    await expect(fixture.run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(`${change} ${file}`) });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it('replaces retired server output and preserves the last complete build when compilation fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pegas-server-build-'));
  try {
    const server = join(root, 'server');
    const dist = join(server, 'dist');
    const sourceMigrations = join(server, 'src', 'storage', 'migrations');
    const artifactMigrations = join(dist, 'storage', 'migrations');
    mkdirSync(sourceMigrations, { recursive: true });
    mkdirSync(artifactMigrations, { recursive: true });
    if (process.platform !== 'win32') chmodSync(dist, 0o750);
    mkdirSync(join(root, 'scripts'));
    for (const script of ['build-output.mjs', 'migration-artifacts.mjs']) {
      cpSync(join('scripts', script), join(root, 'scripts', script));
    }
    cpSync('server/scripts', join(server, 'scripts'), { recursive: true });
    cpSync('server/tsconfig.json', join(server, 'tsconfig.json'));
    cpSync('tsconfig.base.json', join(root, 'tsconfig.base.json'));
    writeFileSync(join(server, 'package.json'), '{"type":"module"}');
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'junction');
    const runBuild = () => exec(process.execPath, [join(server, 'scripts', 'build.mjs')]);
    const bytes = 'CREATE TABLE fixture (id INTEGER);\n';
    writeFileSync(join(sourceMigrations, '001_v3_initial.sql'), bytes);
    writeFileSync(join(artifactMigrations, '001_initial.sql'), 'CREATE TABLE retired (id INTEGER);\n');
    writeFileSync(join(dist, 'retired.js'), 'export {};');
    writeFileSync(join(server, 'src', 'index.ts'), 'export const active = true;');

    await runBuild();
    expect(readdirSync(dist).sort()).toEqual(['index.d.ts', 'index.js', 'index.js.map', 'storage']);
    if (process.platform !== 'win32') expect(statSync(dist).mode & 0o777).toBe(0o750);
    expect(readdirSync(artifactMigrations)).toEqual(['001_v3_initial.sql']);
    expect(readFileSync(join(artifactMigrations, '001_v3_initial.sql'), 'utf8')).toBe(bytes);
    const lastBuild = readFileSync(join(dist, 'index.js'), 'utf8');
    expect(lastBuild).toContain('export const active = true');
    expect(JSON.parse(readFileSync(join(dist, 'index.js.map'), 'utf8')).sources).toEqual(['../src/index.ts']);

    writeFileSync(join(server, 'src', 'index.ts'), 'export const active: boolean = 123;');
    await expect(runBuild()).rejects.toMatchObject({ code: 1 });
    expect(readFileSync(join(dist, 'index.js'), 'utf8')).toBe(lastBuild);
    expect(readFileSync(join(artifactMigrations, '001_v3_initial.sql'), 'utf8')).toBe(bytes);
    expect(readdirSync(server).filter((name) => name.startsWith('.dist-build-'))).toEqual([]);

    rmSync(dist, { recursive: true });
    writeFileSync(join(server, 'src', 'index.ts'), 'export const active = true;');
    await runBuild();
    if (process.platform !== 'win32') expect(statSync(dist).mode & 0o777).toBe(0o777 & ~process.umask());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it('rejects a compiled server terminated directly by SIGTERM', async () => {
  const fixture = createSmokeFixture(1, false);
  try {
    await expect(fixture.run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Unexpected exit outcome') });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

it('rejects retired migrations before creating an upgrade candidate from an existing build', async () => {
  const fixture = createSmokeFixture(1, true);
  try {
    writeFileSync(join(fixture.compiledMigrations, '001_retired.sql'), 'CREATE TABLE retired (id INTEGER);');
    const home = join(fixture.root, 'home');
    const run = exec(process.execPath, [resolve('scripts/pegas-upgrade.mjs'), '--skip-build'], {
      cwd: fixture.root,
      env: {
        ...process.env,
        PEGAS_HOME: home,
        PEGAS_BASE_URL: 'http://127.0.0.1:0',
        PEGAS_API_TOKEN: 'fixture-token',
        PEGAS_RELEASE_SHA: 'fixture',
        PEGAS_STOP_CMD: 'exit 37',
        PEGAS_RESTART_CMD: 'exit 37',
      },
      timeout: 4000,
    });
    await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('unexpected 001_retired.sql') });
    expect(readdirSync(join(home, 'runtime'))).toEqual(['releases']);
    expect(readdirSync(join(home, 'runtime', 'releases'))).toEqual([]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
