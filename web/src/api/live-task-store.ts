import { useCallback, useSyncExternalStore } from 'react';
import type { TaskLivenessSnapshot } from '@pegas/contracts';
import type { ActivityEntry } from '../components/studio/run-activity-grouping.js';
import type { ToolCallItem } from '../components/tool-trace/RunToolTrace.js';

export interface TaskLiveSlice {
  tools: ToolCallItem[];
  activity: ActivityEntry[];
  liveDelta: string;
  liveDeltaRunId?: string;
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

const DEFAULT_MAX_CACHED_TASKS = 40;

type Listener = () => void;

export class LiveTaskStore {
  private readonly maxTasks: number;
  private connected = false;
  private toolsByTask = new Map<string, ToolCallItem[]>();
  private activityByTask = new Map<string, ActivityEntry[]>();
  private deltasByTask = new Map<string, { runId?: string; text: string }>();
  private eventSeqByTask = new Map<string, number>();
  private livenessByTask: Record<string, TaskLivenessSnapshot> = {};
  private stalledTaskIds: string[] = [];
  private sliceCache = new Map<string, TaskLiveSlice>();
  private taskOrder = new Set<string>();

  private connectedListeners = new Set<Listener>();
  private livenessListeners = new Set<Listener>();
  private stalledListeners = new Set<Listener>();
  private taskListeners = new Map<string, Set<Listener>>();

  constructor(maxTasks = DEFAULT_MAX_CACHED_TASKS) {
    this.maxTasks = maxTasks;
  }

  private emitConnected() {
    for (const cb of this.connectedListeners) cb();
  }

  private emitLiveness() {
    for (const cb of this.livenessListeners) cb();
  }

  private syncStalledTaskIds() {
    const next = Object.values(this.livenessByTask)
      .filter((snap) => snap.health === 'stalled')
      .map((snap) => snap.taskId)
      .sort();
    if (
      next.length === this.stalledTaskIds.length
      && next.every((id, i) => id === this.stalledTaskIds[i])
    ) {
      return;
    }
    this.stalledTaskIds = next;
    for (const cb of this.stalledListeners) cb();
  }

  private emitTask(taskId: string) {
    this.sliceCache.delete(taskId);
    const bucket = this.taskListeners.get(taskId);
    if (!bucket) return;
    for (const cb of bucket) cb();
  }

  private isTaskActive(taskId: string): boolean {
    if (this.taskListeners.has(taskId)) return true;
    const liveness = this.livenessByTask[taskId];
    if (liveness?.processAlive) return true;
    const tools = this.toolsByTask.get(taskId);
    if (tools?.some((t) => t.status === 'running')) return true;
    return false;
  }

  private touchTask(taskId: string): void {
    this.taskOrder.delete(taskId);
    this.taskOrder.add(taskId);
    if (this.taskOrder.size <= this.maxTasks) return;
    for (const candidate of this.taskOrder) {
      if (this.taskOrder.size <= this.maxTasks) break;
      if (candidate === taskId || this.isTaskActive(candidate)) continue;
      this.evictTask(candidate);
    }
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

  subscribeStalledTaskIds = (cb: Listener): (() => void) => {
    this.stalledListeners.add(cb);
    return () => {
      this.stalledListeners.delete(cb);
    };
  };

  getStalledTaskIds = (): string[] => this.stalledTaskIds;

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
    const deltaRec = this.deltasByTask.get(taskId);
    const liveDelta = deltaRec?.text;
    const liveness = this.livenessByTask[taskId];
    const eventSeq = this.eventSeqByTask.get(taskId) ?? 0;
    if (!tools && !activity && !liveDelta && !liveness && eventSeq === 0) {
      return EMPTY_SLICE;
    }
    const slice: TaskLiveSlice = {
      tools: tools ?? EMPTY_SLICE.tools,
      activity: activity ?? EMPTY_SLICE.activity,
      liveDelta: liveDelta ?? '',
      liveDeltaRunId: deltaRec?.runId,
      liveness,
      eventSeq,
    };
    this.sliceCache.set(taskId, slice);
    return slice;
  }

  bumpAllEventSeqs(): void {
    for (const taskId of this.taskListeners.keys()) {
      this.eventSeqByTask.set(taskId, (this.eventSeqByTask.get(taskId) ?? 0) + 1);
      this.emitTask(taskId);
    }
  }

  bumpEventSeq(taskId: string): void {
    this.eventSeqByTask.set(taskId, (this.eventSeqByTask.get(taskId) ?? 0) + 1);
    this.touchTask(taskId);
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
    for (const snap of snapshots) {
      this.touchTask(snap.taskId);
    }
    this.emitLiveness();
    this.syncStalledTaskIds();
    for (const snap of snapshots) {
      this.emitTask(snap.taskId);
    }
  }

  setLiveness(snapshot: TaskLivenessSnapshot) {
    this.livenessByTask = { ...this.livenessByTask, [snapshot.taskId]: snapshot };
    this.touchTask(snapshot.taskId);
    this.emitLiveness();
    this.syncStalledTaskIds();
    this.emitTask(snapshot.taskId);
  }

  appendDelta(taskId: string, text: string, runId?: string) {
    const prev = this.deltasByTask.get(taskId);
    const sameRun = !runId || !prev?.runId || prev.runId === runId;
    this.deltasByTask.set(taskId, { runId: runId ?? prev?.runId, text: (sameRun ? (prev?.text ?? '') : '') + text });
    this.touchTask(taskId);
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

  clearRunLive(taskId?: string, runId?: string): void {
    if (taskId === undefined) {
      const touched = new Set<string>([
        ...this.deltasByTask.keys(),
        ...this.toolsByTask.keys(),
        ...this.activityByTask.keys(),
      ]);
      if (touched.size === 0) return;
      this.deltasByTask.clear();
      this.toolsByTask.clear();
      this.activityByTask.clear();
      for (const tid of touched) {
        this.emitTask(tid);
      }
      return;
    }

    let changed = false;
    const delta = this.deltasByTask.get(taskId);
    if (delta && (!runId || !delta.runId || delta.runId === runId)) {
      this.deltasByTask.delete(taskId);
      changed = true;
    }

    const tools = this.toolsByTask.get(taskId);
    if (tools) {
      if (!runId) {
        this.toolsByTask.delete(taskId);
        changed = true;
      } else {
        const remaining = tools.filter((t) => t.runId !== runId);
        if (remaining.length !== tools.length) {
          if (remaining.length === 0) this.toolsByTask.delete(taskId);
          else this.toolsByTask.set(taskId, remaining);
          changed = true;
        }
      }
    }

    const activity = this.activityByTask.get(taskId);
    if (activity) {
      if (!runId) {
        this.activityByTask.delete(taskId);
        changed = true;
      } else {
        const remaining = activity.filter((a) => a.runId !== runId);
        if (remaining.length !== activity.length) {
          if (remaining.length === 0) this.activityByTask.delete(taskId);
          else this.activityByTask.set(taskId, remaining);
          changed = true;
        }
      }
    }

    if (changed) {
      this.emitTask(taskId);
    }
  }

  evictTask(taskId: string): void {
    const hadDelta = this.deltasByTask.delete(taskId);
    const hadTools = this.toolsByTask.delete(taskId);
    const hadActivity = this.activityByTask.delete(taskId);
    const hadSeq = this.eventSeqByTask.delete(taskId);
    const hadCache = this.sliceCache.delete(taskId);
    const hadOrder = this.taskOrder.delete(taskId);
    const hadLiveness = Object.prototype.hasOwnProperty.call(this.livenessByTask, taskId);

    if (hadLiveness) {
      const next = { ...this.livenessByTask };
      delete next[taskId];
      this.livenessByTask = next;
      this.emitLiveness();
      this.syncStalledTaskIds();
    }

    if (hadDelta || hadTools || hadActivity || hadSeq || hadCache || hadOrder || hadLiveness) {
      this.emitTask(taskId);
    }
  }

  addActivityEntry(taskId: string, entry: ActivityEntry) {
    const list = [...(this.activityByTask.get(taskId) ?? [])];
    const idx = list.findIndex((x) => x.id === entry.id);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    this.activityByTask.set(taskId, list);
    this.touchTask(taskId);
    this.emitTask(taskId);
  }

  upsertTool(taskId: string, item: ToolCallItem) {
    const list = [...(this.toolsByTask.get(taskId) ?? [])];
    const idx = list.findIndex((x) => x.id === item.id);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    this.toolsByTask.set(taskId, list);
    this.touchTask(taskId);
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

export function useStalledTaskIds(): string[] {
  return useSyncExternalStore(liveTaskStore.subscribeStalledTaskIds, liveTaskStore.getStalledTaskIds);
}

export function useTaskLiveSlice(taskId: string | null): TaskLiveSlice {
  const subscribe = useCallback((cb: Listener) => liveTaskStore.subscribeTask(taskId, cb), [taskId]);
  const getSnapshot = useCallback(() => liveTaskStore.getTaskSlice(taskId), [taskId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
