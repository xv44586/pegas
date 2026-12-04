import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { HttpError } from './errors.js';
import { readFilePrefix } from './read-file-prefix.js';
import { protectedName } from './protected-workspace-path.js';
import { attachmentImageType, MAX_ATTACHMENT_IMAGE_BYTES, type AttachmentImage } from './attachment-image.js';

export interface UploadedAttachment {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  path: string;
}

interface AttachmentSeal {
  root: string;
  folder: string;
  file: string;
  sha256: string;
}

type UploadReceipt = UploadedAttachment & { seal?: AttachmentSeal };

const textExtensions = new Set([
  '', '.txt', '.md', '.json', '.csv', '.yaml', '.yml', '.xml', '.html', '.css',
  '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.java', '.sql', '.sh', '.log',
]);
const supportedUploads = new Set([
  ...textExtensions, '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt',
]);

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024;
export const attachmentIdPattern = /^att-[a-f0-9]{8}$/;
const uploadKey = (id: string) => `upload.${id}`;
const hash = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');

function unavailable(): HttpError {
  return new HttpError(409, 'attachment_unavailable', '附件已失效或无法验证，请重新上传。');
}

const inode = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;

function directoryIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync(path) !== path) throw unavailable();
  return inode(stat);
}

function fileIdentity(stat: BigIntStats): string {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_UPLOAD_BYTES)) throw unavailable();
  return `${inode(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function inspectUpload(root: string, id: string, receipt?: UploadReceipt | null) {
  if (!attachmentIdPattern.test(id)) throw unavailable();
  const rootIdentity = directoryIdentity(root);
  const folder = join(root, id);
  const folderIdentity = directoryIdentity(folder);
  const names = receipt?.seal ? [basename(receipt.path)] : readdirSync(folder);
  if (names.length !== 1) throw unavailable();
  const name = names[0]!;
  const path = join(folder, name);
  const stat = lstatSync(path, { bigint: true });
  const file = fileIdentity(stat);
  if (realpathSync(path) !== path || (receipt && (receipt.sizeBytes !== Number(stat.size) || realpathSync(receipt.path) !== path))) {
    throw unavailable();
  }
  if (receipt?.seal && (receipt.seal.root !== rootIdentity || receipt.seal.folder !== folderIdentity || receipt.seal.file !== file)) {
    throw unavailable();
  }
  return { path, name, stat, identity: { root: rootIdentity, folder: folderIdentity, file } };
}

function cleanupUpload(folder: string, ownedFolder: string, path: string, ownedFile: string | undefined): void {
  try {
    if (directoryIdentity(folder) !== ownedFolder) return;
    if (ownedFile) {
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (current?.isFile() && inode(current) === ownedFile && realpathSync(path) === path) unlinkSync(path);
    }
    rmdirSync(folder);
  } catch {
    // Cleanup leaves replacements alone and cannot change the original upload error.
  }
}

export function saveUploadedAttachment(
  inboxFilesDir: string,
  payload: { filename?: string; mimeType?: string; base64?: string },
  ops?: OpsRepository,
): UploadedAttachment {
  const rawName = basename((payload.filename ?? '').trim() || 'attachment.bin');
  const ext = extname(rawName).toLowerCase();
  if (ext && !supportedUploads.has(ext)) {
    throw new Error(`Unsupported file type "${ext}". Allowed: images, PDF, Office (docx/xlsx/pptx), and text/code files.`);
  }
  const b64 = (payload.base64 ?? '').trim().replace(/^data:[^;]+;base64,/, '');
  if (!b64) throw new Error('File content (base64) is required.');
  const buffer = Buffer.from(b64, 'base64');
  if (buffer.byteLength === 0) throw new Error('Uploaded file is empty.');
  if (buffer.byteLength > MAX_UPLOAD_BYTES) throw new Error(`File too large (${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB). Max allowed is 20 MB.`);
  const name = rawName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 120);
  const safeName = name && name !== '.' && name !== '..' ? name : 'attachment';
  const id = `att-${randomUUID().slice(0, 8)}`;
  const conflict = '上传标识冲突，请重新上传。';
  if (ops?.getKv(uploadKey(id)) != null) throw new Error(conflict);
  const root = realpathSync(inboxFilesDir);
  const folder = join(root, id);
  const path = join(folder, safeName);
  const attachment = { id, originalName: rawName, mimeType: (payload.mimeType ?? 'application/octet-stream').trim() || 'application/octet-stream',
    sizeBytes: buffer.byteLength, path };
  mkdirSync(folder, { mode: 0o700 });
  const ownedFolder = directoryIdentity(folder);
  let ownedFile: string | undefined;
  try {
    const fd = openSync(path, 'wx', 0o600);
    let sealedVersion: string;
    try {
      ownedFile = inode(fstatSync(fd, { bigint: true }));
      writeFileSync(fd, buffer);
      fsyncSync(fd);
      sealedVersion = fileIdentity(fstatSync(fd, { bigint: true }));
    } finally {
      closeSync(fd);
    }
    if (ops) {
      const { identity } = inspectUpload(root, id, attachment);
      if (identity.folder !== ownedFolder || identity.file !== sealedVersion) throw unavailable();
      if (!ops.insertKvIfAbsent(uploadKey(id), { ...attachment, seal: { ...identity, sha256: hash(buffer) } } satisfies UploadReceipt)) {
        throw new Error(conflict);
      }
    }
  } catch (error) {
    cleanupUpload(folder, ownedFolder, path, ownedFile);
    throw error;
  }
  return attachment;
}

export function resolveUploadedAttachments(
  inboxFilesDir: string, refs: Array<Pick<UploadedAttachment, 'id'>>, ops?: OpsRepository,
): UploadedAttachment[] {
  if (refs.length === 0) return [];
  return refs.map((ref) => {
    try {
      if (!ref || typeof ref.id !== 'string' || !attachmentIdPattern.test(ref.id)) throw unavailable();
      const receipt = ops?.getKv<UploadReceipt>(uploadKey(ref.id));
      const { path, name, stat } = inspectUpload(realpathSync(inboxFilesDir), ref.id, receipt);
      return { id: ref.id, originalName: receipt?.originalName ?? name, sizeBytes: Number(stat.size),
        mimeType: receipt?.mimeType ?? 'application/octet-stream', path };
    } catch {
      throw unavailable();
    }
  });
}

export function attachmentFormat(name: string): 'text' | 'image' | 'document' {
  const extension = extname(name).toLowerCase();
  if (textExtensions.has(extension)) return 'text';
  return ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extension) ? 'image' : 'document';
}

function readSealedUpload(
  inboxFilesDir: string, attachment: UploadedAttachment, ops: OpsRepository, format: 'text' | 'image',
): Buffer {
  const receipt = ops.getKv<UploadReceipt>(uploadKey(attachment.id));
  if (!receipt?.seal || receipt.id !== attachment.id || receipt.path !== attachment.path) throw unavailable();
  if (protectedName(receipt.originalName) || protectedName(basename(receipt.path))) {
    throw new HttpError(403, 'attachment_protected', '此附件属于受保护的凭据文件。');
  }
  if (attachmentFormat(receipt.originalName) !== format) {
    const message = format === 'image' ? '请提供 PNG 或 JPEG 图片。'
      : '当前 Worker 只能读取 UTF-8 文本。图片、PDF 或 Office 正文需要对应能力，或请提供导出的文本。';
    throw new HttpError(415, 'attachment_format_unsupported', message);
  }
  if (format === 'image' && receipt.sizeBytes > MAX_ATTACHMENT_IMAGE_BYTES) {
    throw new HttpError(413, 'attachment_image_too_large', '图片读取限 3 MiB，请缩小图片后重新上传。');
  }
  if (format === 'text' && receipt.sizeBytes > MAX_TEXT_BYTES) {
    throw new HttpError(413, 'attachment_text_too_large', '文本读取限 1 MiB，请拆分文件后重新上传。');
  }
  let buffer: Buffer;
  try {
    const root = realpathSync(inboxFilesDir);
    const { path } = inspectUpload(root, attachment.id, receipt);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (fileIdentity(fstatSync(fd, { bigint: true })) !== receipt.seal.file) throw unavailable();
      buffer = readFilePrefix(fd, receipt.sizeBytes + 1);
      if (fileIdentity(fstatSync(fd, { bigint: true })) !== receipt.seal.file
        || buffer.byteLength !== receipt.sizeBytes || hash(buffer) !== receipt.seal.sha256) throw unavailable();
      inspectUpload(root, attachment.id, receipt);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw unavailable();
  }
  return buffer;
}

export function readUploadedText(inboxFilesDir: string, attachment: UploadedAttachment, ops: OpsRepository): string {
  const buffer = readSealedUpload(inboxFilesDir, attachment, ops, 'text');
  if (buffer.includes(0) || !isUtf8(buffer)) {
    throw new HttpError(415, 'attachment_encoding_unsupported', '附件须为 UTF-8 文本，请转换编码后重新上传。');
  }
  return buffer.toString('utf8');
}

export function readUploadedImage(inboxFilesDir: string, attachment: UploadedAttachment, ops: OpsRepository): AttachmentImage {
  const bytes = readSealedUpload(inboxFilesDir, attachment, ops, 'image');
  return { mimeType: attachmentImageType(bytes), data: bytes.toString('base64') };
}
