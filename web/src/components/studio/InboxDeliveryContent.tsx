import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { pegasApi } from '../../api/client.js';
import { MarkdownView } from '../MarkdownView.js';
import { StudioDialog } from './StudioDialog.js';

export function InboxDeliveryContent({ text, eventId }: { text: string; eventId?: string }) {
  const [path, setPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ text: string } | { error: string } | null>(null);

  useEffect(() => {
    if (!path || !eventId) return;
    const request = new AbortController();
    pegasApi.readDeliveryFile(eventId, path, request.signal).then((text) => {
      if (!request.signal.aborted) setPreview({ text });
    }).catch(() => {
      if (!request.signal.aborted) setPreview({ error: '无法打开此交付文件。文件可能已移动或超出预览范围。' });
    });
    return () => request.abort();
  }, [eventId, path]);

  const openFile = eventId ? (next: string) => {
    setPreview(null);
    setPath(next);
  } : undefined;
  const filename = path?.split('/').at(-1) ?? '';
  const close = () => { setPath(null); setPreview(null); };

  return (
    <>
      <MarkdownView text={text} onOpenFile={openFile} />
      <StudioDialog open={Boolean(path)} onClose={close} ariaLabel={`文件预览：${filename}`}>
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3">
          <h2 className="min-w-0 break-words font-semibold">{filename}</h2>
          <form method="dialog">
            <button type="submit" aria-label="关闭文件预览" autoFocus className="btn-sec p-2">
              <X size={16} aria-hidden="true" />
            </button>
          </form>
        </div>
        <div className="min-h-0 overflow-auto px-5 py-4">
          {!preview ? <p role="status">正在打开文件…</p>
            : 'error' in preview ? <p role="alert">{preview.error}</p>
            : /\.(?:md|markdown)$/i.test(filename) ? <MarkdownView text={preview.text} />
            : <pre className="whitespace-pre-wrap break-words text-sm">{preview.text}</pre>}
        </div>
      </StudioDialog>
    </>
  );
}
