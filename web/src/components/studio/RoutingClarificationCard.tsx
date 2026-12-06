import React, { useId, useRef, useState } from 'react';
import type { RoutingClarificationChoice, Task, TimelineEvent } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';
import type { RoutedMessageReceipt } from '../../api/message-types.js';

export interface RoutingClarificationState {
  originEventId: string;
  status: 'pending' | 'consumed';
  taskId?: string;
  disposition?: string;
  readbackScope?: string;
}

export function RoutingClarificationCard({ event, state, tasks, projectName, onOpenTask, onRefresh }: {
  event: TimelineEvent; state: RoutingClarificationState; tasks: Task[]; projectName: (id: string | null) => string | undefined;
  onOpenTask: (task: Task) => void; onRefresh: () => void;
}) {
  const labelId = useId();
  const selectId = useId();
  const feedbackId = useId();
  const latestRequest = useRef<{ selection: string; id: string } | null>(null);
  const [choice, setChoice] = useState<{ value: string; runId?: string | null }>({ value: '' });
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<RoutedMessageReceipt | null>(null);
  const [error, setError] = useState('');
  const resolvedTask = result?.task ?? tasks.find((task) => task.id === state.taskId);
  const resolved = state.status === 'consumed' || Boolean(result);
  const readOnly = Boolean(state.readbackScope);
  const activeTasks = tasks.filter((task) => !task.mergedAt && task.status !== 'cancelled');
  const recentDoneTasks = tasks.filter((task) => Boolean(task.mergedAt) || task.status === 'cancelled').slice(0, 5);
  const renderOption = (task: Task) => {
    const project = projectName(task.projectId);
    const sameLabel = tasks.some((other) => other.id !== task.id && other.title === task.title && projectName(other.projectId) === project);
    const label = [task.title, project, !project || sameLabel ? task.id : null].filter(Boolean).join(' · ');
    return <option key={task.id} value={task.id}>{label}</option>;
  };

  const submit = async (form: React.FormEvent<HTMLFormElement>) => {
    form.preventDefault();
    if (sending || !choice.value) return;
    const selection: RoutingClarificationChoice = choice.value === 'new'
      ? { action: 'create_task' }
      : { action: 'continue_task', taskId: choice.value, expectedRunId: choice.runId };
    const key = JSON.stringify(selection);
    if (latestRequest.current?.selection !== key) latestRequest.current = { selection: key, id: crypto.randomUUID() };
    setSending(true);
    setError('');
    try {
      setResult(await pegasApi.answerRoutingClarification(event.id, latestRequest.current.id, selection));
    } catch (err) {
      setError(err instanceof Error ? err.message : '回复发送失败，请重试。');
    } finally {
      setSending(false);
      onRefresh();
    }
  };

  return (
    <div className="studio-card space-y-2.5 p-3.5 max-w-xl">
      <p id={labelId} className="t-body">{event.content}</p>
      {resolved ? (
        <div className="flex flex-wrap items-center gap-2 t-sm">
          <span role="status">{state.disposition || result?.reply || (result?.queued ? '已排队' : result?.steerApplied ? '插话已应用' : result?.steerAccepted ? '已接收插话' : '已处理')}</span>
          {resolvedTask && <button type="button" className="btn-sec px-3 py-1.5" onClick={() => onOpenTask(resolvedTask)}>打开「{resolvedTask.title}」</button>}
        </div>
      ) : event.sourceChannel === 'telegram' ? (
        <p className="t-sm" style={{ color: 'var(--ink-3)' }}>请在 Telegram 回复原消息。</p>
      ) : readOnly && !tasks.length ? (
        <p role="status" className="t-sm">暂无可查询的事项。</p>
      ) : (
        <form method="post" action={`/v1/messages/clarifications/${encodeURIComponent(event.id)}/resolve`} aria-labelledby={labelId} onSubmit={submit} className="space-y-2">
          <label htmlFor={selectId} className="block t-sm">{readOnly ? '要查询的事项' : '原消息的归属'}</label>
          <div className="flex flex-wrap items-center gap-2">
            <select id={selectId} name="selection" required value={choice.value} disabled={sending}
              aria-describedby={error ? feedbackId : undefined} onChange={(e) => {
                const value = e.target.value;
                setChoice({ value, runId: tasks.find((task) => task.id === value)?.activeRunId });
                setError('');
              }} className="btn-sec t-sm max-w-full px-3 py-2">
              <option value="" disabled>请选择</option>
              {!readOnly && <option value="new">新建事项</option>}
              {activeTasks.length > 0 && <optgroup label="活跃 / 待处理事项">{activeTasks.map(renderOption)}</optgroup>}
              {recentDoneTasks.length > 0 && <optgroup label="最近已完结">{recentDoneTasks.map(renderOption)}</optgroup>}
            </select>
            <button type="submit" disabled={sending} className="btn-ink t-sm px-3.5 py-2">{sending ? '提交中…' : readOnly ? '查询事项' : '确认归属'}</button>
          </div>
          {error && <p id={feedbackId} role="status" className="t-sm" style={{ color: 'var(--danger)' }}>{error}</p>}
        </form>
      )}
    </div>
  );
}
