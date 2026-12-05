import type { KeyboardEvent } from 'react';

export function consumeComposerEnter(event: KeyboardEvent<HTMLTextAreaElement>, composing: boolean, allowShift = false): boolean {
  if (event.key !== 'Enter' || (event.shiftKey && !allowShift) || event.nativeEvent.isComposing || composing) return false;
  event.preventDefault();
  // The confirming key can still report 229 after a browser dispatches compositionend.
  return event.nativeEvent.keyCode !== 229 && !event.repeat;
}
