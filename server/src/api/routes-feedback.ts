import type { IncomingMessage, ServerResponse } from 'node:http';
import { RunFeedbackRatingSchema, SubmitRunFeedbackInputSchema } from '@pegas/contracts';
import type { FeedbackRepository } from '../storage/repositories/feedback-repo.js';

export interface FeedbackRouteDeps {
  feedbackRepo: FeedbackRepository;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
}

export async function tryHandleFeedbackRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: FeedbackRouteDeps,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  const path = url.pathname;

  // POST /v1/runs/:id/feedback (supports real runId and synthetic evt:<eventId>)
  const runFeedbackMatch = /^\/v1\/runs\/([^/]+)\/feedback$/.exec(path);
  if (method === 'POST' && runFeedbackMatch?.[1]) {
    const runId = safeDecodeUriSegment(runFeedbackMatch[1]);
    if (!runId) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'validation_error', message: 'Invalid run id.' }));
      return true;
    }

    const raw = await deps.readJson(req);
    const parsed = SubmitRunFeedbackInputSchema.safeParse(raw);
    if (!parsed.success) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'validation_error',
          message: parsed.error.issues[0]?.message ?? 'Invalid feedback payload.',
        }),
      );
      return true;
    }

    const feedback = deps.feedbackRepo.upsert({
      runId,
      rating: parsed.data.rating,
      reasons: parsed.data.reasons,
      note: parsed.data.note,
      taskId: parsed.data.taskId,
      eventId: parsed.data.eventId,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, feedback }));
    return true;
  }

  // GET /v1/ops/feedback?rating=up|down&taskId=...&limit=...&since=...
  if (method === 'GET' && path === '/v1/ops/feedback') {
    const rawRating = url.searchParams.get('rating');
    let rating: 'up' | 'down' | undefined;
    if (rawRating !== null && rawRating !== '') {
      const parsedRating = RunFeedbackRatingSchema.safeParse(rawRating);
      if (!parsedRating.success) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'validation_error', message: "rating must be 'up' or 'down'." }));
        return true;
      }
      rating = parsedRating.data;
    }

    const rawTaskId = url.searchParams.get('taskId')?.trim();
    const rawSince = url.searchParams.get('since')?.trim();
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number(rawLimit) : undefined;
    const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined;

    const result = deps.feedbackRepo.list({
      rating,
      taskId: rawTaskId || undefined,
      limit,
      sinceIso: rawSince || undefined,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
    return true;
  }

  // GET /v1/tasks/:id/feedback
  const taskFeedbackMatch = /^\/v1\/tasks\/([^/]+)\/feedback$/.exec(path);
  if (method === 'GET' && taskFeedbackMatch?.[1]) {
    const taskId = safeDecodeUriSegment(taskFeedbackMatch[1]);
    if (!taskId) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'validation_error', message: 'Invalid task id.' }));
      return true;
    }
    const items = deps.feedbackRepo.listByTaskId(taskId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items }));
    return true;
  }

  return false;
}

function safeDecodeUriSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    // Reject malformed percent-encoding cleanly with 400
    return null;
  }
}
