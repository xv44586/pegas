import React, { useEffect, useState } from 'react';
import type { Task } from '@pegas/contracts';
import { pegasApi, type TaskDetailPayload } from '../../api/client.js';
import { WorkerClarificationCard } from './WorkerClarificationCard.js';

export function PendingRecovery({ task, onRefresh }: { task: Task; onRefresh: () => void }) {
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [replyOpen, setReplyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    pegasApi.getTaskFocus(task.id, controller.signal).then(response => {
      if (!controller.signal.aborted && response.task.id === task.id && response.task.activeRunId === task.activeRunId
        && response.task.status === task.status) setDetail(response);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [task.id, task.activeRunId, task.status]);
  const question = detail?.pendingWorkerQuestion;
  if (task.status === 'clarifying' && question && question.runId === task.activeRunId && question.taskId === task.id) {
    return <div className="relative">
      <button type="button" aria-expanded={replyOpen} onClick={() => setReplyOpen(!replyOpen)}>回复并继续</button>
      {replyOpen && <div className="absolute bottom-full z-10 right-0 w-[min(22rem,75vw)] max-h-[55dvh] overflow-auto">
        <WorkerClarificationCard event={question} task={task} onRefresh={onRefresh} />
      </div>}
    </div>;
  }
  if (!task.activeRunId || task.status !== 'failed' || detail?.task.interruptedRunId === task.activeRunId
    || detail?.retryRunId !== task.activeRunId || detail.externalWriteReview || detail.cuaSetup || detail.cuaReview?.reviewed === false) return null;
  const retry = async () => {
    if (busy || !task.activeRunId) return;
    setBusy(true);
    try { await pegasApi.reopenTask(task.id, undefined, undefined, task.activeRunId, { requireRoutedReplay: true }); }
    catch (err) { setNotice(err instanceof Error ? err.message : '重试失败'); }
    finally { setBusy(false); onRefresh(); }
  };
  return <><button type="button" disabled={busy} onClick={() => void retry()}>重试</button>{notice && <span role="status">{notice}</span>}</>;
}
