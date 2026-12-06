import type { BriefingService, DailyBriefing } from '../domain/briefing-service.js';
import type { MemoryService } from '../domain/memory-service.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { nextCronRun, nextDailyRun, normalizeScheduleInstant } from './schedule-time.js';
import { ReminderScheduleKind } from '@pegas/contracts';

type DueSchedule = ReturnType<OpsRepository['listDueSchedules']>[number];

export class SingleProcessScheduler {
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ops: OpsRepository,
    private readonly briefing: BriefingService,
    private readonly enqueueBriefing: (report: DailyBriefing, occurrenceId: string) => void,
    private readonly alwaysOn?: AlwaysOnRepository,
    private readonly memoryService?: MemoryService,
    private readonly watchdog?: TaskWatchdog,
    private readonly onDispatch?: () => void,
  ) {}

  private runTick(): void {
    void this.tick().catch((err: unknown) => console.error('[pegas-scheduler] tick failed:', err));
  }

  start(pollIntervalMs = 30_000): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.runTick(), pollIntervalMs);
    this.#timer.unref();
    this.runTick();
  }

  async tick(nowIso = new Date().toISOString()): Promise<number> {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) throw new Error('Invalid scheduler time.');
    const now = new Date(nowMs).toISOString();
    try {
      this.memoryService?.sweepExpiredAndRefresh(now);
    } catch (err) {
      console.error('[pegas-scheduler] memory expiry sweep failed:', err);
    }
    try {
      this.watchdog?.probeAll(nowMs);
    } catch (err) {
      console.error('[pegas-scheduler] task watchdog probe failed:', err);
    }

    const executed = this.ops.inTransaction(() => {
      let count = 0;
      for (const item of this.ops.listDueSchedules(now)) {
        try {
          const ran = this.ops.inTransaction(() => this.#dispatch(item, now));
          if (ran > 0 && item.kind === 'daily_briefing') this.ops.resetScheduleFailures(item.id);
          count += ran;
        } catch (err) {
          const res = this.ops.recordScheduleFailure(item.id, err instanceof Error ? err.message : String(err));
          console.error(`[pegas-scheduler] schedule ${item.id} failed (${res.consecutiveFailures}/3${res.tripped ? ', auto-paused' : ''}):`, err);
        }
      }
      return count;
    });
    if (executed > 0) this.onDispatch?.();
    return executed;
  }

  #dispatch(item: DueSchedule, now: string): number {
    type SchedulePayload = { prompt?: unknown; timezone?: unknown; runId?: unknown; reminderTelegramAccount?: unknown; until?: unknown };
    let raw: SchedulePayload | null = null;
    try {
      raw = JSON.parse(item.payloadJson) as SchedulePayload | null;
    } catch {
      console.error(`[pegas-scheduler] invalid JSON payload for ${item.id}; using its title.`);
    }
    if (typeof raw?.until === 'string' && raw.until.trim()) {
      const untilMs = Date.parse(raw.until);
      if (Number.isFinite(untilMs) && Date.parse(now) > untilMs) {
        this.ops.disableSchedule(item.id, item.lastRunAt);
        return 0;
      }
    }
    const prompt = typeof raw?.prompt === 'string' && raw.prompt.trim() ? raw.prompt : item.title;
    const timezone = typeof raw?.timezone === 'string' ? raw.timezone : 'UTC';
    const configuredInstant = normalizeScheduleInstant(item.cronOrRunAt);
    const recordedInstant = normalizeScheduleInstant(item.nextRunAt);
    const oneShot = item.kind === 'follow_up' || (item.kind !== 'daily_briefing' && configuredInstant !== null);
    let scheduledFor: string;
    let nextRunAt: string | null;
    try {
      // Old reminder rows put a cron expression directly into next_run_at.
      scheduledFor = recordedInstant
        ?? (oneShot
          ? configuredInstant ?? new Date(item.nextRunAt).toISOString()
          : nextCronRun(item.cronOrRunAt, item.lastRunAt ?? item.createdAt, timezone));
      if (Date.parse(scheduledFor) > Date.parse(now)) {
        this.ops.initializeScheduleRun(item.id, scheduledFor);
        return 0;
      }
      nextRunAt = oneShot
        ? null
        : configuredInstant !== null
          ? nextDailyRun(scheduledFor, now)
          : nextCronRun(item.cronOrRunAt, now, timezone);
    } catch (err) {
      this.ops.disableSchedule(item.id, item.lastRunAt);
      console.error(`[pegas-scheduler] disabled invalid schedule ${item.id}:`, err);
      return 0;
    }

    // Old ISO reminders used to advance by a day. Once already fired, retire the old row.
    if (oneShot && item.lastRunAt) {
      this.ops.disableSchedule(item.id, item.lastRunAt);
      return 0;
    }

    // Keep a pre-upgrade occurrence's original key if its ISO value used an offset.
    const occurrenceStamp = recordedInstant === null ? scheduledFor : item.nextRunAt;
    const occurrenceId = `timer:${item.id}:${occurrenceStamp}`;
    if (item.kind === 'daily_briefing') {
      this.enqueueBriefing(this.briefing.buildDailyBriefing(), occurrenceId);
    } else if (item.kind === ReminderScheduleKind) {
      if (!this.alwaysOn) throw new Error('Reminder Outbox is unavailable.');
      const account = typeof raw?.reminderTelegramAccount === 'string' ? raw.reminderTelegramAccount : undefined;
      this.alwaysOn.enqueueOutbox({
        targetChannel: account ? 'all' : 'web', priority: 'normal', kind: 'followup_nudge', taskId: item.taskId,
        runId: typeof raw?.runId === 'string' ? raw.runId : null, timelineEventId: null, dedupeKey: occurrenceId,
        summaryText: item.title, payload: { markdown: item.title, actions: [], reminderTelegramAccount: account },
      });
    } else {
      if (!this.alwaysOn) throw new Error('Event Inbox is unavailable.');
      this.alwaysOn.enqueueInbox({
        sourceChannel: 'scheduler',
        eventType: 'timer_fired',
        batchKey: `schedule:${item.id}`,
        taskId: item.taskId,
        dedupeKey: occurrenceId,
        payload: {
          kind: 'timer_fired',
          scheduleId: item.id,
          timerKind: item.kind === 'follow_up' ? 'follow_up' : 'schedule',
          projectId: item.projectId,
          prompt,
          scheduledFor,
        },
      });
    }

    if (nextRunAt === null) this.ops.disableSchedule(item.id, now);
    else this.ops.markScheduleRun(item.id, now, nextRunAt);
    return 1;
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
