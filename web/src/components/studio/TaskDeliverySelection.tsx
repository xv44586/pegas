import { useEffect, useState } from 'react';
import { ApiError, pegasApi, type TaskDetailPayload } from '../../api/client.js';
import { hasDiffPreview } from '../../api/task-types.js';
import { InboxDeliveryContent } from './InboxDeliveryContent.js';
import { TurnArtifactDisclosure } from './TurnArtifactDisclosure.js';
import type { ThreadTurn } from './turn-aggregator.js';

type Delivery = Awaited<ReturnType<typeof pegasApi.getTaskDelivery>>;

export function useTaskDelivery(taskId: string, eventId?: string) {
  type Outcome = Delivery | 'missing' | 'unavailable';
  const [result, setResult] = useState<{ taskId: string; eventId: string; value: Outcome } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!eventId) return;
    const controller = new AbortController();
    const finish = (value: Outcome) => {
      if (!controller.signal.aborted) setResult({ taskId, eventId, value });
    };
    pegasApi.getTaskDelivery(taskId, eventId, controller.signal).then((delivery) => {
      finish(delivery.id === eventId && delivery.taskId === taskId ? delivery : 'missing');
    }).catch((error: unknown) => {
      finish(error instanceof ApiError && error.status === 404 ? 'missing' : 'unavailable');
    });
    return () => controller.abort();
  }, [taskId, eventId, attempt]);

  const outcome = result?.taskId === taskId && result.eventId === eventId ? result.value : null;
  return {
    delivery: outcome && typeof outcome === 'object' ? outcome : null,
    error: typeof outcome === 'string' ? outcome : null,
    retry: () => {
      setResult(null);
      setAttempt((value) => value + 1);
    },
  };
}

interface TaskDeliverySelectionProps {
  selection: ReturnType<typeof useTaskDelivery>;
  detail: TaskDetailPayload | null;
  activeRunId: string | null;
  turns: ThreadTurn[];
  onClose: () => void;
}

export function TaskDeliverySelection({ selection, detail, activeRunId, turns, onClose }: TaskDeliverySelectionProps) {
  const { delivery, error, retry } = selection;
  const turn = delivery?.runId && turns.find((item) => item.runs.some((run) => run.id === delivery.runId));
  const artifacts = delivery?.runId
    ? (detail?.artifacts ?? []).filter((artifact) => artifact.runId === delivery.runId
        && (delivery.runId !== activeRunId || !hasDiffPreview(artifact)))
    : [];
  const label = turn ? `第 ${turn.index} 轮交付` : '交付结果';
  const previewEventId = delivery?.runId && delivery.runId === activeRunId
    && delivery.runId === detail?.acceptanceRunId && !delivery.partial ? delivery.id : undefined;

  return (
    <section aria-label={label} className="space-y-3 border-t border-[var(--border)] pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="t-sm font-semibold">{label}{delivery?.partial && ' · 部分结果'}</h2>
        <button type="button" className="btn-sec rounded-lg px-2.5 py-1 t-xs" onClick={onClose}>收起交付</button>
      </div>
      {delivery ? (
        <>
          <InboxDeliveryContent key={previewEventId ?? 'stored-report'} text={delivery.content} eventId={previewEventId} />
          <TurnArtifactDisclosure taskId={delivery.taskId ?? undefined} artifacts={artifacts} />
        </>
      ) : (
        <p role="status" className="t-sm text-[var(--ink-2)]">
          {error === 'missing' ? '这条交付已不可用。' : error === 'unavailable' ? '暂时无法加载这条交付。' : '正在加载交付…'}
        </p>
      )}
      {error === 'unavailable' && (
        <button type="button" className="btn-sec rounded-lg px-2.5 py-1 t-xs" onClick={retry}>重试交付</button>
      )}
    </section>
  );
}
