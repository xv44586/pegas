import type { BriefingService, DailyBriefing } from '../domain/briefing-service.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';

export class SingleProcessScheduler {
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ops: OpsRepository,
    private readonly briefing: BriefingService,
    private readonly onBriefing: (report: DailyBriefing) => Promise<void>,
    private readonly alwaysOn?: AlwaysOnRepository,
  ) {}

  start(pollIntervalMs = 30_000): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    this.#timer.unref();
  }

  async tick(nowIso = new Date().toISOString()): Promise<number> {
    const due = this.ops.listDueSchedules(nowIso);
    for (const item of due) {
      if (item.kind === 'daily_briefing') {
        const report = this.briefing.buildDailyBriefing();
        await this.onBriefing(report);
        const nextRun = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        this.ops.markScheduleRun(item.id, nowIso, nextRun);
      } else if (item.kind === 'follow_up') {
        const payload = JSON.parse(item.payloadJson || '{}') as { prompt?: string };
        this.alwaysOn?.enqueueInbox({
          sourceChannel: 'scheduler',
          eventType: 'timer_fired',
          batchKey: `schedule:${item.id}`,
          dedupeKey: `timer:${item.id}:${item.nextRunAt}`,
          payload: {
            kind: 'timer_fired',
            scheduleId: item.id,
            timerKind: 'follow_up',
            prompt: payload.prompt ?? item.title,
            scheduledFor: item.nextRunAt,
          },
        });
        // One-shot follow_up completes after firing once
        this.ops.disableSchedule(item.id, nowIso);
      } else {
        const nextRun = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        this.ops.markScheduleRun(item.id, nowIso, nextRun);
      }
    }
    return due.length;
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}
