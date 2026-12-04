import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_READ_BYTES = 24 * 1024;
const MAX_EDIT_CHARS = 64 * 1024;
const MAX_READ_LINES = 200;
const MAX_LIST_ENTRIES = 100;
const MAX_SCAN_ENTRIES = 1_000;
const protector = new PrivacyMasker();
const pathSchema = z.string().min(1).max(1024);
const callId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const toolSchema = z.discriminatedUnion('tool', [
  z.object({ callId, tool: z.literal('list_dir'), args: z.object({ path: pathSchema }).strict() }).strict(),
  z.object({ callId, tool: z.literal('read_file'), args: z.object({
    path: pathSchema, startLine: z.number().int().min(1).max(MAX_FILE_BYTES).optional(),
  }).strict() }).strict(),
  z.object({ callId, tool: z.literal('edit_file'), args: z.object({
    path: pathSchema, version: z.string().regex(/^[0-9a-f]{64}$/),
    oldText: z.string().min(1).max(MAX_EDIT_CHARS), newText: z.string().max(MAX_EDIT_CHARS),
  }).strict() }).strict(),
]);
type ToolInput = z.infer<typeof toolSchema>;
export type WorkspaceToolName = ToolInput['tool'];

export interface WorkspaceToolReceipt {
  toolName: WorkspaceToolName;
  argsPreview: string;
  ok: boolean;
  outputPreview: string;
}

export interface WorkspaceToolScope {
  authorize: () => { root: string; canEdit: boolean };
  reserve: () => void;
}

type ToolResult = { ok: true; data: object } | { ok: false; error: string; message: string };

function digest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const protectedNames = new Set([
  '.git', '.pegas', '.pi', '.ssh', '.gnupg', '.netrc', '_netrc', '.npmrc', '.pypirc', '.git-credentials', '.gitconfig',
  '.aws', '.azure', '.kube', '.docker', '.oci', 'application_default_credentials.json',
]);

function protectedName(name: string): boolean {
  const key = name.toLowerCase();
  return protectedNames.has(key) || key.startsWith('.pegas-edit-') || (key.startsWith('.env') && key !== '.env.example')
    || /\.(?:pem|key|p12|pfx|tfstate)(?:\.backup)?$/.test(key) || /^client_secret[^/]*\.json$/.test(key);
}

function deniedPath(): HttpError {
  return new HttpError(403, 'workspace_path_denied', 'Choose an ordinary path inside this workspace.');
}

function workspacePath(root: string, relative: string, directory = false): string {
  if (relative === '.' && directory) return root;
  const segments = relative.split('/');
  if (segments.some((segment, index) => !segment || segment === '.' || segment === '..' || protectedName(segment)
    || /[\x00-\x1f\x7f:\\]/.test(segment) || /[. ]$/.test(segment)
    || (segment.toLowerCase() === 'gcloud' && segments[index - 1]?.toLowerCase() === '.config'))) throw deniedPath();
  let current = root;
  segments.forEach((segment, index) => {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new HttpError(404, 'workspace_file_missing', 'The workspace path does not exist.');
    if (stat.isSymbolicLink() || realpathSync(current) !== current) throw deniedPath();
    if (directory || index < segments.length - 1) {
      if (!stat.isDirectory()) throw deniedPath();
    } else if (!stat.isFile() || stat.nlink !== 1) throw deniedPath();
  });
  return current;
}

function readText(path: string) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw deniedPath();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile() || opened.nlink !== 1n
      || realpathSync(path) !== path) throw deniedPath();
    if (opened.size > BigInt(MAX_FILE_BYTES)) throw new HttpError(413, 'workspace_file_too_large', 'This file is too large for the workspace tool.');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const contents = bytes.subarray(0, offset);
    const after = fstatSync(fd, { bigint: true });
    if (after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || BigInt(offset) !== opened.size) {
      throw new HttpError(409, 'workspace_version_changed', 'The file changed during the read. Try again.');
    }
    if (contents.includes(0) || !isUtf8(contents)) throw new HttpError(415, 'workspace_file_type', 'The workspace tool accepts UTF-8 text only.');
    return { text: contents.toString('utf8'), version: digest(contents), stat: opened };
  } finally {
    closeSync(fd);
  }
}

function listDirectory(root: string, relative: string): object {
  const path = workspacePath(root, relative, true);
  const identity = lstatSync(path, { bigint: true });
  const dir = opendirSync(path);
  const entries: Array<{ name: string; type: 'directory' | 'file' }> = [];
  let truncated = false;
  try {
    for (let i = 0; i <= MAX_SCAN_ENTRIES; i += 1) {
      const entry = dir.readSync();
      if (!entry) break;
      if (i === MAX_SCAN_ENTRIES || entries.length === MAX_LIST_ENTRIES) { truncated = true; break; }
      if (protectedName(entry.name) || (entry.name.toLowerCase() === 'gcloud' && relative.split('/').at(-1)?.toLowerCase() === '.config') || (!entry.isDirectory() && !entry.isFile())) continue;
      entries.push({ name: protector.mask(entry.name), type: entry.isDirectory() ? 'directory' : 'file' });
    }
  } finally {
    dir.closeSync();
  }
  const after = lstatSync(workspacePath(root, relative, true), { bigint: true });
  if (after.dev !== identity.dev || after.ino !== identity.ino) throw deniedPath();
  return { entries, truncated };
}

function previewText(text: string, requestedStart: number) {
  const lines = protector.mask(text).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const selected = lines.slice(requestedStart - 1, requestedStart - 1 + MAX_READ_LINES);
  const preview = selected.join('');
  if (Buffer.byteLength(preview) > MAX_READ_BYTES) {
    // Skip over a line that alone exceeds the preview cap. The cursor indicates the next complete line.
    let bytes = 0;
    let count = 0;
    for (const line of selected) {
      bytes += Buffer.byteLength(line);
      if (bytes > MAX_READ_BYTES) break;
      count += 1;
    }
    return {
      text: count > 0 ? selected.slice(0, count).join('') : '[Line exceeds the preview limit.]\n',
      nextLine: requestedStart + Math.max(1, count),
    };
  }
  return { text: preview, nextLine: requestedStart - 1 + selected.length < lines.length ? requestedStart + selected.length : null };
}

function editFile(root: string, args: Extract<ToolInput, { tool: 'edit_file' }>['args'], authorize: WorkspaceToolScope['authorize']) {
  const path = workspacePath(root, args.path);
  if (args.path.split('/').at(-1)?.toLowerCase() === 'manual.md') throw deniedPath();
  const file = readText(path);
  if (file.version !== args.version) throw new HttpError(409, 'workspace_version_changed', 'Read the file again before editing.');
  const index = file.text.indexOf(args.oldText);
  if (index === -1 || file.text.indexOf(args.oldText, index + 1) !== -1) {
    throw new HttpError(409, 'workspace_edit_conflict', 'The original text must occur exactly once.');
  }
  if (protector.mask(args.oldText) !== args.oldText || protector.mask(args.newText) !== args.newText) throw deniedPath();
  const updated = file.text.slice(0, index) + args.newText + file.text.slice(index + args.oldText.length);
  if (updated.includes('\0')) throw new HttpError(415, 'workspace_file_type', 'The workspace tool accepts UTF-8 text only.');
  if (Buffer.byteLength(updated) > MAX_FILE_BYTES) throw new HttpError(413, 'workspace_file_too_large', 'The edit would exceed the workspace file limit.');
  if (updated === file.text) return { version: file.version, changed: false };

  const parent = dirname(path);
  const parentIdentity = lstatSync(parent, { bigint: true });
  const temporary = join(parent, `.pegas-edit-${randomUUID()}`);
  const fd = openSync(temporary, 'wx', 0o600);
  const tempIdentity = fstatSync(fd, { bigint: true });
  try {
    let prepared;
    try {
      if (realpathSync(temporary) !== temporary) throw deniedPath();
      writeFileSync(fd, updated, 'utf8');
      fchmodSync(fd, Number(file.stat.mode & 0o777n));
      fsyncSync(fd);
      prepared = fstatSync(fd, { bigint: true });
    } finally {
      closeSync(fd);
    }
    const permission = authorize();
    if (!permission.canEdit || permission.root !== root) throw deniedPath();
    const currentParent = lstatSync(parent, { bigint: true });
    const currentTemp = lstatSync(temporary, { bigint: true });
    const current = readText(workspacePath(root, args.path));
    if (currentParent.dev !== parentIdentity.dev || currentParent.ino !== parentIdentity.ino
      || currentTemp.dev !== tempIdentity.dev || currentTemp.ino !== tempIdentity.ino || currentTemp.nlink !== 1n
      || currentTemp.size !== prepared.size || currentTemp.mtimeNs !== prepared.mtimeNs || currentTemp.ctimeNs !== prepared.ctimeNs
      || current.stat.dev !== file.stat.dev || current.stat.ino !== file.stat.ino
      || current.version !== file.version) throw new HttpError(409, 'workspace_version_changed', 'The file changed during the edit. Read it again.');
    renameSync(temporary, path);
    return { version: digest(updated), changed: true };
  } finally {
    const remaining = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    if (remaining?.dev === tempIdentity.dev && remaining.ino === tempIdentity.ino) unlinkSync(temporary);
  }
}

export class WorkspaceToolSession {
  readonly #calls = new Map<string, { digest: string; result: ToolResult; receipt: WorkspaceToolReceipt }>();
  readonly #readVersions = new Map<string, string>();

  constructor(private readonly scope: WorkspaceToolScope) {}

  receipt(id: string): WorkspaceToolReceipt | undefined {
    return this.#calls.get(id)?.receipt;
  }

  run(body: unknown): ToolResult {
    const parsed = toolSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'workspace_tool_input', 'The workspace tool request is invalid.');
    const input = parsed.data;
    const { root, canEdit } = this.scope.authorize();
    const requestDigest = digest(JSON.stringify(input));
    const previous = this.#calls.get(input.callId);
    if (previous) {
      if (previous.digest !== requestDigest) throw new HttpError(409, 'workspace_call_changed', 'Tool call ID already used with different input.');
      if (input.tool !== 'edit_file' || canEdit) return previous.result;
      return { ok: false, error: 'workspace_read_only', message: 'This Run is read-only.' };
    }
    this.scope.reserve();

    let result: ToolResult;
    const path = protector.mask(input.args.path).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 180);
    let outputPreview: string;
    try {
      if (input.tool === 'list_dir') {
        result = { ok: true, data: listDirectory(root, input.args.path) };
        outputPreview = `Listed ${path}.`;
      } else if (input.tool === 'read_file') {
        const file = readText(workspacePath(root, input.args.path));
        this.#readVersions.set(input.args.path, file.version);
        result = { ok: true, data: { ...previewText(file.text, input.args.startLine ?? 1), version: file.version } };
        outputPreview = `Read ${path}.`;
      } else {
        if (!canEdit) throw new HttpError(403, 'workspace_read_only', 'This Run is read-only.');
        if (this.#readVersions.get(input.args.path) !== input.args.version) {
          throw new HttpError(409, 'workspace_version_required', 'Read this file in the current Run before editing.');
        }
        const data = editFile(root, input.args, this.scope.authorize);
        result = { ok: true, data };
        outputPreview = data.changed ? `Edited ${path}.` : `No change to ${path}.`;
      }
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof HttpError ? error.code : 'workspace_io_error',
        message: error instanceof HttpError ? error.message : 'The workspace operation could not be completed.',
      };
      outputPreview = result.message;
    }
    this.#calls.set(input.callId, { digest: requestDigest, result, receipt: {
      toolName: input.tool, argsPreview: path, ok: result.ok, outputPreview,
    } });
    return result;
  }
}
