import { RememberProjectCheck } from './ProjectCheckRules.js';
import React, { useContext, useState } from 'react';
import { deriveTaskUiState, ReminderApprovalPrefix, ReminderDraftSchema, type Task, type TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { EmergencyContext } from '../../hooks/useEmergencyStatus.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { useApprovalAction } from './useApprovalAction.js';
import { PendingRecovery } from './PendingRecovery.js';
import { TaskUiIndicator } from './TaskUiIndicator.js';

export function quickDecisionText(approval?: PendingApprovalItem) {
  if (!approval?.payloadDigest || approval.approvalLockMissing || approval.taintSource) return null;
  if (approval.operationTool !== undefined && !(approval.operationTool === 'run_command' && approval.id.startsWith('run-command:'))) return null;
  if (approval.id.startsWith('mcp-write:') || approval.id.startsWith('workspace-edit:') || approval.id.startsWith('project-command:') || approval.actionKind === 'budget_override') return null;
  if (approval.id.startsWith('run-command:') && approval.actionKind === 'system_change') {
    try {
      const payload = JSON.parse(approval.payloadPreview);
      if (payload.tool === 'run_command' && typeof payload.command === 'string' && typeof payload.cwd === 'string'
        && !/[\r\n]/.test(payload.command + payload.cwd) && payload.command.length + payload.cwd.length <= 160)
        return payload.cwd + ' · ' + payload.command;
    } catch { return null; }
    return null;
  }
  if (approval.id.startsWith(ReminderApprovalPrefix)) {
    try {
      const draft = ReminderDraftSchema.parse(JSON.parse(approval.payloadPreview));
      const destination = draft.channel === 'telegram' ? 'Telegram ' + draft.recipient.ownerId : draft.channel === 'task' ? '后台事项' : '收件箱';
      return new Date(draft.at).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' }) + ' · ' + destination + ' · ' + draft.text;
    } catch { return null; }
  }
  return approval.actionKind === 'human_intervention' ? approval.summary : null;
}

function PendingDecision({ approval, onRefresh }: { approval: PendingApprovalItem; onRefresh: () => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const { resolve, submittingId, notice } = useApprovalAction(onRefresh);
  const text = quickDecisionText(approval);
  if (!text) return null;
  const submit = (decision: 'approved' | 'rejected') => void resolve(approval.id, decision,
    { payloadDigest: approval.payloadDigest, note: decision === 'rejected' ? note.trim() || undefined : undefined });
  return <>
    <span className="min-w-0 break-all" title={text}>{text}</span>
    {rejecting && <input autoFocus value={note} aria-label="拒绝备注" placeholder="拒绝备注（可选）" onChange={e => setNote(e.target.value)} />}
    <button type="button" className="btn-sec shrink-0 px-2" disabled={!!submittingId} onClick={() => rejecting ? setRejecting(false) : submit('approved')}>{rejecting ? '取消' : '批准'}</button>
    <button type="button" className="shrink-0" disabled={!!submittingId} onClick={() => rejecting ? submit('rejected') : setRejecting(true)}>{rejecting ? '确认拒绝' : '拒绝…'}</button>
    {notice && <span role="status">{notice}</span>}
  </>;
}

export function PendingTaskBar({ tasks, livenessByTask, approvals, selectedId, onSelect, onOpenTask, onRefresh }: {
  tasks: Task[]; livenessByTask: Record<string, TaskLivenessSnapshot>; approvals: PendingApprovalItem[];
  selectedId: string | null; onSelect: (id: string) => void; onOpenTask: (task: Task) => void; onRefresh: () => void;
}) {
  const [probe, setProbe] = useState<{ run: string; message: string } | null>(null);
  const emergency = useContext(EmergencyContext);
  const pending = tasks.map(task => ({ task, projection: deriveTaskUiState(task, { emergency, liveness: livenessByTask[task.id] }) }))
    .filter(item => item.projection.state === 'blocked');
  const i = Math.max(0, pending.findIndex(item => item.task.id === selectedId));
  const entry = pending[i];
  if (!entry) return null;
  const { task, projection } = entry;
  const approval = task.status === 'waiting_approval' && task.activeRunId
    ? approvals.find(a => a.taskId === task.id && a.runId === task.activeRunId) : undefined;
  const page = (delta: number) => onSelect(pending[(i + delta + pending.length) % pending.length]!.task.id);
  return <section id="pending-task-bar" tabIndex={-1} aria-label="待处理" className="mx-3 mb-1 flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl border t-xs" style={{ borderColor: 'var(--border)' }}>
    <TaskUiIndicator projection={projection} /><span>{cleanTaskTitle(task.title)} · {projection.description}</span>
    {(approval?.taintSource || approval?.id.startsWith('mcp-write:')) && <strong className="text-[var(--warn)]">外部操作需核对</strong>}
    {projection.reason === 'stalled' && task.activeRunId && <>
      <span>已静默 {Math.floor((livenessByTask[task.id]?.lastActivityAgoSec ?? 0) / 60)} 分钟</span>
      <button type="button" onClick={async () => {
        const run = task.activeRunId!;
        try { await pegasApi.probeTask(task.id); setProbe({ run, message: '已请求重新巡检' }); }
        catch { setProbe({ run, message: '巡检未确认，可重试' }); }
      }}>继续等待</button>
      {probe?.run === task.activeRunId && <span role="status">{probe.message}</span>}
    </>}
    {approval?.ruleScope && <RememberProjectCheck key={approval.id + approval.ruleScope.digest + approval.payloadDigest} approval={approval} onRefresh={onRefresh} />}
    {approval && <PendingDecision key={approval.id + approval.payloadDigest} approval={approval} onRefresh={onRefresh} />}
    {(projection.reason === 'clarification' || projection.reason === 'failure') && <PendingRecovery
      key={JSON.stringify([task.id, task.activeRunId, task.updatedAt])} task={task} onRefresh={onRefresh} />}
    <button type="button" className="underline" onClick={() => onOpenTask(task)}>{approval?.id.startsWith('workspace-edit:') ? '去右侧核对 Diff →' : projection.reason === 'budget' ? '去右侧决定 →' : '详情 →'}</button>
    {pending.length > 1 && <div className="ml-auto flex gap-2 items-center">
      <button type="button" aria-label="上一个待处理" onClick={() => page(-1)}>‹</button>
      <span>{i + 1} / {pending.length}</span>
      <button type="button" aria-label="下一个待处理" onClick={() => page(1)}>›</button>
    </div>}
  </section>;
}
