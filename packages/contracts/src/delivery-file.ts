// Used by both the delivery renderer and the API. This recognizes path syntax;
// authorization and filesystem checks belong to the server.
export function deliveryTextPath(value: string, encoding: 'url' | 'literal' = 'url'): string | null {
  if (!value || value !== value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const fileUrl = value.startsWith('file:///');
  const local = fileUrl ? value.slice('file://'.length) : value;
  if (local.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(local)) return null;
  let path = local;
  if (fileUrl || encoding === 'url') {
    try { path = decodeURIComponent(local); } catch { /* The path can contain a literal percent sign. */ }
  }
  if (path.startsWith('//') || /[\\<>?#:\u0000-\u001f\u007f]/.test(path)) return null;
  return /\.(?:md|markdown|txt|csv|tsv|json)$/i.test(path) ? path : null;
}
