import type { ExecutorHandle } from './adapter.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';

export interface RunFlight {
  taskId: string;
  runId: string;
  starting?: Promise<void>;
  handle?: ExecutorHandle;
  consuming?: Promise<void>;
  stopping?: Promise<void>;
  stopConfirmed?: boolean;
  releaseOnConfirmation?: () => void;
}

export type InterruptedRun = { taskId: string; runId: string; pgid?: number };

export class RunFlights {
  readonly #live = new Map<string, RunFlight>();
  readonly #frozen = new Map<string, RunFlight>();
  readonly #taskGates = new Map<string, Promise<void>>();

  async withTaskGate<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#taskGates.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    const chain = previous.then(() => next);
    this.#taskGates.set(taskId, chain);
    await previous;
    try { return await fn(); }
    finally {
      release();
      if (this.#taskGates.get(taskId) === chain) this.#taskGates.delete(taskId);
    }
  }

  start(taskId: string, runId: string, launch: (flight: RunFlight) => Promise<void>) {
    const flight: RunFlight = { taskId, runId };
    this.#live.set(runId, flight);
    const starting = launch(flight);
    flight.starting = starting;
    const remove = () => { if (this.#live.get(runId) === flight && !flight.releaseOnConfirmation) this.#live.delete(runId); };
    void starting.then(() => flight.consuming).then(remove, remove);
    return starting;
  }

  freeze(cancelled: Set<string>): InterruptedRun[] {
    for (const flight of this.#live.values()) {
      this.#frozen.set(flight.runId, flight);
      cancelled.add(flight.runId);
    }
    return [...this.#frozen.values()].map(({ taskId, runId, handle }) => ({ taskId, runId, pgid: handle?.pgid ?? undefined }));
  }

  holds(runId: string) { return this.#frozen.has(runId); }

  waitForLaunch(runId: string) {
    return this.#live.get(runId)?.starting;
  }

  async finishConsumption(runId: string, unconfirmed: boolean, bridge: LocalBridgeServer | undefined, release: () => void) {
    const flight = this.#live.get(runId);
    if (unconfirmed && flight && !flight.stopConfirmed) {
      flight.releaseOnConfirmation = release;
      bridge?.revokeCapability(runId);
      return;
    }
    await bridge?.stopExternalMcp(runId);
    release();
  }

  confirmStopped(runId: string) {
    const flight = this.#live.get(runId);
    if (!flight) return;
    flight.stopConfirmed = true;
    if (!flight.releaseOnConfirmation) return;
    const release = flight.releaseOnConfirmation;
    flight.releaseOnConfirmation = undefined;
    this.#live.delete(runId);
    release();
  }

  stopFlight(flight: RunFlight, stop: (handle: ExecutorHandle, runId: string) => Promise<void>) {
    if (!flight.handle) return;
    const ongoing = flight.stopping ?? stop(flight.handle, flight.runId);
    flight.stopping = ongoing;
    return ongoing;
  }

  async settle(stop: (handle: ExecutorHandle, runId: string) => Promise<void>) {
    const results = await Promise.allSettled([...this.#frozen.values()].map(async flight => {
      await this.stopFlight(flight, stop);
      await flight.starting;
      await this.stopFlight(flight, stop);
      await flight.consuming;
    }));
    if (results.some(result => result.status === 'rejected')) throw new Error('One or more Worker processes could not be confirmed stopped.');
  }

  release(releaseSlot: (taskId: string, runId: string) => void) {
    for (const { taskId, runId } of this.#frozen.values()) {
      this.confirmStopped(runId);
      releaseSlot(taskId, runId);
    }
    this.#frozen.clear();
  }
}
