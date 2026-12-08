import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** A presentation boundary only: the authoritative timeline remains untouched. */
export function useConversationClear(scroller: RefObject<HTMLDivElement | null>) {
  const [hiddenKeys, setHiddenKeys] = useState<Set<string> | null>(null);
  const restoreHeight = useRef<number | null>(null);
  const touchY = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (restoreHeight.current !== null && scroller.current) {
      scroller.current.scrollTop += scroller.current.scrollHeight - restoreHeight.current;
      restoreHeight.current = null;
    }
  }, [hiddenKeys, scroller]);

  const restore = () => {
    if (!hiddenKeys) return;
    restoreHeight.current = scroller.current?.scrollHeight ?? null;
    setHiddenKeys(null);
  };
  const revealAtTop = () => {
    if ((scroller.current?.scrollTop ?? 0) <= 8) restore();
  };

  return {
    cleared: hiddenKeys !== null,
    isHidden: (key: string) => hiddenKeys?.has(key) ?? false,
    clear: (keys: string[]) => {
      restoreHeight.current = null;
      setHiddenKeys(new Set(keys));
      if (scroller.current) scroller.current.scrollTop = 0;
    },
    restore,
    historyGestures: {
      onWheel: (event: React.WheelEvent) => { if (event.deltaY < 0) revealAtTop(); },
      onTouchStart: (event: React.TouchEvent) => { touchY.current = event.touches[0]?.clientY ?? null; },
      onTouchMove: (event: React.TouchEvent) => {
        const y = event.touches[0]?.clientY;
        if (y !== undefined && touchY.current !== null && y - touchY.current > 24) {
          revealAtTop();
          touchY.current = null;
        }
      },
      onKeyDown: (event: React.KeyboardEvent) => {
        if (event.target !== event.currentTarget) return;
        if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) revealAtTop();
      },
    },
  };
}
