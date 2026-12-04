import { z } from 'zod';
import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import { attachmentIdPattern } from '../domain/uploaded-attachments.js';
import type { AttachmentImage } from '../domain/attachment-image.js';

export interface AttachmentCatalogItem {
  id: string;
  name: string;
  format: 'text' | 'image' | 'document';
}

export interface AttachmentToolScope {
  catalog: AttachmentCatalogItem[];
  read: (id: string, offset: number) => string | AttachmentImage;
  reserve: () => void;
}

export interface AttachmentToolReceipt {
  toolName: 'read_attachment';
  argsPreview: string;
  ok: boolean;
  outputPreview: string;
}

const MAX_PAGE_CHARS = 12_000;
const inputSchema = z.object({
  callId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/),
  tool: z.literal('read_attachment'),
  args: z.object({
    attachmentId: z.string().regex(attachmentIdPattern),
    offset: z.number().int().nonnegative().max(4 * 1024 * 1024).default(0),
  }).strict(),
}).strict();
const masker = new PrivacyMasker();
const splitsCharacter = (text: string, offset: number) => /[\uD800-\uDBFF]/u.test(text[offset - 1] ?? '') && /[\uDC00-\uDFFF]/u.test(text[offset] ?? '');

export class AttachmentToolSession {
  readonly #calls = new Map<string, { id: string; offset: number; receipt: AttachmentToolReceipt }>();

  constructor(private readonly scope: AttachmentToolScope) {}

  receipt(callId: string): AttachmentToolReceipt | undefined {
    return this.#calls.get(callId)?.receipt;
  }

  run(body: unknown) {
    const input = inputSchema.safeParse(body);
    if (!input.success) throw new HttpError(400, 'attachment_input_invalid', 'Use an attachment ID and the offset returned by the previous page.');
    const { callId, args: { attachmentId, offset } } = input.data;
    const previous = this.#calls.get(callId);
    if (previous && (previous.id !== attachmentId || previous.offset !== offset)) {
      throw new HttpError(409, 'attachment_call_changed', 'This tool call was already used for a different input.');
    }
    this.scope.reserve();
    try {
      const raw = this.scope.read(attachmentId, offset);
      if (typeof raw !== 'string') {
        this.#calls.set(callId, { id: attachmentId, offset, receipt: {
          toolName: 'read_attachment', argsPreview: attachmentId, ok: true, outputPreview: '已读取图片附件。',
        } });
        return { ok: true, data: { attachmentId, image: raw } };
      }
      const content = masker.mask(raw);
      if (offset > content.length || splitsCharacter(content, offset)) {
        throw new HttpError(400, 'attachment_offset_invalid', 'Use the next offset returned by the previous page.');
      }
      const limit = Math.min(offset + MAX_PAGE_CHARS, content.length);
      const end = splitsCharacter(content, limit) ? limit - 1 : limit;
      this.#calls.set(callId, { id: attachmentId, offset, receipt: {
        toolName: 'read_attachment', argsPreview: attachmentId, ok: true, outputPreview: '已读取一段附件正文。',
      } });
      return { ok: true, data: { attachmentId, text: content.slice(offset, end), nextOffset: end < content.length ? end : null } };
    } catch (error) {
      this.#calls.set(callId, { id: attachmentId, offset, receipt: {
        toolName: 'read_attachment', argsPreview: '', ok: false, outputPreview: '未能读取附件。',
      } });
      return { ok: false, error: error instanceof HttpError ? error.code : 'attachment_read_failed',
        message: error instanceof HttpError ? error.message : 'Pegas could not read this attachment.' };
    }
  }
}
