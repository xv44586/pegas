import type { RunPriority, WorkerSlotStatus } from '@pegas/contracts';

export type AcquiredSlotKind = 'regular' | 'human_emergency';

interface QueuedWaiter {
  taskId: string;
  runId: string;
  priority: RunPriority;
  onGranted: (slotKind: AcquiredSlotKind) => void;
}

/**
 * Enforces regular concurrent Worker limit (default 3) plus a dedicated
 * +1 human-priority emergency slot so background/scheduled tasks can never
 * starve interactive human requests.
 */
export class WorkerSlotScheduler {
  #stopped = false;
  #paused = false;
  readonly #regular = new Map<string, { runId: string; priority: RunPriority }>();
  readonly #humanEmergency = new Map<string, { runId: string }>();
  readonly #humanQueue: QueuedWaiter[] = [];
  readonly #backgroundQueue: QueuedWaiter[] = [];

  constructor(
    private readonly maxRegularSlots = 3,
    private readonly humanReservedSlots = 1,
  ) {}

  isActive(taskId: string): boolean {
    return this.#regular.has(taskId) || this.#humanEmergency.has(taskId);
  }

  getActiveRunId(taskId: string): string | null {
    return this.#regular.get(taskId)?.runId ?? this.#humanEmergency.get(taskId)?.runId ?? null;
  }

  tryAcquire(taskId: string, runId: string, priority: RunPriority): AcquiredSlotKind | null {
    if (this.stopped || this.isActive(taskId)) return null;

    if (this.#regular.size < this.maxRegularSlots) {
      this.cancelQueued(taskId);
      this.#regular.set(taskId, { runId, priority });
      return 'regular';
    }
    if (priority === 'human' && this.#humanEmergency.size < this.humanReservedSlots) {
      this.cancelQueued(taskId);
      this.#humanEmergency.set(taskId, { runId });
      return 'human_emergency';
    }
    return null;
  }

  enqueue(taskId: string, runId: string, priority: RunPriority, onGranted: (slotKind: AcquiredSlotKind) => void): void {
    if (this.#stopped) return;
    this.cancelQueued(taskId);
    const waiter: QueuedWaiter = { taskId, runId, priority, onGranted };
    if (priority === 'human') {
      this.#humanQueue.push(waiter);
    } else {
      this.#backgroundQueue.push(waiter);
    }
  }

  cancelQueued(taskId: string, runId?: string | null): boolean {
    const matches = (waiter: QueuedWaiter) => waiter.taskId === taskId && (runId === undefined || waiter.runId === runId);
    const hIdx = this.#humanQueue.findIndex(matches);
    if (hIdx >= 0) {
      this.#humanQueue.splice(hIdx, 1);
      return true;
    }
    const bIdx = this.#backgroundQueue.findIndex(matches);
    if (bIdx >= 0) {
      this.#backgroundQueue.splice(bIdx, 1);
      return true;
    }
    return false;
  }

  release(taskId: string, expectedRunId?: string): void {
    if (!expectedRunId) return;
    let released = false;
    const reg = this.#regular.get(taskId);
    if (reg && reg.runId === expectedRunId) {
      this.#regular.delete(taskId);
      released = true;
    }
    const em = this.#humanEmergency.get(taskId);
    if (em && em.runId === expectedRunId) {
      this.#humanEmergency.delete(taskId);
      released = true;
    }
    if (released) this.#drain();
  }

  getSlotKind(taskId: string): AcquiredSlotKind | null {
    if (this.#regular.has(taskId)) return 'regular';
    if (this.#humanEmergency.has(taskId)) return 'human_emergency';
    return null;
  }

  status(): WorkerSlotStatus {
    return {
      maxRegularSlots: this.maxRegularSlots,
      humanReservedSlots: this.humanReservedSlots,
      activeRegular: this.#regular.size,
      activeHumanEmergency: this.#humanEmergency.size,
      queuedHuman: this.#humanQueue.length,
      queuedBackground: this.#backgroundQueue.length,
    };
  }

  get stopped(): boolean { return this.#stopped || this.#paused; }

  pause() { this.#paused = true; }

  resume() {
    this.#paused = false;
    this.#drain();
  }

  stop(): void {
    this.#stopped = true;
    this.#humanQueue.length = 0;
    this.#backgroundQueue.length = 0;
  }

  #drain(): void {
    if (this.stopped) return;
    // 1. Human waiters always preempt the next available regular slot first
    while (this.#regular.size < this.maxRegularSlots) {
      const next = this.#humanQueue.shift() ?? this.#backgroundQueue.shift();
      if (!next) break;
      if (this.isActive(next.taskId)) continue;
      this.#regular.set(next.taskId, { runId: next.runId, priority: next.priority });
      try {
        next.onGranted('regular');
      } catch {
        this.#regular.delete(next.taskId);
      }
    }
    // 2. Any remaining human waiters may claim the +1 emergency slot
    while (this.#humanEmergency.size < this.humanReservedSlots && this.#humanQueue.length > 0) {
      const next = this.#humanQueue.shift()!;
      if (this.isActive(next.taskId)) continue;
      this.#humanEmergency.set(next.taskId, { runId: next.runId });
      try {
        next.onGranted('human_emergency');
      } catch {
        this.#humanEmergency.delete(next.taskId);
      }
    }
  }
}
