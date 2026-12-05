import { describe, expect, it } from 'vitest';
import { readTaskLocation, writeTaskLocation } from '../web/src/hooks/useTaskLocation.js';

function browserAt(url: string, state: unknown) {
  const entries = [{ href: url, state }];
  let index = 0;
  return {
    location: { get href() { return entries[index]!.href; } },
    history: {
      get state() { return entries[index]!.state; },
      pushState(nextState: unknown, _unused: string, nextUrl: URL) {
        entries.splice(++index, entries.length, { href: nextUrl.href, state: nextState });
      },
      replaceState(nextState: unknown, _unused: string, nextUrl: URL) {
        entries[index] = { href: nextUrl.href, state: nextState };
      },
    },
    go(offset: number) { index += offset; },
    get length() { return entries.length; },
  };
}

describe('DSK-04 task location', () => {
  it('restores the originating view and nested tasks without adding entries during history reads', () => {
    const browser = browserAt('https://pegas.example/?source=desktop#thread', { other: 'retained' });
    writeTaskLocation(browser, null, 'inbox');
    writeTaskLocation(browser, 'task-one');
    writeTaskLocation(browser, 'task-one');
    writeTaskLocation(browser, 'task two+/old');

    expect(browser.length).toBe(3);
    expect(browser.history.state).toMatchObject({ other: 'retained' });
    expect(browser.location.href).toBe('https://pegas.example/?source=desktop&task=task+two%2B%2Fold#thread');
    expect(readTaskLocation(browser)).toEqual({ taskId: 'task two+/old', view: 'inbox', previous: 'task' });
    browser.go(-1);
    expect(readTaskLocation(browser)).toEqual({ taskId: 'task-one', view: 'inbox', previous: 'view' });
    browser.go(-1);
    expect(readTaskLocation(browser)).toEqual({ taskId: null, view: 'inbox', previous: undefined });
    browser.go(1);
    expect(readTaskLocation(browser).taskId).toBe('task-one');
    expect(browser.length).toBe(3);
  });

  it('replaces a closed direct link so the first browser Back does not reopen it', () => {
    const browser = browserAt('https://pegas.example/?task=task-one&source=desktop#thread', { other: true });
    expect(readTaskLocation(browser)).toEqual({ taskId: 'task-one', view: 'chat', previous: undefined });
    writeTaskLocation(browser, null, undefined, { replace: true });
    expect(browser.length).toBe(1);
    expect(browser.location.href).toBe('https://pegas.example/?source=desktop#thread');
    expect(browser.history.state).toMatchObject({ other: true });
  });

  it('does not mistake an unrelated history entry for the previous view of a copied URL', () => {
    const browser = browserAt('https://pegas.example/?task=task-two', {
      pegasTaskLocation: { taskId: 'task-one', view: 'unknown', previous: 'task' },
    });
    expect(readTaskLocation(browser)).toEqual({ taskId: 'task-two', view: 'chat', previous: undefined });
  });

  it('opens conversation when browser Back returns to a retired Desk view', () => {
    const browser = browserAt('https://pegas.example/?source=desktop', {
      pegasTaskLocation: { view: 'desk' },
    });
    writeTaskLocation(browser, 'task-one');
    expect(readTaskLocation(browser)).toMatchObject({ taskId: 'task-one', view: 'chat' });
    browser.go(-1);
    expect(readTaskLocation(browser)).toMatchObject({ taskId: null, view: 'chat' });
    expect(browser.length).toBe(2);
  });

  it('restores each delivery on Back and Forward, and clears the selection when opening the task itself', () => {
    const browser = browserAt('https://pegas.example/?source=desktop#thread', { other: true });
    writeTaskLocation(browser, 'task-one', undefined, { deliveryId: 'delivery:old+id' });
    writeTaskLocation(browser, 'task-one', undefined, { deliveryId: 'delivery:new' });
    expect(readTaskLocation(browser).deliveryId).toBe('delivery:new');
    browser.go(-1);
    expect(readTaskLocation(browser).deliveryId).toBe('delivery:old+id');
    expect(browser.location.href).toBe('https://pegas.example/?source=desktop&task=task-one&delivery=delivery%3Aold%2Bid#thread');
    browser.go(1);
    expect(readTaskLocation(browser).deliveryId).toBe('delivery:new');
    writeTaskLocation(browser, 'task-one');
    expect(readTaskLocation(browser).deliveryId).toBeUndefined();
    expect(browser.history.state).toMatchObject({ other: true });
  });

  it('clears an open delivery in place and keeps the originating view', () => {
    const browser = browserAt('https://pegas.example/', {});
    writeTaskLocation(browser, null, 'inbox');
    writeTaskLocation(browser, 'task-one', undefined, { deliveryId: 'delivery:one' });
    writeTaskLocation(browser, 'task-one', undefined, { replace: true });
    expect(browser.length).toBe(2);
    expect(readTaskLocation(browser)).toEqual({ taskId: 'task-one', view: 'inbox', previous: 'view' });
    browser.go(-1);
    expect(readTaskLocation(browser)).toEqual({ taskId: null, view: 'inbox' });
  });

  it('reads the notification approval on load and restores it after opening a delivery and going back', () => {
    const browser = browserAt('https://pegas.example/?task=one&approval=old%2Bid#thread', {});
    expect(readTaskLocation(browser)).toMatchObject({ taskId: 'one', approvalId: 'old+id' });
    writeTaskLocation(browser, 'one', undefined, { deliveryId: 'delivery-one' });
    expect(readTaskLocation(browser).deliveryId).toBe('delivery-one');
    expect(new URL(browser.location.href).searchParams.has('approval')).toBe(false);
    browser.go(-1);
    expect(readTaskLocation(browser).approvalId).toBe('old+id');
    writeTaskLocation(browser, 'one', undefined, { replace: true });
    expect(browser.location.href).toBe('https://pegas.example/?task=one#thread');
    expect(readTaskLocation(browserAt('https://pegas.example/?approval=unbound', {})).approvalId).toBeUndefined();
  });
});
