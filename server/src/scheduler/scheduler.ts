import type { BriefingService, DailyBriefing } from '../domain/briefing-service.js';
import type { MemoryService } from '../domain/memory-service.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';

export class SingleProcessScheduler {
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ops: OpsRepository,
    private readonly briefing: BriefingService,
    private readonly onBriefing: (report: DailyBriefing) => Promise<void>,
    private readonly alwaysOn?: AlwaysOnRepository,
    private readonly memoryService?: MemoryService,
    private readonly watchdog?: TaskWatchdog,
  ) {}

  start(pollIntervalMs = 30_000): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    this.#timer.unref();
  }

  async tick(nowIso = new Date().toISOString()): Promise<number> {
    const nowMs = Number.isFinite(Date.parse(nowIso)) ? Date.parse(nowIso) : Date.now();
    if (this.memoryService) {
      try {
        this.memoryService.sweepExpiredAndRefresh(nowIso);
      } catch (err) {
        console.error('[pegas-scheduler] memory expiry sweep failed:', err);
      }
    }
    if (this.watchdog) {
      try {
        this.watchdog.probeAll(nowMs);
      } catch (err) {
        console.error('[pegas-scheduler] task watchdog probe failed:', err);
      }
    }
    const nextDayIso = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
    const due = this.ops.listDueSchedules(nowIso);
    let executed = 0;

    const parsePayload = (raw: string): { prompt?: string } => {
      try {
        const v = JSON.parse(raw || '{}');
        return v && typeof v === 'object' ? (v as { prompt?: string }) : {};
      } catch {
        return {};
      }
    };

    for (const item of due) {
      if (item.dispatchMode === 'off') continue;
      try {
        if (item.dispatchMode === 'observe') {
          const payload = parsePayload(item.payloadJson);
          this.ops.recordObserveAudit({
            sourceKind: 'schedule',
            sourceId: item.id,
            decision: 'would accept',
            summary: `[observe] Schedule "${item.title}" (${item.kind}) matched — would accept without creating Task`,
            detail: {
              scheduleId: item.id,
              kind: item.kind,
              projectId: item.projectId,
              prompt: payload.prompt ?? item.title,
              scheduledFor: item.nextRunAt,
            },
          });
          if (item.kind === 'follow_up') {
            this.ops.disableSchedule(item.id, nowIso);
          } else {
            this.ops.markScheduleRun(item.id, nowIso, nextDayIso);
          }
          continue;
        }
        executed += 1;
        if (item.kind === 'daily_briefing') {
          const report = this.briefing.buildDailyBriefing();
          await this.onBriefing(report);
          this.ops.markScheduleRun(item.id, nowIso, nextDayIso);
        } else if (item.kind === 'follow_up') {
          const payload = parsePayload(item.payloadJson);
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
          const payload = parsePayload(item.payloadJson);
          this.alwaysOn?.enqueueInbox({
            sourceChannel: 'scheduler',
            eventType: 'timer_fired',
            batchKey: `schedule:${item.id}`,
            dedupeKey: `timer:${item.id}:${item.nextRunAt}`,
            payload: {
              kind: 'timer_fired',
              scheduleId: item.id,
              timerKind: 'schedule',
              prompt: payload.prompt ?? item.title,
              scheduledFor: item.nextRunAt,
            },
          });
          this.ops.markScheduleRun(item.id, nowIso, nextDayIso);
        }
      } catch {
        // Isolate malformed or failing schedule so remaining schedules continue
      }
    }
    return executed;
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}
