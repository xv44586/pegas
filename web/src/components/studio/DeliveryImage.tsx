import React, { useEffect, useState } from 'react';
import { deliveryImageMime, type DeliveryImageMime } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

interface ImageFetchState {
  key: string;
  src: string | null;
  error: boolean;
}

export function useDeliveryImageSrc(
  eventId?: string,
  path?: string,
  imageMime?: DeliveryImageMime,
): { src: string | null; loading: boolean; error: boolean } {
  const key = eventId && path ? `${eventId}\0${path}` : '';
  const [state, setState] = useState<ImageFetchState | null>(null);

  useEffect(() => {
    if (!eventId || !path || !key) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;

    pegasApi.readDeliveryFileBlob(eventId, path, controller.signal).then(async ({ blob, contentType }) => {
      const isSvg = imageMime === 'image/svg+xml' || contentType.toLowerCase().includes('image/svg+xml');
      if (isSvg) {
        // Never use a same-origin blob: URL for SVG so opening it in a new tab cannot run scripts in app origin.
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!controller.signal.aborted) {
          setState({ key, src: `data:image/svg+xml;base64,${bytesToBase64(bytes)}`, error: false });
        }
        return;
      }
      const nextUrl = URL.createObjectURL(blob);
      if (controller.signal.aborted) {
        URL.revokeObjectURL(nextUrl);
        return;
      }
      objectUrl = nextUrl;
      setState({ key, src: nextUrl, error: false });
    }).catch(() => {
      if (!controller.signal.aborted) {
        setState({ key, src: null, error: true });
      }
    });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [eventId, path, imageMime, key]);

  if (!key) return { src: null, loading: false, error: false };
  if (!state || state.key !== key) return { src: null, loading: true, error: false };
  return { src: state.src, loading: false, error: state.error };
}

export function DeliveryInlineImage({
  eventId,
  path,
  alt,
  interactive = true,
  onZoom,
}: {
  eventId: string;
  path: string;
  alt: string;
  interactive?: boolean;
  onZoom?: (path: string, alt?: string) => void;
}) {
  const mime = deliveryImageMime(path) ?? undefined;
  const { src, loading, error } = useDeliveryImageSrc(eventId, path, mime);
  const filename = path.split('/').at(-1) ?? path;
  const label = alt || filename;

  if (loading) {
    return (
      <span className="my-2 block">
        <span role="status" className="inline-flex items-center rounded-[10px] border border-[var(--border)] bg-[var(--bg-soft)] px-3 py-2 t-xs text-[var(--ink-3)]">
          正在加载图片 {label}…
        </span>
      </span>
    );
  }

  if (error || !src) {
    return (
      <span className="my-2 block">
        <span role="status" className="inline-flex items-center rounded-[10px] border border-[var(--border)] bg-[var(--bg-soft)] px-3 py-2 t-xs text-[var(--ink-3)]">
          无法加载图片：{label}
        </span>
      </span>
    );
  }

  const image = (
    <img
      src={src}
      alt={label}
      className="max-h-[420px] max-w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg-soft)] object-contain"
    />
  );

  return (
    <span className="my-2 block">
      {interactive && onZoom ? (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`放大查看图片 ${label}`}
          className="block max-w-full cursor-zoom-in text-left"
          onClick={(e) => {
            e.stopPropagation();
            onZoom(path, alt);
          }}
        >
          {image}
        </button>
      ) : image}
    </span>
  );
}

export function DeliveryDialogImage({ eventId, path, alt }: { eventId: string; path: string; alt: string }) {
  const mime = deliveryImageMime(path) ?? undefined;
  const { src, loading, error } = useDeliveryImageSrc(eventId, path, mime);
  const filename = path.split('/').at(-1) ?? path;
  const label = alt || filename;

  if (loading) return <p role="status">正在加载图片…</p>;
  if (error || !src) return <p role="alert">无法打开此交付图片。文件可能已移动或超出预览范围。</p>;

  return (
    <img
      src={src}
      alt={label}
      className="mx-auto max-h-[75vh] max-w-full rounded-[10px] border border-[var(--border)] bg-[var(--bg-soft)] object-contain"
    />
  );
}
