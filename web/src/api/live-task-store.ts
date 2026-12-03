import { useCallback, useSyncExternalStore } from 'react';
import type { TaskLivenessSnapshot } from '@pegas/contracts';
import type { ActivityEntry } from '../components/studio/run-activity-grouping.js';
import type { ToolCallItem } from '../components/tool-trace/RunToolTrace.js';

export interface TaskLiveSlice {
  tools: ToolCallItem[];
  activity: ActivityEntry[];
  liveDelta: string;
  liveness?: TaskLivenessSnapshot;
  eventSeq: number;
}

const EMPTY_SLICE: TaskLiveSlice = Object.freeze({
  tools: [],
  activity: [],
  liveDelta: '',
  liveness: undefined,
  eventSeq: 0,
});

type Listener = () => void;

class LiveTaskStore {
  private connected = false;
  private toolsByTask = new Map<string, ToolCallItem[]>();
  private activityByTask = new Map<string, ActivityEntry[]>();
  private deltasByTask = new Map<string, string>();
  private eventSeqByTask = new Map<string, number>();
  private livenessByTask: Record<string, TaskLivenessSnapshot> = {};
  private sliceCache = new Map<string, TaskLiveSlice>();

  private connectedListeners = new Set<Listener>();
  private livenessListeners = new Set<Listener>();
  private taskListeners = new Map<string, Set<Listener>>();

  private emitConnected() {
    for (const cb of this.connectedListeners) cb();
  }

  private emitLiveness() {
    for (const cb of this.livenessListeners) cb();
  }

  private emitTask(taskId: string) {
    this.sliceCache.delete(taskId);
    const bucket = this.taskListeners.get(taskId);
    if (!bucket) return;
    for (const cb of bucket) cb();
  }

  subscribeConnected = (cb: Listener): (() => void) => {
    this.connectedListeners.add(cb);
    return () => {
      this.connectedListeners.delete(cb);
    };
  };

  getConnected = (): boolean => this.connected;

  subscribeAllLiveness = (cb: Listener): (() => void) => {
    this.livenessListeners.add(cb);
    return () => {
      this.livenessListeners.delete(cb);
    };
  };

  getAllLiveness = (): Record<string, TaskLivenessSnapshot> => this.livenessByTask;

  subscribeTask(taskId: string | null, cb: Listener): () => void {
    if (!taskId) return () => undefined;
    let bucket = this.taskListeners.get(taskId);
    if (!bucket) {
      bucket = new Set();
      this.taskListeners.set(taskId, bucket);
    }
    bucket.add(cb);
    return () => {
      const current = this.taskListeners.get(taskId);
      if (!current) return;
      current.delete(cb);
      if (current.size === 0) {
        this.taskListeners.delete(taskId);
        this.sliceCache.delete(taskId);
      }
    };
  }

  getTaskSlice(taskId: string | null): TaskLiveSlice {
    if (!taskId) return EMPTY_SLICE;
    const cached = this.sliceCache.get(taskId);
    if (cached) return cached;
    const tools = this.toolsByTask.get(taskId);
    const activity = this.activityByTask.get(taskId);
    const liveDelta = this.deltasByTask.get(taskId);
    const liveness = this.livenessByTask[taskId];
    const eventSeq = this.eventSeqByTask.get(taskId) ?? 0;
    if (!tools && !activity && !liveDelta && !liveness && eventSeq === 0) {
      return EMPTY_SLICE;
    }
    const slice: TaskLiveSlice = {
      tools: tools ?? EMPTY_SLICE.tools,
      activity: activity ?? EMPTY_SLICE.activity,
      liveDelta: liveDelta ?? '',
      liveness,
      eventSeq,
    };
    this.sliceCache.set(taskId, slice);
    return slice;
  }

  bumpEventSeq(taskId: string): void {
    this.eventSeqByTask.set(taskId, (this.eventSeqByTask.get(taskId) ?? 0) + 1);
    this.emitTask(taskId);
  }

  setConnected(next: boolean) {
    if (this.connected === next) return;
    this.connected = next;
    this.emitConnected();
  }

  seedLiveness(snapshots: TaskLivenessSnapshot[]) {
    if (snapshots.length === 0) return;
    const next = { ...this.livenessByTask };
    for (const snap of snapshots) {
      next[snap.taskId] = snap;
    }
    this.livenessByTask = next;
    this.emitLiveness();
    for (const snap of snapshots) {
      this.emitTask(snap.taskId);
    }
  }

  setLiveness(snapshot: TaskLivenessSnapshot) {
    this.livenessByTask = { ...this.livenessByTask, [snapshot.taskId]: snapshot };
    this.emitLiveness();
    this.emitTask(snapshot.taskId);
  }

  appendDelta(taskId: string, text: string) {
    const prev = this.deltasByTask.get(taskId) ?? '';
    this.deltasByTask.set(taskId, prev + text);
    this.emitTask(taskId);
  }

  resetTransientDeltas() {
    if (this.deltasByTask.size === 0) return;
    const touched = Array.from(this.deltasByTask.keys());
    this.deltasByTask.clear();
    for (const tid of touched) {
      this.emitTask(tid);
    }
  }

  addActivityEntry(taskId: string, entry: ActivityEntry) {
    const list = [...(this.activityByTask.get(taskId) ?? [])];
    const idx = list.findIndex((x) => x.id === entry.id);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    this.activityByTask.set(taskId, list);
    this.emitTask(taskId);
  }

  upsertTool(taskId: string, item: ToolCallItem) {
    const list = [...(this.toolsByTask.get(taskId) ?? [])];
    const idx = list.findIndex((x) => x.id === item.id);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    this.toolsByTask.set(taskId, list);
    this.emitTask(taskId);
  }

  getExistingActivityTool(taskId: string, id: string): Extract<ActivityEntry, { kind: 'tool' }> | null {
    const found = (this.activityByTask.get(taskId) ?? []).find((x) => x.id === id);
    return found && found.kind === 'tool' ? found : null;
  }

  getExistingTool(taskId: string, id: string): ToolCallItem | null {
    return (this.toolsByTask.get(taskId) ?? []).find((x) => x.id === id) ?? null;
  }
}

export const liveTaskStore = new LiveTaskStore();

export function useSseConnected(): boolean {
  return useSyncExternalStore(liveTaskStore.subscribeConnected, liveTaskStore.getConnected);
}

export function useAllLiveness(): Record<string, TaskLivenessSnapshot> {
  return useSyncExternalStore(liveTaskStore.subscribeAllLiveness, liveTaskStore.getAllLiveness);
}

export function useTaskLiveSlice(taskId: string | null): TaskLiveSlice {
  const subscribe = useCallback((cb: Listener) => liveTaskStore.subscribeTask(taskId, cb), [taskId]);
  const getSnapshot = useCallback(() => liveTaskStore.getTaskSlice(taskId), [taskId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
