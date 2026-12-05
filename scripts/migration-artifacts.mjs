import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function readSqlFiles(directory) {
  const files = new Map();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.name.endsWith('.sql')) continue;
    if (!entry.isFile()) throw new Error(`Expected a regular migration file: ${join(directory, entry.name)}`);
    files.set(entry.name, readFileSync(join(directory, entry.name)));
  }
  return files;
}

export function readSourceMigrations(directory) {
  const files = readSqlFiles(directory);
  const versions = new Set();
  for (const name of files.keys()) {
    const version = Number(/^(\d+)_.+\.sql$/.exec(name)?.[1]);
    if (!Number.isSafeInteger(version) || version <= 0 || versions.has(version)) {
      throw new Error(`Invalid or duplicate source migration version: ${name}`);
    }
    versions.add(version);
  }
  if (versions.size === 0) throw new Error(`No source migrations in ${directory}`);
  return { files, version: Math.max(...versions) };
}

export function stageMigrations(source, destination) {
  const { files } = readSourceMigrations(source);
  mkdirSync(destination, { recursive: true });
  for (const [name, bytes] of files) writeFileSync(join(destination, name), bytes);
}

export function assertCompiledMigrations(source, directory) {
  const compiled = readSqlFiles(directory);
  const differences = [];
  for (const [name, bytes] of source.files) {
    const actual = compiled.get(name);
    if (!actual) differences.push(`missing ${name}`);
    else if (!actual.equals(bytes)) differences.push(`changed ${name}`);
  }
  for (const name of compiled.keys()) {
    if (!source.files.has(name)) differences.push(`unexpected ${name}`);
  }
  if (differences.length) {
    throw new Error(`Compiled migrations differ from source (${differences.join(', ')}). Run build first.`);
  }
}
