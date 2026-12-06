import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, opendirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { BridgeHandbackInputSchema, ReminderProposalSchema, WorkerFollowUpProposalSchema,
  type BridgeHandbackInput, type ReminderProposal, type WorkerFollowUpProposal } from '@pegas/contracts';
import { z } from 'zod';
import { workerMemoryToolSchema, type WorkerMemoryTools } from './worker-memory-tools.js';
import { HttpError } from '../domain/errors.js';
import { readFilePrefix } from '../domain/read-file-prefix.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { protectedWorkspacePath } from '../domain/protected-workspace-path.js';
import { isInstructionFile } from '../domain/project-instructions.js';
import { draftSkill, skillDraftLimit, skillName, skillVersion, type SkillSnapshot, type SkillWrite } from '../domain/skill-store.js';
import { checkCreateWorkspaceFile, checkDeleteWorkspaceFile, createWorkspaceFile, deleteWorkspaceFile, searchWorkspaceText } from './workspace-fs-extras.js';
import { commandToolInputSchema, dispatchCommandTool, type CommandToolHandler } from './command-runner.js';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_READ_BYTES = 24 * 1024;
const MAX_EDIT_CHARS = 64 * 1024;
const MAX_READ_LINES = 200;
const MAX_LIST_ENTRIES = 100;
const MAX_SCAN_ENTRIES = 1_000;
const protector = new PrivacyMasker();
const pathSchema = z.string().min(1).max(1024);
const rootAlias = z.string().min(1).max(100).optional();
const callId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const editArgs = z.object({
  path: pathSchema, root: rootAlias, version: z.string().regex(/^[0-9a-f]{64}$/),
  oldText: z.string().min(1).max(MAX_EDIT_CHARS), newText: z.string().max(MAX_EDIT_CHARS),
}).strict();
const toolSchema = z.discriminatedUnion('tool', [
  workerMemoryToolSchema,
  z.object({ callId, tool: z.literal('list_dir'), args: z.object({ path: pathSchema, root: rootAlias }).strict() }).strict(),
  z.object({ callId, tool: z.literal('read_file'), args: z.object({
    path: pathSchema, root: rootAlias, startLine: z.number().int().min(1).max(MAX_FILE_BYTES).optional(),
  }).strict() }).strict(),
  z.object({ callId, tool: z.literal('edit_file'), args: editArgs }).strict(),
  z.object({ callId, tool: z.literal('create_file'), args: z.object({ path: pathSchema, root: rootAlias, content: z.string().max(MAX_FILE_BYTES) }).strict() }).strict(),
  z.object({ callId, tool: z.literal('delete_file'), args: z.object({ path: pathSchema, root: rootAlias }).strict() }).strict(),
  z.object({ callId, tool: z.literal('search_text'), args: z.object({ query: z.string().min(1).max(200), path: pathSchema.optional(), root: rootAlias }).strict() }).strict(),
  z.object({ callId, tool: z.literal('pegas_schedule_followup'), args: z.union([WorkerFollowUpProposalSchema, ReminderProposalSchema]) }).strict(),
  z.object({ callId, tool: z.literal('pegas_ask_clarification'), args: BridgeHandbackInputSchema }).strict(),
  z.object({ callId, tool: z.literal('read'), args: z.object({ path: pathSchema }).strict() }).strict(),
  z.object({ callId, tool: z.literal('propose_skill'), args: z.object({
    name: skillName, content: z.string().min(1).max(skillDraftLimit), expectedVersion: skillVersion.optional(),
  }).strict() }).strict(),
]);
type ToolInput = z.infer<typeof toolSchema>;
export type WorkspaceToolName = ToolInput['tool'] | 'run_command';
type SkillToolInput = Extract<ToolInput, { tool: 'read' | 'propose_skill' }>;

export interface WorkspaceToolReceipt {
  toolName: WorkspaceToolName;
  argsPreview: string;
  ok: boolean;
  outputPreview: string;
}

export interface WorkspaceToolScope {
  authorize: () => { root: string; canEdit: boolean };
  authorizeExternal?: (alias: string) => string;
  requiresWriteApproval?: boolean;
  snapshotBeforeWrite?: (targetPath: string) => string;
  runCommand?: CommandToolHandler;
  parkEdit?: (operation: WorkspaceWriteOp) => void;
  requiresReview?: () => boolean;
  abortPark?: () => void;
  memory?: WorkerMemoryTools;
  reminders?: { canDraft: () => boolean; park: (proposal: ReminderProposal | WorkerFollowUpProposal) => void };
  handback?: (input: BridgeHandbackInput) => { eventId: string };
  reserve: () => void;
  skills?: { home: string; snapshot: SkillSnapshot[]; canDraft: () => boolean; park: (operation: SkillWrite) => void };
}

type EditArgs = z.infer<typeof editArgs>;
type CreateArgs = Extract<ToolInput, { tool: 'create_file' }>['args'];
type DeleteArgs = Extract<ToolInput, { tool: 'delete_file' }>['args'];

export interface WorkspaceEdit { tool?: 'edit_file'; args: EditArgs; target: string; fileIdentity: string; directoryIdentity: string; }
export interface WorkspaceCreate { tool: 'create_file'; args: CreateArgs; target: string; directoryIdentity: string; }
export interface WorkspaceDelete { tool: 'delete_file'; args: DeleteArgs; target: string; fileIdentity: string; directoryIdentity: string; previewText: string; }
export type WorkspaceWriteOp = WorkspaceEdit | WorkspaceCreate | WorkspaceDelete;

type ToolResult = { ok: true; data: object } | { ok: false; error: string; message: string; parked?: true };

function digest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}


function deniedPath(): HttpError {
  return new HttpError(403, 'workspace_path_denied', 'Choose an ordinary path inside this workspace.');
}

function workspacePath(root: string, relative: string, directory = false, external = false): string {
  const segments = relative === '.' && directory ? [] : relative.split('/');
  if (protectedWorkspacePath(external ? [...root.split(sep), ...segments] : segments) || segments.some((segment) => !segment || segment === '.' || segment === '..'
    || /[\x00-\x1f\x7f:\\]/.test(segment) || /[. ]$/.test(segment))) throw deniedPath();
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
    const contents = readFilePrefix(fd, Number(opened.size) + 1);
    const after = fstatSync(fd, { bigint: true });
    if (after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || BigInt(contents.length) !== opened.size) {
      throw new HttpError(409, 'workspace_version_changed', 'The file changed during the read. Try again.');
    }
    if (contents.includes(0) || !isUtf8(contents)) throw new HttpError(415, 'workspace_file_type', 'The workspace tool accepts UTF-8 text only.');
    return { text: contents.toString('utf8'), version: digest(contents), stat: opened };
  } finally {
    closeSync(fd);
  }
}

function listDirectory(root: string, relative: string, external: boolean): object {
  const path = workspacePath(root, relative, true, external);
  const identity = lstatSync(path, { bigint: true });
  const dir = opendirSync(path);
  const entries: Array<{ name: string; type: 'directory' | 'file' }> = [];
  let truncated = false;
  try {
    for (let i = 0; i <= MAX_SCAN_ENTRIES; i += 1) {
      const entry = dir.readSync();
      if (!entry) break;
      if (i === MAX_SCAN_ENTRIES || entries.length === MAX_LIST_ENTRIES) { truncated = true; break; }
      const parent = external ? path.split(sep) : relative.split('/');
      if (protectedWorkspacePath([...parent, entry.name]) || (!entry.isDirectory() && !entry.isFile())) continue;
      entries.push({ name: protector.mask(entry.name), type: entry.isDirectory() ? 'directory' : 'file' });
    }
  } finally {
    dir.closeSync();
  }
  const after = lstatSync(workspacePath(root, relative, true, external), { bigint: true });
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

function workspaceTarget(scope: WorkspaceToolScope, alias?: string) {
  const permission = scope.authorize();
  if (alias === undefined) return permission;
  const root = scope.authorizeExternal?.(alias);
  if (!root) throw deniedPath();
  return { root, canEdit: permission.canEdit };
}

function checkEdit(root: string, args: EditArgs) {
  const path = workspacePath(root, args.path, false, args.root !== undefined);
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
  const parent = dirname(path);
  const parentIdentity = lstatSync(parent, { bigint: true });
  return { path, file, updated, parent, parentIdentity, operation: {
    args, target: path, fileIdentity: `${file.stat.dev}:${file.stat.ino}`, directoryIdentity: `${parentIdentity.dev}:${parentIdentity.ino}`,
  } satisfies WorkspaceEdit };
}

function writeApprovedExternalFile(root: string, plan: ReturnType<typeof checkEdit>, authorize: WorkspaceToolScope['authorize']) {
  const { path, parent, parentIdentity, file, updated } = plan;
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const permission = authorize();
    const current = fstatSync(fd, { bigint: true });
    const remainsBound = () => {
      const destination = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      const directory = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
      return destination?.isFile() && destination.dev === current.dev && destination.ino === current.ino
        && directory?.isDirectory() && directory.dev === parentIdentity.dev && directory.ino === parentIdentity.ino;
    };
    if (!permission.canEdit || permission.root !== root || !current.isFile() || current.nlink !== 1n
      || current.dev !== file.stat.dev || current.ino !== file.stat.ino || realpathSync(path) !== path
      || current.size !== file.stat.size || current.mtimeNs !== file.stat.mtimeNs || current.ctimeNs !== file.stat.ctimeNs || !remainsBound()) {
      throw new HttpError(409, 'workspace_version_changed', 'The approved file changed before editing.');
    }
    // Use the validated inode even if another process moves a pathname after these checks.
    const bytes = Buffer.from(updated);
    for (let position = 0; position < bytes.length;) {
      const count = writeSync(fd, bytes, position, bytes.length - position, position);
      if (count === 0) throw new Error('File write did not advance.');
      position += count;
    }
    ftruncateSync(fd, bytes.length);
    fsyncSync(fd);
    const written = fstatSync(fd, { bigint: true });
    const observed = readFilePrefix(fd, bytes.length + 1);
    const confirmed = fstatSync(fd, { bigint: true });
    if (!observed.equals(bytes) || written.mtimeNs !== confirmed.mtimeNs || written.ctimeNs !== confirmed.ctimeNs
      || confirmed.nlink !== 1n || realpathSync(path) !== path || !remainsBound()) {
      throw new Error('The approved file changed while confirming the write.');
    }
    return { version: digest(observed), changed: true };
  } finally {
    closeSync(fd);
  }
}

function editFile(root: string, args: EditArgs, authorize: WorkspaceToolScope['authorize'], expected?: WorkspaceEdit) {
  const plan = checkEdit(root, args);
  const { path, file, updated, parent, parentIdentity, operation } = plan;
  if (expected && (expected.target !== path || expected.fileIdentity !== operation.fileIdentity
    || expected.directoryIdentity !== operation.directoryIdentity)) throw deniedPath();
  if (updated === file.text) return { version: file.version, changed: false };
  if (expected && args.root !== undefined) return writeApprovedExternalFile(root, plan, authorize);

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
    const current = readText(workspacePath(root, args.path, false, args.root !== undefined));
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

export function applyApprovedWorkspaceEdit(scope: WorkspaceToolScope, operation: WorkspaceWriteOp) {
  const authorize = () => workspaceTarget(scope, operation.args.root);
  const { root, canEdit } = authorize();
  if (!canEdit) throw new HttpError(403, 'workspace_read_only', 'This Run is read-only.');
  scope.reserve();
  if (operation.tool === 'create_file') {
    const plan = checkCreateWorkspaceFile(root, operation.args.path, operation.args.content, operation.args.root !== undefined);
    if (plan.target !== operation.target || plan.directoryIdentity !== operation.directoryIdentity) throw deniedPath();
    const created = createWorkspaceFile(root, operation.args.path, operation.args.content, operation.args.root !== undefined);
    return { version: created.version, changed: true };
  }
  if (operation.tool === 'delete_file') {
    const plan = checkDeleteWorkspaceFile(root, operation.args.path, operation.args.root !== undefined);
    if (plan.target !== operation.target || plan.fileIdentity !== operation.fileIdentity || plan.directoryIdentity !== operation.directoryIdentity) throw deniedPath();
    const snapshotPath = scope.snapshotBeforeWrite?.(plan.target);
    deleteWorkspaceFile(root, operation.args.path, operation.args.root !== undefined);
    return { version: 'deleted', changed: true, ...(snapshotPath ? { snapshotPath } : {}) };
  }
  const snapshotPath = scope.snapshotBeforeWrite?.(operation.target);
  const result = editFile(root, operation.args, authorize, operation);
  return { ...result, ...(snapshotPath && result.changed ? { snapshotPath } : {}) };
}

export class WorkspaceToolSession {
  readonly #calls = new Map<string, { digest: string; result: ToolResult; receipt: WorkspaceToolReceipt }>();
  readonly #readVersions = new Map<string, string>();
  readonly #readSkills = new Set<string>();
  #parkFailed = false;

  constructor(private readonly scope: WorkspaceToolScope) {}

  receipt(id: string): WorkspaceToolReceipt | undefined {
    return this.#calls.get(id)?.receipt;
  }

  #park(park: () => void, message: string): ToolResult {
    try { park(); }
    catch (error) {
      if (!(error instanceof HttpError)) {
        this.#parkFailed = true;
        this.scope.abortPark?.();
      }
      throw error;
    }
    return { ok: false, error: 'workspace_edit_parked', message, parked: true };
  }

  #useSkill(input: SkillToolInput): ToolResult {
    const scope = this.scope.skills;
    if (!scope) throw new HttpError(403, 'skill_unavailable', 'This Run has no Skill access.');
    if (input.tool === 'read') {
      const skill = scope.snapshot.find(entry => entry.location === input.args.path);
      if (!skill) throw new HttpError(403, 'skill_not_granted', 'Use the exact location of a Skill listed for this Run.');
      this.#readSkills.add(skill.name);
      return { ok: true, data: { name: skill.name, content: skill.text, version: skill.version } };
    }
    if (!scope.canDraft()) throw new HttpError(403, 'workspace_read_only', 'This Run is read-only.');
    const { name, content, expectedVersion } = input.args;
    const previous = scope.snapshot.find(entry => entry.name === name);
    if ((previous && (!this.#readSkills.has(name) || previous.version !== expectedVersion)) || (!previous && expectedVersion)) {
      throw new HttpError(409, 'skill_version_required', 'Read the current Skill before proposing a replacement.');
    }
    const draft = draftSkill(scope.home, name, content, previous ?? null);
    return this.#park(() => scope.park(draft), 'Skill 草稿正在等待批准。');
  }

  run(body: unknown): ToolResult {
    if (this.#parkFailed) throw new HttpError(409, 'workspace_run_stopping', 'This Run is stopping after an approval error.');
    const parsed = toolSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'workspace_tool_input', 'The workspace tool request is invalid.');
    const input = parsed.data;
    const skillCall = input.tool === 'read' || input.tool === 'propose_skill';
    const reminderCall = input.tool === 'pegas_schedule_followup';
    const handbackCall = input.tool === 'pegas_ask_clarification';
    const memoryCall = input.tool === 'pegas_memory';
    const memoryProposal = memoryCall && input.args.operation === 'propose_memory';
    const memoryRead = memoryCall && !memoryProposal;
    const authorize = () => workspaceTarget(this.scope, 'root' in input.args ? input.args.root : undefined);
    const scope = skillCall || reminderCall || handbackCall || memoryCall ? undefined : authorize();
    const requestDigest = digest(JSON.stringify(input));
    const previous = this.#calls.get(input.callId);
    if (previous && previous.digest !== requestDigest) {
      throw new HttpError(409, 'workspace_call_changed', 'Tool call ID already used with different input.');
    }
    if (previous && !memoryRead) {
      const stillWritable = memoryProposal ? this.scope.memory?.canPropose()
        : reminderCall ? this.scope.reminders?.canDraft() : input.tool === 'propose_skill' ? this.scope.skills?.canDraft()
        : (input.tool !== 'edit_file' && input.tool !== 'create_file' && input.tool !== 'delete_file') || scope?.canEdit;
      if (stillWritable) return previous.result;
      return { ok: false, error: 'workspace_read_only', message: 'This Run is read-only.' };
    }
    if (!previous) this.scope.reserve();

    let result: ToolResult;
    const args = input.args;
    const path = memoryCall ? input.args.operation : input.tool === 'read' ? '' : protector.mask('path' in args && typeof args.path === 'string' ? args.path : 'name' in args ? args.name : '')
      .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 180);
    let outputPreview: string;
    try {
      if (handbackCall) {
        if (!this.scope.handback) throw new HttpError(403, 'handback_unavailable', '当前轮无法退回插话。');
        result = { ok: true, data: this.scope.handback(input.args) };
        outputPreview = '跟进已退回主对话。';
      } else if (memoryCall) {
        if (!this.scope.memory) throw new HttpError(403, 'memory_tools_unavailable', 'This Run has no memory access.');
        result = { ok: true, data: this.scope.memory.run(input) };
        outputPreview = input.args.operation === 'propose_memory' ? '已提交待确认的记忆。'
          : input.args.operation === 'search_tasks' ? '已检索同项目交付摘要。' : '已检索已生效的记忆。';
      } else if (reminderCall) {
        const reminders = this.scope.reminders;
        if (!reminders?.canDraft()) throw new HttpError(403, 'reminder_write_unavailable', '当前权限不允许申请提醒。');
        outputPreview = 'prompt' in input.args ? '后台跟进申请正在等待批准。' : '提醒申请正在等待批准。';
        result = this.#park(() => reminders.park(input.args), outputPreview);
      } else if (skillCall) {
        result = this.#useSkill(input);
        outputPreview = result.ok ? 'Read the selected Skill.' : result.message;
      } else if (input.tool === 'list_dir') {
        result = { ok: true, data: listDirectory(scope!.root, input.args.path, input.args.root !== undefined) };
        outputPreview = `Listed ${path}.`;
      } else if (input.tool === 'search_text') {
        const found = searchWorkspaceText(scope!.root, input.args.query, input.args.path, input.args.root !== undefined);
        result = { ok: true, data: found };
        outputPreview = `Found ${found.matches.length} match(es) for ${protector.mask(input.args.query).slice(0, 60)}.`;
      } else if (input.tool === 'create_file') {
        if (!scope?.canEdit) throw new HttpError(403, 'workspace_read_only', 'This Run is read-only.');
        if (isInstructionFile(input.args.path)) throw new HttpError(403, 'workspace_review_required', 'Creating L1-protected project instruction files requires explicit approval.');
        if (this.scope.requiresReview?.() || input.args.root !== undefined || input.args.path.split('/').at(-1)?.toLowerCase() === 'skill.md') {
          throw new HttpError(403, 'workspace_review_required', 'Creating files outside the primary workspace or while tainted requires explicit approval.');
        }
        if (this.scope.requiresWriteApproval) {
          if (!this.scope.parkEdit) throw new HttpError(403, 'workspace_review_required', 'Creating files in a non-Git directory requires explicit approval.');
          const plan = checkCreateWorkspaceFile(scope.root, input.args.path, input.args.content, false);
          outputPreview = 'This file creation is waiting for approval.';
          result = this.#park(() => this.scope.parkEdit!({ tool: 'create_file', args: input.args, target: plan.target, directoryIdentity: plan.directoryIdentity }), outputPreview);
        } else {
          result = { ok: true, data: createWorkspaceFile(scope.root, input.args.path, input.args.content, false) };
          outputPreview = `Created ${path}.`;
        }
      } else if (input.tool === 'delete_file') {
        if (!scope?.canEdit) throw new HttpError(403, 'workspace_read_only', 'This Run is read-only.');
        if (isInstructionFile(input.args.path)) throw new HttpError(403, 'workspace_review_required', 'Deleting L1-protected project instruction files requires explicit approval.');
        if (this.scope.requiresReview?.() || input.args.root !== undefined || input.args.path.split('/').at(-1)?.toLowerCase() === 'skill.md') {
          throw new HttpError(403, 'workspace_review_required', 'Deleting files outside the primary workspace or while tainted requires explicit approval.');
        }
        if (this.scope.requiresWriteApproval) {
          if (!this.scope.parkEdit) throw new HttpError(403, 'workspace_review_required', 'Deleting files in a non-Git directory requires explicit approval.');
          const plan = checkDeleteWorkspaceFile(scope.root, input.args.path, false);
          outputPreview = 'This file deletion is waiting for approval.';
          result = this.#park(() => this.scope.parkEdit!({ tool: 'delete_file', args: input.args, target: plan.target, fileIdentity: plan.fileIdentity, directoryIdentity: plan.directoryIdentity, previewText: plan.previewText }), outputPreview);
        } else {
          result = { ok: true, data: deleteWorkspaceFile(scope.root, input.args.path, false) };
          outputPreview = `Deleted ${path}.`;
        }
      } else if (input.tool === 'read_file') {
        const versionKey = JSON.stringify([input.args.root ?? null, input.args.path]);
        const file = readText(workspacePath(scope!.root, input.args.path, false, input.args.root !== undefined));
        this.#readVersions.set(versionKey, file.version);
        result = { ok: true, data: { ...previewText(file.text, input.args.startLine ?? 1), version: file.version } };
        outputPreview = `Read ${path}.`;
      } else {
        if (!scope?.canEdit) throw new HttpError(403, 'workspace_read_only', 'This Run is read-only.');
        const versionKey = JSON.stringify([input.args.root ?? null, input.args.path]);
        if (this.#readVersions.get(versionKey) !== input.args.version) {
          throw new HttpError(409, 'workspace_version_required', 'Read this file in the current Run before editing.');
        }
        if (this.scope.requiresWriteApproval || this.scope.requiresReview?.() || input.args.root !== undefined || input.args.path.split('/').at(-1)?.toLowerCase() === 'skill.md' || isInstructionFile(input.args.path)) {
          const parkEdit = this.scope.parkEdit;
          if (!parkEdit) throw deniedPath();
          const { operation } = checkEdit(scope.root, input.args);
          outputPreview = 'This edit is waiting for approval.';
          result = this.#park(() => parkEdit(operation), outputPreview);
        } else {
          const data = editFile(scope.root, input.args, authorize);
          result = { ok: true, data };
          outputPreview = data.changed ? `Edited ${path}.` : `No change to ${path}.`;
        }
      }
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof HttpError ? error.code : 'workspace_io_error',
        message: this.#parkFailed ? 'Approval could not be saved. This Run is stopping.'
          : error instanceof HttpError ? error.message : 'The workspace operation could not be completed.',
        ...(this.#parkFailed ? { parked: true } : {}),
      };
      outputPreview = result.message;
    }
    this.#calls.set(input.callId, { digest: requestDigest, result, receipt: {
      toolName: input.tool, argsPreview: path, ok: result.ok, outputPreview,
    } });
    return result;
  }

  async runCommand(body: unknown): Promise<ToolResult> {
    if (this.#parkFailed) throw new HttpError(409, 'workspace_run_stopping', 'This Run is stopping after an approval error.');
    const parsed = commandToolInputSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'workspace_tool_input', 'The command tool request is invalid.');
    const input = parsed.data;
    const requestDigest = digest(JSON.stringify(input));
    const previous = this.#calls.get(input.callId);
    if (previous && previous.digest !== requestDigest) throw new HttpError(409, 'workspace_call_changed', 'Tool call ID already used with different input.');
    if (previous) return previous.result;
    this.scope.reserve();
    const argsPreview = protector.mask(input.args.command).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 180);
    const { result, outputPreview } = await dispatchCommandTool(this.scope.runCommand, input.args);
    this.#calls.set(input.callId, { digest: requestDigest, result, receipt: { toolName: 'run_command', argsPreview, ok: result.ok, outputPreview } });
    return result;
  }
}
