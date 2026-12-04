import type { EventInboxRecord, OutboxMessageRecord } from '@pegas/contracts';
import { OutboxDeliveryError } from './errors.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';

export interface AlwaysOnRuntimeHandlers {
  onInboxBatch: (batch: EventInboxRecord[]) => Promise<void>;
  onOutboxDeliver: (msg: OutboxMessageRecord) => Promise<{ externalId?: string | null }>;
}

export class AlwaysOnRuntime {
  #timer: ReturnType<typeof setInterval> | null = null;
  #busy = false;
  #wake: ReturnType<typeof setImmediate> | null = null;

  constructor(
    private readonly repo: AlwaysOnRepository,
    private readonly handlers: AlwaysOnRuntimeHandlers,
    private readonly leaseOwner = `pegas-${process.pid}`,
    private readonly pollIntervalMs = 2_000,
  ) {}

  get isBusy(): boolean { return this.#busy; }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      this.wake();
    }, this.pollIntervalMs);
    this.#timer.unref();
    this.wake();
  }

  wake(): void {
    if (this.#wake || !this.#timer) return;
    this.#wake = setImmediate(() => {
      this.#wake = null;
      void this.tick().catch((err: unknown) => console.error('[pegas-inbox] tick failed:', err));
    });
    this.#wake.unref();
  }

  stop(): void {
    if (this.#wake) clearImmediate(this.#wake);
    this.#wake = null;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  async tick(): Promise<{ inboxProcessed: number; outboxSent: number }> {
    if (this.#busy) return { inboxProcessed: 0, outboxSent: 0 };
    this.#busy = true;
    try {
      const inboxProcessed = await this.drainInboxOnce();
      const outboxSent = await this.dispatchOutboxOnce();
      return { inboxProcessed, outboxSent };
    } finally {
      this.#busy = false;
    }
  }

  async drainInboxOnce(): Promise<number> {
    const batch = this.repo.claimInboxBatch(this.leaseOwner, 60_000, 10);
    if (batch.length === 0) return 0;
    let processed = 0;
    for (const item of batch) {
      try {
        await this.handlers.onInboxBatch([item]);
        this.repo.ackInboxEvent(item.id);
        processed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.repo.failInboxEvent(item.id, msg);
      }
    }
    return processed;
  }

  async dispatchOutboxOnce(): Promise<number> {
    const pending = this.repo.listPendingOutbox(20);
    let sent = 0;
    for (const msg of pending) {
      if (!this.repo.isOutboxDeliverable(msg.id)) continue;
      try {
        const res = await this.handlers.onOutboxDeliver(msg);
        if (this.repo.markOutboxSent(msg.id, res.externalId ?? null)) sent += 1;
      } catch (err) {
        const errMsg = err instanceof OutboxDeliveryError ? err.message : 'Outbox delivery failed.';
        this.repo.failOutboxMessage(msg.id, errMsg);
      }
    }
    return sent;
  }
}
