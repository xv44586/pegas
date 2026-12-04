import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { RunFeedback } from '../packages/contracts/src/index.js';
import { RunFeedbackBar, selectRunFeedback, type RunFeedbackEntry } from '../web/src/components/studio/RunFeedbackBar.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('react-dom/server');

function feedback(runId: string, rating: RunFeedback['rating'], updatedAt: string): RunFeedback {
  return {
    runId, rating, updatedAt, createdAt: updatedAt, taskId: 'task-feedback', eventId: null,
    reasons: rating === 'down' ? ['wrong_tool'] : [], note: rating === 'down' ? 'Earlier feedback' : '',
    executorId: null, workerProfile: null, routerTrace: null, contextSnapshotPath: null,
  };
}

describe('execution feedback display state', () => {
  const early = '2026-12-04T00:00:00.000Z';
  const late = '2026-12-04T01:00:00.000Z';

  it('isolates feedback and pending saves when switching versions and restores the saved version', () => {
    const saved = feedback('run-first', 'down', early);
    const entries = new Map<string, RunFeedbackEntry>([['run-first', { feedback: saved, status: 'saving' }]]);
    expect(selectRunFeedback(entries, 'run-first', null)).toEqual({ feedback: saved, status: 'saving' });
    expect(selectRunFeedback(entries, 'run-second', saved)).toEqual({ feedback: null, status: 'idle' });
    expect(selectRunFeedback(entries, 'run-first', null).feedback).toBe(saved);
  });

  it('accepts asynchronously loaded feedback for the current run and keeps the most recent timestamp', () => {
    const oldFeedback = feedback('run-first', 'down', early);
    const newFeedback = feedback('run-first', 'up', late);
    const entries = new Map<string, RunFeedbackEntry>([['run-first', { feedback: newFeedback, status: 'saved' }]]);
    expect(selectRunFeedback(new Map(), 'run-first', oldFeedback).feedback).toBe(oldFeedback);
    expect(selectRunFeedback(entries, 'run-first', oldFeedback).feedback).toBe(newFeedback);
    expect(selectRunFeedback(entries, 'run-first', { ...oldFeedback, updatedAt: '2026-12-04T02:00:00.000Z' }).feedback?.rating)
      .toBe('down');
  });

  it('does not render another run’s rating and keeps an accessible save status in the feedback editor', () => {
    const markup = renderToStaticMarkup(createElement(RunFeedbackBar, {
      runId: 'run-second',
      initialFeedback: feedback('run-first', 'down', early),
    }));
    expect(markup).not.toContain('aria-pressed="true"');
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-expanded="false"');
  });
});
