import type { ServerResponse } from 'node:http';
import type { Task } from '@pegas/contracts';
import type { RouterTrace } from '../domain/router-service.js';
import type { ServerDeps } from './server.js';

export async function handleRunningTaskContinue(params: {
  deps: ServerDeps;
  res: ServerResponse;
  target: Task;
  subAction: string;
  instruction: string;
  finalTrace: RouterTrace;
  recordContinue: (derived?: Task, extraMeta?: Record<string, unknown>) => string;
}): Promise<void> {
  const { deps, res, target, subAction, instruction, finalTrace, recordContinue } = params;

  if (subAction === 'supersede_and_rerun' && deps.runManager) {
    const originEventId = recordContinue(undefined, {
      followUpMode: 'supersede',
      followUpStatus: 'queued',
      followUpInstruction: instruction,
      queuedForAfterRunId: target.activeRunId,
    });
    const rerun = await deps.runManager.supersedeAndRerun(target.id, instruction, [originEventId]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      route: 'task', continued: true, followUpMode: 'supersede',
      task: rerun?.task ?? deps.tasks.getTask(target.id), reply: null, originEventId, routerTrace: finalTrace,
    }));
    return;
  }

  if (subAction === 'append_running') {
    const originEventId = recordContinue(undefined, {
      followUpMode: 'append',
      followUpStatus: 'queued',
      followUpInstruction: instruction,
      queuedForAfterRunId: target.activeRunId,
    });
    deps.sse.broadcast({ type: 'timeline_updated', eventId: originEventId, taskId: target.id });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      route: 'task', continued: true, followUpMode: 'append', queued: true,
      task: deps.tasks.getTask(target.id), reply: null, originEventId, routerTrace: finalTrace,
    }));
    return;
  }

  const originEventId = recordContinue(undefined, {
    followUpMode: 'steer',
    followUpStatus: 'steered',
    followUpInstruction: instruction,
    queuedForAfterRunId: target.activeRunId,
  });
  await deps.runManager?.steer(target.id, instruction);
  deps.sse.broadcast({ type: 'timeline_updated', eventId: originEventId, taskId: target.id });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    route: 'task', continued: true, followUpMode: 'steer',
    task: deps.tasks.getTask(target.id), reply: null, originEventId, routerTrace: finalTrace,
  }));
}
