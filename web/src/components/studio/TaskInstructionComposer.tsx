import React, { useEffect, useId, useRef, useState } from 'react';
import { ArrowUp, Loader2 } from 'lucide-react';
import { isRetiredTeamCommand, retiredTeamCommandMessage, type Task, type TimelineEvent } from '@pegas/contracts';
import { ApiError, pegasApi } from '../../api/client.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { consumeComposerEnter } from './composer-keyboard.js';

interface TaskInstructionComposerProps {
  task: Task;
  events?: TimelineEvent[];
  routingV3: boolean;
  archived: boolean;
  running: boolean;
  hasApproval: boolean;
  hidden: boolean;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onOpenTask: (taskId: string, snapshot: Task) => void;
  onUnarchive: (taskId: string) => void;
  onRefresh: () => void;
}

const modes = [['append', '本轮完接续'], ['steer', '实时插话'], ['supersede', '中止并重跑']] as const;

export function TaskInstructionComposer({
  task, events, routingV3, archived, running, hasApproval, hidden, textareaRef, onOpenTask, onUnarchive, onRefresh,
}: TaskInstructionComposerProps) {
  const instructionId = useId();
  const [draft, setDraft] = useState('');
  const [steerMode, setSteerMode] = useState<(typeof modes)[number][0]>(routingV3 ? 'steer' : 'append');
  const [sending, setSending] = useState(false);
  const [sendFeedback, setSendFeedback] = useState<string | null>(null);
  const [feedbackOrigin, setFeedbackOrigin] = useState<string | null>(null);
  const [successor, setSuccessor] = useState<Task | null>(null);
  const composing = useRef(false);
  const draftVersion = useRef(0);
  const sendingRequest = useRef(false);
  const pendingRequest = useRef<{ payload: string; id: string; expectedRunId: string | null } | null>(null);

  useEffect(() => {
    if (hidden) composing.current = false;
  }, [hidden]);

  useEffect(() => {
    if (!running) setSendFeedback(previous => previous === '已排队。' ? null : previous);
  }, [running, task.activeRunId, task.status]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sendingRequest.current || composing.current) return;
    if (isRetiredTeamCommand(text)) {
      setFeedbackOrigin(null);
      setSendFeedback(retiredTeamCommandMessage);
      return;
    }
    const sentVersion = draftVersion.current;
    const draftUntouched = () => draftVersion.current === sentVersion;
    const clearSentDraft = () => {
      if (draftUntouched()) setDraft('');
    };
    const handleDestination = (next?: Task | null) => {
      if (next && next.id !== task.id) {
        if (draftUntouched()) onOpenTask(next.id, next);
        else setSuccessor(next);
      } else if (archived) onUnarchive(task.id);
    };
    sendingRequest.current = true;
    setSending(true);
    setSendFeedback(null);
    setFeedbackOrigin(null);
    setSuccessor(null);
    try {
      if (routingV3) {
        const payload = JSON.stringify([task.id, text, steerMode]);
        if (pendingRequest.current?.payload !== payload) {
          pendingRequest.current = { payload, id: crypto.randomUUID(), expectedRunId: task.activeRunId };
        }
        const { id, expectedRunId } = pendingRequest.current;
        const res = await pegasApi.sendMessage(text, 'auto', [], {
          taskId: task.id, clientMessageId: id, deliveryIntent: steerMode, expectedRunId,
        });
        const feedback = res.deliveryState === 'dispatching' ? '正在投递插话。'
          : res.queued ? '已排队。' : res.steerApplied ? '本轮已应用插话。' : res.steerAccepted ? '本轮已接收插话。' : null;
        setSendFeedback(res.reply ?? feedback);
        setFeedbackOrigin(res.approvalRedirectId ?? res.originEventId ?? null);
        handleDestination(res.task);
        pendingRequest.current = null;
        clearSentDraft();
      } else if (running) {
        const res = await pegasApi.steerTask(task.id, text, steerMode, task.activeRunId);
        if (archived) onUnarchive(task.id);
        setSendFeedback(steerMode === 'supersede' ? '已中止当前轮并启动新轮。'
          : res.steered ? '已实时插话补充到当前执行。' : '已排队，将在本轮结束后自动接续。');
        clearSentDraft();
      } else {
        const res = await pegasApi.sendMessage(text, 'auto', [], { taskId: task.id });
        if (res.continued === false && res.reply) setSendFeedback(res.reply);
        else {
          handleDestination(res.task);
          clearSentDraft();
        }
      }
      onRefresh();
    } catch (error) {
      if (error instanceof ApiError && ['route_target_changed', 'run_changed'].includes(error.code ?? '')) pendingRequest.current = null;
      setSendFeedback(error instanceof Error ? error.message : '发送失败，请重试。');
      onRefresh();
    } finally {
      sendingRequest.current = false;
      setSending(false);
    }
  };

  if (hidden) return null;
  const feedback = sendFeedback && !events?.some(event => event.id === feedbackOrigin && (event.metadata.followUpMode || event.metadata.approvalRedirect))
    ? sendFeedback : null;
  const placeholder = hasApproval
    ? routingV3 && task.status === 'waiting_approval' ? '输入新指令，确认后按新方向继续…' : '请先处理当前待决定事项…'
    : running ? '补充说明或排队下一轮指令…'
      : task.mergedAt ? '输入后续事项的执行要求…' : `继续推进「${cleanTaskTitle(task.title)}」…`;
  return <div className="shrink-0 px-4 sm:px-6 pb-4 pt-2 border-t" style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}>
    <div className="max-w-[740px] mx-auto space-y-2">
      {running && <div className="flex items-center gap-1.5 flex-wrap t-xs">
        <span style={{ color: 'var(--ink-3)' }}>跟进方式：</span>
        {modes.map(([mode, label]) => <button key={mode} type="button" onClick={() => setSteerMode(mode)}
          className="px-2.5 py-1 rounded-full tr-fast font-medium"
          style={{ background: mode === steerMode ? 'var(--brand-soft)' : 'var(--bg-soft)',
            color: mode === steerMode ? 'var(--brand)' : 'var(--ink-2)' }}>
          {label}
        </button>)}
      </div>}
      {(feedback || successor) && <div className="t-xs px-1 flex flex-wrap items-center gap-2" style={{ color: 'var(--brand)' }}>
        {feedback && <span role="status">{feedback}</span>}
        {successor && <button type="button" className="font-medium hover:underline"
          onClick={() => onOpenTask(successor.id, successor)}>打开后续事项</button>}
      </div>}
      <form className="rounded-[18px] border px-3.5 py-2.5 flex items-end gap-2 tr-fast focus-within:ring-1 focus-within:ring-[var(--border-strong)]" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
        onSubmit={(event) => { event.preventDefault(); void handleSend(); }}>
        <label htmlFor={instructionId} className="sr-only">{task.mergedAt ? '后续事项的执行要求' : '事项指令'}</label>
        <textarea
          id={instructionId}
          name="instruction"
          ref={textareaRef}
          rows={1}
          value={draft}
          onChange={(event) => { draftVersion.current++; setDraft(event.target.value); }}
          onCompositionStart={() => { draftVersion.current++; composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onBlur={() => { composing.current = false; }}
          onKeyDown={(event) => {
            if (consumeComposerEnter(event, composing.current)) event.currentTarget.form?.requestSubmit();
          }}
          placeholder={placeholder}
          className="flex-1 resize-none bg-transparent t-body max-h-36 clean-scroll outline-none focus:outline-none focus-visible:outline-none"
          style={{ color: 'var(--ink)' }}
        />
        <button type="submit" disabled={sending || !draft.trim()} aria-label="发送"
          className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 tr-fast disabled:opacity-40"
          style={{ background: 'var(--brand)', color: '#FFFFFF' }}>
          {sending ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={15} strokeWidth={2.2} />}
        </button>
      </form>
    </div>
  </div>;
}
