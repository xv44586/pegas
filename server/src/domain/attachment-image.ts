import { HttpError } from './errors.js';

export const MAX_ATTACHMENT_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 4096;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
const jpegFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export type AttachmentImage = { data: string; mimeType: 'image/png' | 'image/jpeg' };

export function attachmentImageType(bytes: Buffer): AttachmentImage['mimeType'] {
  if (bytes.length > MAX_ATTACHMENT_IMAGE_BYTES) {
    throw new HttpError(413, 'attachment_image_too_large', '图片读取限 3 MiB，请缩小图片后重新上传。');
  }
  const fits = (width: number, height: number) => width > 0 && width <= MAX_IMAGE_DIMENSION && height > 0 && height <= MAX_IMAGE_DIMENSION;
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(pngSignature)
    && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR'
    && bytes.subarray(-pngEnd.length).equals(pngEnd)) {
    if (fits(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) return 'image/png';
  }
  if (bytes.length >= 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) {
    for (let offset = 2; offset + 3 < bytes.length;) {
      if (bytes[offset++] !== 0xff) break;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker == null || marker === 0xda || offset + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length - 2) break;
      if (jpegFrameMarkers.has(marker)) {
        if (length >= 8 && fits(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))) return 'image/jpeg';
        break;
      }
      offset += length;
    }
  }
  throw new HttpError(415, 'attachment_image_unsupported', '请上传边长不超过 4096 像素的有效 PNG 或 JPEG 图片。');
}
