import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { protectedWorkspacePath } from '../domain/protected-workspace-path.js';
import { HttpError } from '../domain/errors.js';
import { readOwnedScope } from './git-diff-collector.js';
import { controlledGitArgs, controlledGitEnv, readControlledGit } from './controlled-git.js';

const limit = 16 * 1024 * 1024;
const conflict = (message: string) => new HttpError(409, 'delivery_changed', message);
type Image = { mode: '100644' | '100755' | '120000' | '040000'; data: string; permissions?: number };
type Version = Image | null;
interface Change { path: string; before: Version; after: Version }
interface Baseline { root: string; scope: string; head: string; permissions?: Array<[string, number]>; dirty: Array<[string, Version]> }
export interface Manifest { runId: string; root: string; scope: string; head: string; changes: Change[]; digest: string }
export const manifestKey = (id: string) => 'delivery.manifest.' + id;
const startKey = (id: string) => 'delivery.start.' + id;
export const undoKey = (m: Manifest) => 'delivery.undo.' + m.digest;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function safePath(root: string, path: string, inspect = false) {
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[\\\x00-\x1f\x7f]/.test(p)) || protectedWorkspacePath(parts)) {
    throw conflict('清单包含受保护或不支持的路径。');
  }
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || realpathSync(parent) !== parent)) {
      if (inspect) return undefined;
      throw conflict('路径父目录已变化。');
    }
  }
  return join(root, path);
}
function image(root: string, path: string): Version {
  const file = safePath(root, path, true);
  if (!file) return null;
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isDirectory()) return { mode: '040000', data: '' };
  if (st.isSymbolicLink()) return { mode: '120000', data: readlinkSync(file, { encoding: 'buffer' }).toString('base64') };
  if (!st.isFile() || st.nlink !== 1 || st.size > limit) throw conflict('此改动无法安全保存完整镜像。');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== st.dev || opened.ino !== st.ino || !opened.isFile()) throw conflict('文件正在变化。');
    return { permissions: opened.mode & 0o777, mode: opened.mode & 0o100 ? '100755' : '100644', data: readFileSync(fd).toString('base64') };
  } finally { closeSync(fd); }
}
function names(args: string[]) {
  return readControlledGit(args).split('\0').filter(Boolean);
}
function trackedPermissions(root: string, args: string[]) {
  const overrides: Array<[string, number]> = [];
  for (const path of names([...args, 'ls-files', '--cached', '-z'])) {
    if (protectedWorkspacePath(path.split('/'))) continue;
    const file = safePath(root, path, true);
    const st = file && lstatSync(file, { throwIfNoEntry: false });
    if (st && st.isFile()) {
      const mode = st.mode & 0o777;
      if (mode !== 0o644 && mode !== 0o755) overrides.push([path, mode]);
    }
  }
  return overrides;
}
function dirty(root: string, args: string[]) {
  const paths = new Set([...names([...args, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', 'HEAD', '--']),
    ...names([...args, 'ls-files', '--others', '--exclude-standard', '-z'])]);
  // Git can consider CRLF bytes clean even though its blob contains LF. Preserve those on-disk bytes.
  for (const item of names([...args, 'ls-files', '--eol', '-z'])) {
    const split = item.indexOf('\t');
    const info = item.slice(0, split);
    if (/w\/(crlf|mixed)/.test(info)) paths.add(item.slice(split + 1));
  }
  let size = 0;
  return [...paths].sort().map((p): [string, Version] => {
    const v = image(root, p);
    size += v?.data.length ?? 0;
    if (size > limit || paths.size > 2048) throw conflict('改动超过可恢复清单上限。');
    return [p, v];
  });
}
// An unsupported or oversized workspace still gets its usual read-only Diff preview.
export function startManifest(ops: OpsRepository, runId: string, root: string, scope: string, parent?: string) {
  try {
    if (realpathSync(root) !== root || readOwnedScope(root) !== scope) return;
    const inherited = parent && ops.getKv<Baseline>(startKey(parent));
    if (inherited && inherited.root === root && inherited.scope === scope) { ops.setKv(startKey(runId), inherited); return; }
    const args = controlledGitArgs(root);
    ops.setKv(startKey(runId), { root, scope, head: readControlledGit([...args, 'rev-parse', 'HEAD']).trim(), permissions: trackedPermissions(root, args), dirty: dirty(root, args) });
  } catch { /* No reversible receipt without a complete baseline. */ }
}
function original(args: string[], head: string, path: string): Version {
  const row = readControlledGit([...args, '--literal-pathspecs', 'ls-tree', '-z', head, '--', path]);
  if (!row) return null;
  if (row.startsWith('040000 tree ')) return { mode: '040000', data: '' };
  const match = /^(100644|100755|120000) blob ([a-f0-9]{40,64})\t/.exec(row);
  if (!match) throw conflict('原始文件类型无法还原。');
  const data = execFileSync('git', [...args, 'cat-file', 'blob', match[2]!], { env: controlledGitEnv(), maxBuffer: limit, timeout: 8000 });
  return { mode: match[1] as Image['mode'], data: data.toString('base64') };
}
export function finishManifest(ops: OpsRepository, runId: string, root: string, scope: string) {
  const start = ops.getKv<Baseline>(startKey(runId));
  if (!start || start.root !== root || start.scope !== scope) return;
  try {
    const args = controlledGitArgs(root);
    if (realpathSync(root) !== root || readOwnedScope(root) !== scope) return;
    const initial = new Map(start.dirty);
    const permissions = new Map(start.permissions);
    const candidates = new Set([...initial.keys(), ...dirty(root, args).map(([p]) => p),
      ...names([...args, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', start.head, 'HEAD', '--'])]);
    // Include intermediate directories when a Git path changes between a file and a tree.
    const originalPaths = new Set(candidates);
    for (const path of originalPaths) {
      const parts = path.split('/');
      let crossing = false;
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/');
        crossing ||= originalPaths.has(parent);
        if (crossing) candidates.add(parent);
      }
    }
    const changes: Change[] = [];
    let size = 0;
    for (const path of [...candidates].sort()) {
      const after = image(root, path);
      const before = initial.has(path) ? initial.get(path)! : original(args, start.head, path);
      if (before && permissions.has(path)) before.permissions = permissions.get(path);
      if (same(before, after)) continue;
      size += (before?.data.length ?? 0) + (after?.data.length ?? 0);
      if (size > limit) throw conflict('清单过大。');
      changes.push({ path, before, after });
    }
    const payload = { runId, root, scope, head: start.head, changes };
    if (changes.length && readOwnedScope(root) === scope) ops.setKv(manifestKey(runId), { ...payload, digest: sha(JSON.stringify(payload)) });
    ops.deleteKv(startKey(runId));
  } catch { ops.deleteKv(manifestKey(runId)); }
}
function permissionsOf(v: Version) {
  if (v?.mode === '100644' || v?.mode === '100755') return v.permissions ?? (v.mode === '100755' ? 0o755 : 0o644);
}
function same(a: Version, b: Version) {
  return a?.mode === b?.mode && a?.data === b?.data && permissionsOf(a) === permissionsOf(b);
}
export function verifyDelivery(m: Manifest) {
  for (const c of m.changes) if (!same(image(m.root, c.path), c.after)) throw conflict('文件已变化，未执行：' + c.path);
}
function replace(root: string, path: string, expected: Version, target: Version) {
  const file = safePath(root, path)!;
  if (!same(image(root, path), expected)) throw conflict('文件版本已变化：' + path);
  if (!target) {
    if (expected?.mode === '040000') rmdirSync(file); else unlinkSync(file);
    return;
  }
  if (target.mode === '040000') { mkdirSync(file, { recursive: true }); return; }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), '.pegas-edit-' + randomUUID());
  try {
    const data = Buffer.from(target.data, 'base64');
    if (target.mode === '120000') symlinkSync(data, tmp);
    else { writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 }); chmodSync(tmp, permissionsOf(target)!); }
    if (!same(image(root, path), expected)) throw conflict('写入前文件已变化：' + path);
    renameSync(tmp, file);
  } finally { if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp); }
}
function undoSteps(m: Manifest): Change[] {
  const removals: Change[] = [];
  const installs: Change[] = [];
  for (const c of m.changes) {
    if (c.before === null) removals.push(c);
    else if (c.after && c.before.mode !== c.after.mode && [c.before.mode, c.after.mode].includes('040000')) {
      removals.push({ ...c, before: null });
      installs.push({ ...c, after: null });
    } else installs.push(c);
  }
  const depth = (change: Change) => change.path.split('/').length;
  return [...removals.sort((a,b) => depth(b) - depth(a)), ...installs.sort((a,b) => depth(a) - depth(b))];
}
function verifyCollapsingDirectories(m: Manifest, steps: Change[]) {
  const paths = new Set(steps.filter(c => !c.before).map(c => c.path));
  for (const c of steps) {
    if (c.after?.mode !== '040000' || c.before) continue;
    for (const entry of readdirSync(safePath(m.root, c.path)!)) {
      if (!paths.has(c.path + '/' + entry)) throw conflict('目录中有其他文件，已保留：' + c.path);
    }
  }
}
type Journal = { state: 'writing' | 'undone' | 'restored' | 'review'; attempted: number };
export function undoDelivery(ops: OpsRepository, m: Manifest, authorize: () => void) {
  const key = undoKey(m);
  const steps = undoSteps(m);
  const prior = ops.getKv<Journal>(key);
  authorize();
  if (prior?.state === 'undone') return;
  const compensate = (n: number) => {
    let clean = true;
    for (const c of steps.slice(0, n).reverse()) {
      try {
        authorize();
        const now = image(m.root, c.path);
        if (same(now, c.before)) replace(m.root, c.path, c.before, c.after);
        else if (!same(now, c.after)) clean = false;
      } catch { clean = false; }
    }
    ops.setKv(key, { state: clean ? 'restored' : 'review', attempted: n });
    throw conflict(clean ? '上次撤销已补偿，可重新确认。' : '部分文件需要人工复核，已保留现场。');
  };
  if (prior?.state === 'review') throw conflict('请先人工复核上次操作。');
  if (prior?.state === 'writing') compensate(prior.attempted);
  verifyDelivery(m);
  verifyCollapsingDirectories(m, steps);
  let written = 0;
  try {
    for (const c of steps) {
      authorize();
      ops.setKv(key, { state: 'writing', attempted: written + 1 });
      replace(m.root, c.path, c.after, c.before);
      written++;
    }
    ops.setKv(key, { state: 'undone', attempted: written });
  } catch { compensate(written); }
}
