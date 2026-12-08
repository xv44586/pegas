import React, { useEffect, useState } from 'react';
import { deliveryFileRef } from '@pegas/contracts';
import { X } from 'lucide-react';
import { pegasApi } from '../../api/client.js';
import { MarkdownView } from '../MarkdownView.js';
import { DeliveryDialogImage, DeliveryInlineImage } from './DeliveryImage.js';
import { StudioDialog } from './StudioDialog.js';

export function InboxDeliveryContent({ text, eventId }: { text: string; eventId?: string }) {
  const [selected, setSelected] = useState<{ path: string; alt?: string } | null>(null);
  const [preview, setPreview] = useState<{ text: string } | { error: string } | null>(null);
  const selectedRef = selected ? deliveryFileRef(selected.path, 'literal') : null;

  useEffect(() => {
    if (!selected || !eventId || selectedRef?.kind !== 'text') return;
    const request = new AbortController();
    pegasApi.readDeliveryFile(eventId, selected.path, request.signal).then((content) => {
      if (!request.signal.aborted) setPreview({ text: content });
    }).catch(() => {
      if (!request.signal.aborted) setPreview({ error: '无法打开此交付文件。文件可能已移动或超出预览范围。' });
    });
    return () => request.abort();
  }, [eventId, selected, selectedRef?.kind]);

  const openFile = eventId ? (next: string, alt?: string) => {
    setPreview(null);
    setSelected({ path: next, alt });
  } : undefined;
  const renderImage = eventId && openFile
    ? (imgPath: string, alt: string, interactive: boolean) => (
        <DeliveryInlineImage eventId={eventId} path={imgPath} alt={alt} interactive={interactive} onZoom={openFile} />
      )
    : undefined;

  const filename = selected?.path.split('/').at(-1) ?? '';
  const close = () => { setSelected(null); setPreview(null); };

  return (
    <>
      <MarkdownView text={text} onOpenFile={openFile} renderImage={renderImage} />
      <div onClick={(e) => e.stopPropagation()}>
        <StudioDialog sidePanel open={Boolean(selected)} onClose={close} ariaLabel={`文件预览：${filename}`}>
          <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3">
            <h2 className="min-w-0 break-words font-semibold">{filename}</h2>
            <form method="dialog">
              <button type="submit" aria-label="关闭文件预览" autoFocus className="btn-sec p-2">
                <X size={16} aria-hidden="true" />
              </button>
            </form>
          </div>
          <div className="min-h-0 overflow-auto px-5 py-4">
            {selected && selectedRef?.kind === 'image' && eventId ? (
              <DeliveryDialogImage eventId={eventId} path={selected.path} alt={selected.alt || filename} />
            ) : !preview ? (
              <p role="status">正在打开文件…</p>
            ) : 'error' in preview ? (
              <p role="alert">{preview.error}</p>
            ) : /\.(?:md|markdown)$/i.test(filename) ? (
              <MarkdownView text={preview.text} />
            ) : (
              <pre className="whitespace-pre-wrap break-words text-sm">{preview.text}</pre>
            )}
          </div>
        </StudioDialog>
      </div>
    </>
  );
}
