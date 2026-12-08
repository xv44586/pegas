import React, { useEffect, useRef } from 'react';

export interface StudioDialogProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  maxWidthClass?: string;
  children: React.ReactNode;
  sidePanel?: boolean;
}

/**
 * Native <dialog> modal wrapper applying modern-web-guidance:
 * - Always opens via showModal() for top-layer focus trapping & Esc dismissal.
 * - Sets closedby="any" for declarative light-dismiss with Safari coordinate fallback.
 * - Pairs with dialog:modal & dialog::backdrop overscroll-behavior: contain in index.css.
 */
export const StudioDialog: React.FC<StudioDialogProps> = ({
  open,
  onClose,
  ariaLabel,
  maxWidthClass = 'w-[min(920px,calc(100vw-24px))]',
  children, sidePanel,
}) => {
  const ref = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.setAttribute('closedby', 'any');
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    const handleClose = () => {
      onClose();
    };
    dialog.addEventListener('close', handleClose);

    // Fallback for browsers without native HTMLDialogElement.prototype.closedBy (e.g. Safari)
    const supportsClosedBy = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
    const handleBackdropClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        dialog.close();
      }
    };
    if (!supportsClosedBy) {
      dialog.addEventListener('click', handleBackdropClick);
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      if (!supportsClosedBy) {
        dialog.removeEventListener('click', handleBackdropClick);
      }
    };
  }, [onClose]);

  if (!open) return null;

  return (
    <dialog ref={ref} aria-label={ariaLabel} className={sidePanel ? 'studio-dialog preview-panel' : 'studio-dialog'}>
      <div
        className={`${maxWidthClass} max-h-[calc(100dvh-28px)] flex flex-col overflow-hidden rounded-[22px]`}
        style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-sheet)' }}
      >
        {children}
      </div>
    </dialog>
  );
};
