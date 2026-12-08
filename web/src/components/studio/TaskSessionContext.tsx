import { SessionContextActions } from './SessionContextActions.js';
import React, { useEffect, useRef, useState } from 'react';
import type { Project, Task } from '@pegas/contracts';
import { pegasApi, type TaskDetailPayload } from '../../api/client.js';
import { RightDrawerContextTab } from './RightDrawerContextTab.js';

export function TaskSessionContext({ task, project, open, onToggle }: {
  task: Task; project?: Project; open: boolean; onToggle: (value: boolean) => void;
}) {
  const element = useRef<HTMLDetailsElement>(null);
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const close = () => {
    if (!element.current) return;
    element.current.open = false;
    element.current.querySelector('summary')?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    setError(false);
    pegasApi.getTaskDetail(task.id, ctrl.signal).then(next => {
      if (ctrl.signal.aborted) return;
      if (next.task.id !== task.id || next.task.activeRunId !== task.activeRunId) { setDetail(null); setError(true); return; }
      setDetail(next);
    }).catch(() => { if (!ctrl.signal.aborted) setError(true); });
    return () => ctrl.abort();
  }, [open, task.id, task.activeRunId, task.updatedAt, attempt]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (element.current && !element.current.contains(e.target as Node)) element.current.open = false;
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { e.preventDefault(); close(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape, true); };
  }, [open]);
  const tokens = detail?.contextSnapshot?.tokenBreakdown;
  const delivery = detail?.events.findLast(e => e.kind === 'delivery_card' && e.runId === task.activeRunId);
  const usage = delivery?.metadata.usageReceipt as { cacheHitRatio?: number } | undefined;
  const cache = usage?.cacheHitRatio;
  return <details ref={element} open={open} className="relative shrink-0 mx-4" onToggle={e => onToggle(e.currentTarget.open)}>
    <summary className="w-fit cursor-pointer py-1 t-xs">Context 与详情{tokens && (' · ' + tokens.total.toLocaleString()
      + (tokens.windowSize ? ' / ' + tokens.windowSize.toLocaleString() : '') + ' tok')}{typeof cache === 'number' && cache >= 0 && cache <= 1 && (' · 缓存 ' + Math.round(cache * 100) + '%')} ↑</summary>
    {open && <div className="absolute z-10 bottom-full inset-x-0 max-h-[55dvh] overflow-y-auto studio-card p-3">
      <button type="button" className="float-right btn-sec px-2 t-xs" aria-label="关闭 Context" onClick={close}>关闭</button>
      {detail?.task.activeRunId === task.activeRunId && task.activeRunId && <SessionContextActions key={task.activeRunId} task={task.id} run={task.activeRunId} high={Boolean(tokens?.compactAtTokens && tokens.total >= tokens.compactAtTokens)} />}
      {error ? <button onClick={() => setAttempt(n => n + 1)}>加载 Context 失败，重试</button>
        : detail ? <RightDrawerContextTab task={task} project={project} detail={detail} /> : <span role="status">读取本轮 Context…</span>}
    </div>}
  </details>;
}
