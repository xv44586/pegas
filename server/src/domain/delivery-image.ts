import type { DeliveryFileRef, DeliveryImageMime } from '@pegas/contracts';

export const MAX_DELIVERY_TEXT_BYTES = 1024 * 1024;
export const MAX_DELIVERY_BITMAP_BYTES = 10 * 1024 * 1024;
export const MAX_DELIVERY_SVG_BYTES = 2 * 1024 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const SVG_PROLOG_RE = /^(?:\uFEFF)?(?:\s|<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->)*/i;
const DANGEROUS_SVG_TAG_RE =
  /<\s*(?:[a-z0-9_-]+:)?(?:script|iframe|object|embed|applet|frame|frameset|meta|base|link|audio|video|canvas|form|input|button|textarea|select)(?=[\s>/])/i;
const SVG_EVENT_ATTR_RE = /\s(?:[a-z0-9_-]+:)?on[a-z]+\s*=/i;
const SVG_SCRIPT_URI_RE = /(?:javascript|vbscript|livescript|mocha)\s*:|data\s*:\s*(?:text\/html|application\/xhtml|image\/svg)/i;
const SVG_EXTERNAL_URL_RE =
  /\b(?:xlink:)?href\s*=\s*(?:["']\s*)?(?:https?:|\/\/)|@import\b|url\s*\(\s*["']?\s*(?:https?:|\/\/|javascript:|data\s*:\s*text\/html)|expression\s*\(/i;
const SVG_ANIMATED_DANGEROUS_ATTR_RE = /\battributeName\s*=\s*(?:["']\s*)?(?:(?:xlink:)?href|on[a-z]+)/i;

export function maxDeliveryFileBytes(ref: DeliveryFileRef): number {
  if (ref.kind === 'text') return MAX_DELIVERY_TEXT_BYTES;
  return ref.imageMime === 'image/svg+xml' ? MAX_DELIVERY_SVG_BYTES : MAX_DELIVERY_BITMAP_BYTES;
}

function validateSvgBytes(bytes: Buffer): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (!text || text.includes('\u0000')) return false;
  if (/<!doctype\b|<!entity\b/i.test(text)) return false;

  const body = text.replace(SVG_PROLOG_RE, '');
  if (!/^<svg(?=[\s>/])/i.test(body)) return false;
  if (!/<\/svg\s*>|\/>\s*$/i.test(body)) return false;
  if (DANGEROUS_SVG_TAG_RE.test(body)) return false;
  if (SVG_EVENT_ATTR_RE.test(body)) return false;
  if (SVG_SCRIPT_URI_RE.test(body)) return false;
  if (SVG_EXTERNAL_URL_RE.test(body)) return false;
  if (SVG_ANIMATED_DANGEROUS_ATTR_RE.test(body)) return false;
  return true;
}

export function validateDeliveryImageBytes(bytes: Buffer, mime: DeliveryImageMime): boolean {
  if (mime === 'image/png') {
    return bytes.length >= PNG_MAGIC.length && bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= JPEG_MAGIC.length && bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC);
  }
  if (mime === 'image/gif') {
    const header = bytes.subarray(0, 6).toString('ascii');
    return bytes.length >= 6 && (header === 'GIF87a' || header === 'GIF89a');
  }
  if (mime === 'image/webp') {
    return bytes.length >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return validateSvgBytes(bytes);
}
