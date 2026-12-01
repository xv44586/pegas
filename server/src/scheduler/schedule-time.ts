import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

const timestamp = z.string().datetime({ offset: true });
const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const localTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const dayMs = 24 * 60 * 60 * 1000;

export function normalizeScheduleInstant(value: string): string | null {
  // Older reminder rows were compared against UTC strings, including dates without an explicit offset.
  const iso = dateOnly.test(value) ? `${value}T00:00:00Z` : localTimestamp.test(value) ? `${value}Z` : value;
  if (!timestamp.safeParse(iso).success) return null;
  const instant = new Date(iso);
  return Number.isFinite(instant.getTime()) ? instant.toISOString() : null;
}

export function nextCronRun(expression: string, after: string, timezone = 'UTC'): string {
  const fields = expression.trim().split(/\s+/);
  if (!expression.startsWith('@') && fields.length !== 5 && fields.length !== 6) {
    throw new Error('Expected an ISO date or date-time, or a 5- or 6-field cron expression.');
  }
  // Validate the zone even when the expression happens to parse without evaluating a local date.
  new Intl.DateTimeFormat('en', { timeZone: timezone });
  return CronExpressionParser.parse(expression, {
    currentDate: new Date(after), tz: timezone, hashSeed: expression,
  }).next().toDate().toISOString();
}

export function nextDailyRun(scheduledFor: string, now: string): string {
  const start = Date.parse(scheduledFor);
  const days = Math.floor((Date.parse(now) - start) / dayMs) + 1;
  return new Date(start + days * dayMs).toISOString();
}
