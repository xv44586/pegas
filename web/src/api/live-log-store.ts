import { useSyncExternalStore } from 'react';

export interface LiveLogEntry {
  id: number;
  epoch: number;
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
  private epoch = 1;
  private maxSeqInEpoch = 0;
  private currentBootId: string | null = null;
  private listeners = new Set<() => void>();

  push(kind: string, summary: string, taskId?: string, serverSeq?: number): void {
    if (typeof serverSeq === 'number') {
      // Backend restart detected: SSE seq wrapped back below the highest seq seen in this epoch
      if (this.maxSeqInEpoch > 0 && serverSeq < this.maxSeqInEpoch) {
        this.epoch += 1;
        this.maxSeqInEpoch = 0;
      }
      if (this.entries.some((e) => e.epoch === this.epoch && e.serverSeq === serverSeq)) {
        return;
      }
      if (serverSeq > this.maxSeqInEpoch) this.maxSeqInEpoch = serverSeq;
    }
    this.localSeq += 1;
    const entry: LiveLogEntry = {
      id: this.localSeq,
      epoch: this.epoch,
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
   * by (epoch, serverSeq) descending. If `bootId` changes (backend restarted),
   * advance epoch so post-restart seq 1..N never collide with pre-restart logs.
   */
  hydrate(
    items: Array<{ seq: number; source: string; summary: string; taskId?: string | null; at: string }>,
    bootId?: string,
  ): void {
    if (bootId) {
      if (this.currentBootId !== null && this.currentBootId !== bootId) {
        this.epoch += 1;
        this.maxSeqInEpoch = 0;
      }
      this.currentBootId = bootId;
    }
    if (items.length === 0) return;
    const targetEpoch = this.epoch;
    const incoming: LiveLogEntry[] = items.map((it) => {
      this.localSeq += 1;
      if (it.seq > this.maxSeqInEpoch) this.maxSeqInEpoch = it.seq;
      return {
        id: this.localSeq,
        epoch: targetEpoch,
        serverSeq: it.seq,
        at: it.at,
        kind: it.source,
        summary: it.summary,
        ...(it.taskId ? { taskId: it.taskId } : {}),
      };
    });
    this.entries = this.mergeSorted([...this.entries, ...incoming]);
    for (const fn of this.listeners) fn();
  }

  private mergeSorted(list: LiveLogEntry[]): LiveLogEntry[] {
    const seenKey = new Set<string>();
    const out: LiveLogEntry[] = [];
    for (const item of list) {
      if (typeof item.serverSeq === 'number') {
        const key = `${item.epoch}:${item.serverSeq}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
      }
      out.push(item);
    }
    out.sort((a, b) => {
      if (a.epoch !== b.epoch) return b.epoch - a.epoch;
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
    this.maxSeqInEpoch = 0;
    this.currentBootId = null;
    for (const fn of this.listeners) fn();
  }
}

export const liveLogStore = new LiveLogStore();

export function useLiveLogs(): LiveLogEntry[] {
  return useSyncExternalStore(liveLogStore.subscribe, liveLogStore.getSnapshot, liveLogStore.getSnapshot);
}
