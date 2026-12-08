import { useEffect, useMemo, useRef, useState } from 'react';
import { isRetiredTeamCommand, retiredTeamCommandMessage, type Task, type TimelineEvent } from '@pegas/contracts';
import { ApiError, pegasApi, type UploadedAttachment } from '../../api/client.js';
import {
  loadConversationDraft, saveConversationDraft, matchesRefilledMessage, loadPendingMessages,
  rememberPendingMessage, forgetPendingMessage, unknownDelivery, type ComposerRecovery, type PendingMessage,
} from './conversation-send.js';

export function useConversationSend(
  tasks: Task[], timeline: TimelineEvent[], routingV3: boolean, onRefresh: () => void, onSend: () => void,
) {
  const [draft, setDraftState] = useState(loadConversationDraft);
  const [optimistic, setOptimistic] = useState<PendingMessage[]>([]);
  const [composerNotice, setComposerNotice] = useState('');
  const [targetTaskId, setTargetTaskId] = useState<string | null>(null);
  const [steerMode, setSteerMode] = useState<'append' | 'steer' | 'supersede'>('append');
  const composerTurn = useRef(0);
  const [refilled, setRefilled] = useState<{ message: PendingMessage; clearIfUntouched: () => boolean }>();

  const setDraft = (v: string) => {
    setDraftState(v);
    saveConversationDraft(v);
    setComposerNotice('');
  };

  const targetTask = useMemo(
    () => (targetTaskId ? tasks.find((t) => t.id === targetTaskId) ?? null : null),
    [targetTaskId, tasks],
  );

  const savedRequestIds = useMemo(() => new Set(timeline.flatMap((event) =>
    event.kind === 'user_message' && event.sourceChannel === 'web' && typeof event.metadata.clientMessageId === 'string'
      ? [event.metadata.clientMessageId]
      : [],
  )), [timeline]);
  const savedEventIds = useMemo(() => new Set(timeline.map((event) => event.id)), [timeline]);
  const isSaved = (message: PendingMessage) => savedRequestIds.has(message.id)
    || Boolean(message.replyEventId && savedEventIds.has(message.replyEventId));
  const visibleOptimistic = optimistic.filter((message) => !isSaved(message));

  useEffect(() => {
    if (routingV3) setOptimistic((messages) => [
      ...loadPendingMessages().filter((message) => !messages.some((m) => m.id === message.id)),
      ...messages,
    ]);
  }, [routingV3]);

  useEffect(() => {
    if (routingV3) for (const message of loadPendingMessages()) {
      if (savedRequestIds.has(message.id)) forgetPendingMessage(message.id);
    }
    setOptimistic((messages) => {
      const pending = messages.filter((message) => !savedRequestIds.has(message.id)
        && !(message.replyEventId && savedEventIds.has(message.replyEventId)));
      return pending.length === messages.length ? messages : pending;
    });
  }, [routingV3, savedEventIds, savedRequestIds]);

  useEffect(() => {
    if (!refilled || !savedRequestIds.has(refilled.message.id) || !refilled.clearIfUntouched()) return;
    setRefilled(undefined);
    setDraftState('');
    setTargetTaskId(null);
    setComposerNotice('已确认发送。');
  }, [refilled, savedRequestIds]);

  const selectTargetTask = (task: Task) => {
    composerTurn.current++;
    setTargetTaskId((prev) => {
      if (prev !== task.id) setSteerMode(routingV3 ? 'steer' : 'append');
      return task.id;
    });
  };

  const sendOptimistic = async (
    text: string,
    attachments: UploadedAttachment[],
    overrideMode: 'auto' | 'task' = 'auto',
    opts?: { planMode?: true; ignoreTarget?: boolean; explicitTargetId?: string | null; explicitSteerMode?: 'append' | 'steer' | 'supersede'; requestId?: string; expectedRunId?: string | null; workspaceDir?: string | null;
      refill?: (message: PendingMessage) => boolean },
  ) => {
    const resolvedTargetId = opts?.ignoreTarget ? null : (opts?.explicitTargetId !== undefined ? opts.explicitTargetId : targetTaskId);
    const activeTarget = resolvedTargetId ? tasks.find((t) => t.id === resolvedTargetId) ?? null : null;
    const modeToUse = opts?.explicitSteerMode ?? (routingV3 && !resolvedTargetId ? 'steer' : steerMode);
    const expectedRunId = opts?.requestId ? opts.expectedRunId : activeTarget?.activeRunId;
    if (!opts?.ignoreTarget && opts?.explicitTargetId === undefined) setTargetTaskId(null);
    const tempId = opts?.requestId ?? `opt-${crypto.randomUUID()}`;
    const display = text || `已上传 ${attachments.length} 个附件`;
    const message: PendingMessage = { id: tempId, rawText: text, text: display, attachments, targetTaskId: resolvedTargetId,
      expectedRunId, steerMode: modeToUse, overrideMode, planMode: opts?.planMode, workspaceDir: opts?.workspaceDir, status: 'sending' };
    onSend();
    setOptimistic((prev) => [
      ...prev.filter((message) => message.id !== tempId),
      message,
    ]);
    try {
      if (routingV3) {
        rememberPendingMessage(message);
        const receipt = await pegasApi.sendMessage(text, overrideMode, attachments.map(({ id }) => ({ id })), {
          planMode: opts?.planMode, taskId: resolvedTargetId ?? undefined, clientMessageId: tempId, deliveryIntent: modeToUse, expectedRunId,
          ...(opts?.workspaceDir ? { workspaceDir: opts.workspaceDir } : {}),
        }, !resolvedTargetId && overrideMode === 'auto' ? (delta) => {
          setOptimistic((prev) => prev.map((message) => message.id === tempId
            ? { ...message, preview: (message.preview ?? '') + delta }
            : message));
        } : undefined);
        forgetPendingMessage(tempId);
        setOptimistic((prev) => prev.flatMap((message) => message.id !== tempId ? [message]
          : message.preview && receipt.reply && receipt.replyEventId
            ? [{ ...message, preview: receipt.reply, replyEventId: receipt.replyEventId, status: 'saved' as const }]
            : []));
      } else if (activeTarget && activeTarget.status === 'running' && attachments.length === 0) {
        await pegasApi.steerTask(activeTarget.id, text, modeToUse, activeTarget.activeRunId);
      } else if (resolvedTargetId) {
        await pegasApi.sendMessage(text, overrideMode, attachments, { taskId: resolvedTargetId });
      } else {
        await pegasApi.sendMessage(text, overrideMode, attachments, opts?.workspaceDir ? { workspaceDir: opts.workspaceDir } : undefined);
      }
      if (!routingV3) setOptimistic((prev) => prev.filter((m) => m.id !== tempId));
      onRefresh();
    } catch (err) {
      const deliveryUnknown = !(err instanceof ApiError) || err.status >= 500;
      if (routingV3 && !deliveryUnknown) forgetPendingMessage(tempId);
      if (routingV3 && deliveryUnknown && opts?.refill?.(message)) {
        setOptimistic((prev) => prev.filter((m) => m.id !== tempId));
        onRefresh();
        return;
      }
      const retryAsNew = err instanceof ApiError && err.code === 'chat_reply_interrupted';
      const msg = retryAsNew ? '这次回复已中断。重新发送会发起一次新的模型请求。'
        : err instanceof Error ? err.message : String(err);
      setOptimistic((prev) => prev.map((m) => (m.id === tempId ? { ...m, status: 'error', error: msg, retryAsNew } : m)));
      onRefresh();
    }
  };

  const submitDraft = (text: string, attachments: UploadedAttachment[], mode?: 'append', recovery?: ComposerRecovery, workspaceDir?: string | null, planMode?: true) => {
    if (isRetiredTeamCommand(text)) {
      setDraft(recovery?.restore() ?? text);
      setComposerNotice(retiredTeamCommandMessage);
      return;
    }
    const epoch = ++composerTurn.current;
    const intent = mode ?? (routingV3 && !targetTaskId ? 'steer' : steerMode);
    const previous = refilled?.message;
    const replay = previous && previous.planMode === planMode && previous.workspaceDir === workspaceDir && matchesRefilledMessage(previous, text, attachments, targetTaskId, intent) ? previous : undefined;
    if (previous && !replay) setOptimistic((messages) => [...messages, { ...previous, status: 'error', error: unknownDelivery }]);
    setRefilled(undefined);
    void sendOptimistic(text, attachments, planMode ? 'task' : 'auto', {
      planMode,
      explicitSteerMode: intent, requestId: replay?.id, expectedRunId: replay?.expectedRunId, workspaceDir,
      refill: (message) => {
        if (composerTurn.current !== epoch || !recovery) return false;
        const restoredDraft = recovery.restore();
        if (restoredDraft === undefined) return false;
        setRefilled({ message, clearIfUntouched: () => composerTurn.current === epoch && recovery.clearIfUntouched() });
        setDraftState(restoredDraft);
        setTargetTaskId(message.targetTaskId);
        setSteerMode(message.steerMode);
        setComposerNotice('连接中断，内容已回填。再次发送会核对原请求。');
        return true;
      },
    });
  };

  const sendingAny = optimistic.some((m) => m.status === 'sending');

  const retryMessage = (message: PendingMessage) => {
    setOptimistic((prev) => prev.filter((item) => item.id !== message.id));
    if (routingV3 || message.attachments.length > 0) {
      void sendOptimistic(message.rawText, message.attachments, message.overrideMode, {
        planMode: message.planMode, workspaceDir: message.workspaceDir, explicitTargetId: message.targetTaskId, explicitSteerMode: message.steerMode,
        requestId: message.retryAsNew ? undefined : message.id, expectedRunId: message.expectedRunId,
      });
    } else {
      setTargetTaskId(message.targetTaskId);
      setSteerMode(message.targetTaskId ? message.steerMode : 'append');
      setDraft(message.rawText);
    }
  };

  return {
    draft, setDraft, composerNotice, targetTask, steerMode, selectTargetTask, visibleOptimistic, sendingAny,
    updateMode: (mode: PendingMessage['steerMode']) => { composerTurn.current++; setSteerMode(mode); },
    clearTarget: () => { composerTurn.current++; setTargetTaskId(null); },
    submitDraft, retryMessage, convertToTask: (text: string) => void sendOptimistic(text, [], 'task', { ignoreTarget: true }),
  };
}
