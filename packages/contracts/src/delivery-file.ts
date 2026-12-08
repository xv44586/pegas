export type DeliveryImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/svg+xml';
export type DeliveryFileKind = 'text' | 'image';
export type DeliveryFileRef =
  | { path: string; kind: 'text' }
  | { path: string; kind: 'image'; imageMime: DeliveryImageMime };

const IMAGE_MIME_BY_EXT: Record<string, DeliveryImageMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
};

function normalizeDeliveryLocalPath(value: string, encoding: 'url' | 'literal' = 'url'): string | null {
  if (!value || value !== value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const fileUrl = value.startsWith('file:///');
  const local = fileUrl ? value.slice('file://'.length) : value;
  if (local.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(local)) return null;
  let path = local;
  if (fileUrl || encoding === 'url') {
    try { path = decodeURIComponent(local); } catch { /* The path can contain a literal percent sign. */ }
  }
  if (path.startsWith('//') || /[\\<>?#:\u0000-\u001f\u007f]/.test(path)) return null;
  return path;
}

export function deliveryImageMime(path: string): DeliveryImageMime | null {
  const match = /\.([a-z\d]+)$/i.exec(path);
  return match?.[1] ? IMAGE_MIME_BY_EXT[match[1].toLowerCase()] ?? null : null;
}

export function deliveryFileRef(value: string, encoding: 'url' | 'literal' = 'url'): DeliveryFileRef | null {
  const path = normalizeDeliveryLocalPath(value, encoding);
  if (!path) return null;
  if (/\.(?:md|markdown|txt|csv|tsv|json)$/i.test(path)) return { path, kind: 'text' };
  const imageMime = deliveryImageMime(path);
  return imageMime ? { path, kind: 'image', imageMime } : null;
}

export function deliveryImagePath(value: string, encoding: 'url' | 'literal' = 'url'): string | null {
  const ref = deliveryFileRef(value, encoding);
  return ref?.kind === 'image' ? ref.path : null;
}

// Used by both the delivery renderer and the API. This recognizes path syntax;
// authorization and filesystem checks belong to the server.
export function deliveryTextPath(value: string, encoding: 'url' | 'literal' = 'url'): string | null {
  const ref = deliveryFileRef(value, encoding);
  return ref?.kind === 'text' ? ref.path : null;
}
