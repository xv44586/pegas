import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync,
  realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { HttpError } from './errors.js';
import { PrivacyMasker } from './privacy-masker.js';
import { readFilePrefix } from './read-file-prefix.js';

const fileLimit = 64 * 1024;
const catalogueLimit = 48;
const folderScanLimit = 256;
export const skillDraftLimit = 4_000;
export const skillName = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const skillVersion = z.string().regex(/^[a-f0-9]{64}$/);
const meta = z.object({ name: skillName, description: z.string().trim().min(1).max(1024),
  'disable-model-invocation': z.boolean().optional() });
const masker = new PrivacyMasker();
const versionOf = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const identityOf = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
const changed = () => new HttpError(409, 'skill_target_changed', 'Skill 或目录已变化，请刷新后重新申请。');

type SkillFile = { name: string; text: string; version: string; directoryIdentity: string; fileIdentity: string };
export type SkillSnapshot = SkillFile & { location?: string };
export interface SkillWrite {
  kind: 'skill';
  target: string;
  name: string;
  rootIdentity: string;
  previous: SkillFile | null;
  replacement: string;
}

function metadata(text: string, name: string) {
  const normalized = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const end = normalized.indexOf('\n---', 3);
  if (!normalized.startsWith('---\n') || end < 5 || end > 8196 || text.includes('\0')) return;
  const body = normalized.slice(end + 4);
  if (!/^[ \t]*\n/.test(body) || !body.trim()) return;
  const yaml = normalized.slice(4, end);
  try {
    const doc = parseDocument(yaml);
    if (doc.errors.length) return;
    const parsed = meta.safeParse(doc.toJS({ maxAliasCount: 0 }));
    if (parsed.success && parsed.data.name === name) return parsed.data;
  } catch {
    // Skip unreadable frontmatter and disallow aliases in Skill metadata.
  }
}

function directory(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory() || realpathSync(path) !== path) throw changed();
  return identityOf(info);
}

function storePath(home: string) {
  return join(realpathSync(home), 'skills');
}

function readSkill(root: string, name: string): SkillFile {
  const dir = join(root, name);
  const directoryIdentity = directory(dir);
  const path = join(dir, 'SKILL.md');
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(fileLimit)) throw changed();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (identityOf(opened) !== identityOf(before) || !opened.isFile() || opened.nlink !== 1n || realpathSync(path) !== path) throw changed();
    const bytes = readFilePrefix(fd, fileLimit + 1);
    const after = fstatSync(fd, { bigint: true });
    if (directory(dir) !== directoryIdentity || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs
      || BigInt(bytes.length) !== opened.size || bytes.length > fileLimit || !isUtf8(bytes) || bytes.includes(0)) throw changed();
    return { name, text: bytes.toString('utf8'), version: versionOf(bytes), directoryIdentity, fileIdentity: identityOf(opened) };
  } finally {
    closeSync(fd);
  }
}

function catalogue(root: string, adding = false, stagingName?: string): SkillFile[] {
  const rootIdentity = directory(root);
  const names: string[] = [];
  const dir = opendirSync(root);
  try {
    let examined = 0;
    for (;;) {
      const item = dir.readSync();
      if (!item) break;
      if (item.name === stagingName) continue;
      examined += 1;
      if (examined > folderScanLimit - Number(adding)) {
        throw new HttpError(409, 'skill_catalogue_full', 'Skill 目录条目已达上限，请整理后再试。');
      }
      if (item.isDirectory() && skillName.safeParse(item.name).success) names.push(item.name);
    }
  } finally { dir.closeSync(); }
  const entries: SkillFile[] = [];
  for (const name of names.sort()) {
    try {
      const file = readSkill(root, name);
      const data = metadata(file.text, name);
      if (data && !data['disable-model-invocation'] && masker.mask(file.text) === file.text) entries.push(file);
      if (entries.length === catalogueLimit) break;
    } catch {
      // A malformed, inaccessible, or concurrently edited Skill cannot be offered this Run.
    }
  }
  if (directory(root) !== rootIdentity) throw changed();
  return entries;
}

export function snapshotSkills(home: string): SkillSnapshot[] {
  try { return catalogue(storePath(home)); }
  catch { return []; }
}

function assertWillLoad(root: string, name: string, replacing: boolean, stagingName?: string) {
  const current = catalogue(root, !replacing, stagingName);
  if (replacing ? current.some(entry => entry.name === name) : current.length < catalogueLimit) return;
  throw new HttpError(409, 'skill_catalogue_full', 'Skill 目录已达容量上限，请整理后再申请。');
}

function assertTarget(root: string, operation: SkillWrite) {
  if (directory(root) !== operation.rootIdentity) throw changed();
  if (!operation.previous) {
    if (lstatSync(join(root, operation.name), { throwIfNoEntry: false })) throw changed();
    return;
  }
  try {
    const actual = readSkill(root, operation.name);
    const expected = operation.previous;
    if (actual.directoryIdentity === expected.directoryIdentity && actual.fileIdentity === expected.fileIdentity
      && actual.version === expected.version) return;
  } catch {
    // A replaced or unreadable predecessor cannot be overwritten.
  }
  throw changed();
}

export function draftSkill(home: string, name: string, replacement: string, previous: SkillFile | null): SkillWrite {
  const data = metadata(replacement, name);
  if (!data || Buffer.from(replacement).toString('utf8') !== replacement) {
    throw new HttpError(400, 'skill_draft_invalid', '请提供与 Skill 名称一致的 YAML name、description 和 UTF-8 正文。');
  }
  if (data['disable-model-invocation']) throw new HttpError(400, 'skill_draft_disabled', '对话保存的 Skill 需开启自动调用。');
  if (replacement.length > skillDraftLimit || (previous && previous.text.length > skillDraftLimit)) {
    throw new HttpError(413, 'skill_draft_too_large', '请缩小 Skill，让审批卡能展示完整草稿。');
  }
  if (masker.mask(replacement) !== replacement || (previous && masker.mask(previous.text) !== previous.text)) {
    throw new HttpError(400, 'skill_draft_sensitive', '请移除 Skill 中的凭据再申请。');
  }
  const root = storePath(home);
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    try { mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const operation: SkillWrite = {
    kind: 'skill', target: `skills/${name}/SKILL.md`, name, rootIdentity: directory(root), replacement,
    previous: previous && { name, text: previous.text, version: previous.version,
      directoryIdentity: previous.directoryIdentity, fileIdentity: previous.fileIdentity },
  };
  assertTarget(root, operation);
  assertWillLoad(root, name, Boolean(previous));
  return operation;
}

export function installSkill(home: string, operation: SkillWrite, authorize: () => void) {
  const root = storePath(home);
  const { name, replacement, previous } = operation;
  const data = metadata(replacement, name);
  if (!data || data['disable-model-invocation']) throw changed();
  assertTarget(root, operation);
  assertWillLoad(root, name, Boolean(previous));
  authorize();
  if (previous?.text === replacement) return { version: previous.version, changed: false };
  const stagingName = `.pegas-skill-${randomUUID()}`;
  const temp = join(root, stagingName);
  const fd = openSync(temp, 'wx', 0o600);
  const tempIdentity = identityOf(fstatSync(fd, { bigint: true }));
  const targetDir = join(root, name);
  const target = join(targetDir, 'SKILL.md');
  let createdDirectory: string | undefined;
  try {
    try {
      writeFileSync(fd, replacement, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    assertTarget(root, operation);
    assertWillLoad(root, name, Boolean(previous), stagingName);
    authorize();
    if (previous) {
      renameSync(temp, target);
    } else {
      try { mkdirSync(targetDir, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw changed();
        throw error;
      }
      createdDirectory = directory(targetDir);
      if (directory(root) !== operation.rootIdentity) throw changed();
      linkSync(temp, target);
      createdDirectory = undefined;
    }
    return { version: versionOf(replacement), changed: true };
  } finally {
    const remaining = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
    if (remaining && identityOf(remaining) === tempIdentity) unlinkSync(temp);
    if (createdDirectory && directory(root) === operation.rootIdentity && directory(targetDir) === createdDirectory) {
      try { rmdirSync(targetDir); } catch { /* Leave new or changed directory contents alone. */ }
    }
  }
}
