import { useSyncExternalStore } from 'react';

export interface LiveLogEntry {
  id: number;
  at: string;
  kind: string;
  summary: string;
  taskId?: string;
}

const MAX_LOG_ENTRIES = 40;

class LiveLogStore {
  private entries: LiveLogEntry[] = [];
  private seq = 0;
  private listeners = new Set<() => void>();

  push(kind: string, summary: string, taskId?: string): void {
    this.seq += 1;
    const entry: LiveLogEntry = {
      id: this.seq,
      at: new Date().toISOString(),
      kind,
      summary,
      ...(taskId ? { taskId } : {}),
    };
    this.entries = [entry, ...this.entries].slice(0, MAX_LOG_ENTRIES);
    for (const fn of this.listeners) fn();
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
