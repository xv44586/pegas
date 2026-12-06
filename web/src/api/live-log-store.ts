import { useSyncExternalStore } from 'react';

export interface LiveLogEntry {
  id: number;
  serverSeq?: number;
  at: string;
  kind: string;
  summary: string;
  taskId?: string;
}

const MAX_LOG_ENTRIES = 40;

class LiveLogStore {
  private entries: LiveLogEntry[] = [];
  private localSeq = 0;
  private listeners = new Set<() => void>();

  push(kind: string, summary: string, taskId?: string, serverSeq?: number): void {
    if (typeof serverSeq === 'number' && this.entries.some((e) => e.serverSeq === serverSeq)) {
      return;
    }
    this.localSeq += 1;
    const entry: LiveLogEntry = {
      id: typeof serverSeq === 'number' ? serverSeq : this.localSeq,
      ...(typeof serverSeq === 'number' ? { serverSeq } : {}),
      at: new Date().toISOString(),
      kind,
      summary,
      ...(taskId ? { taskId } : {}),
    };
    this.entries = this.mergeSorted([entry, ...this.entries]);
    for (const fn of this.listeners) fn();
  }

  /**
   * Merge historical GET /v1/ops/logs snapshot with existing live SSE events
   * by serverSeq descending, so a late snapshot never drops newer live events.
   */
  hydrate(items: Array<{ seq: number; source: string; summary: string; taskId?: string | null; at: string }>): void {
    if (items.length === 0) return;
    const incoming: LiveLogEntry[] = items.map((it) => ({
      id: it.seq,
      serverSeq: it.seq,
      at: it.at,
      kind: it.source,
      summary: it.summary,
      ...(it.taskId ? { taskId: it.taskId } : {}),
    }));
    this.entries = this.mergeSorted([...this.entries, ...incoming]);
    for (const fn of this.listeners) fn();
  }

  private mergeSorted(list: LiveLogEntry[]): LiveLogEntry[] {
    const seenSeq = new Set<number>();
    const out: LiveLogEntry[] = [];
    for (const item of list) {
      if (typeof item.serverSeq === 'number') {
        if (seenSeq.has(item.serverSeq)) continue;
        seenSeq.add(item.serverSeq);
      }
      out.push(item);
    }
    out.sort((a, b) => {
      if (typeof a.serverSeq === 'number' && typeof b.serverSeq === 'number') {
        return b.serverSeq - a.serverSeq;
      }
      return Date.parse(b.at) - Date.parse(a.at);
    });
    return out.slice(0, MAX_LOG_ENTRIES);
  }

  getSnapshot = (): LiveLogEntry[] => this.entries;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  clear(): void {
    this.entries = [];
    for (const fn of this.listeners) fn();
  }
}

export const liveLogStore = new LiveLogStore();

export function useLiveLogs(): LiveLogEntry[] {
  return useSyncExternalStore(liveLogStore.subscribe, liveLogStore.getSnapshot, liveLogStore.getSnapshot);
}
