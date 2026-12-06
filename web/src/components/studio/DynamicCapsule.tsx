import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Loader2, ShieldAlert, CheckCircle2, Activity, RefreshCw, Square } from 'lucide-react';
import type { Task, TaskLivenessSnapshot, WorkerSlotStatus } from '@pegas/contracts';
import { pegasApi, type EmergencyStatus, type PendingApprovalItem } from '../../api/client.js';
import { InlineConversationApproval, isBoundOperationApproval } from './ConversationApprovals.js';
import { formatElapsed, healthMeta } from './DotMatrixLoader.js';
import { UNVERIFIED_APPROVAL_NOTICE, useApprovalAction } from './useApprovalAction.js';

export interface DynamicCapsuleProps {
  tasks: Task[];
  approvals: PendingApprovalItem[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  yesterdaySpendUsd: number | null;
  connected: boolean;
  onOpenTask: (task: Task) => void;
  onOpenBudget: (approvalId: string) => void;
  onRefresh: () => void;
}

export const DynamicCapsule: React.FC<DynamicCapsuleProps> = ({
  tasks,
  approvals,
  livenessByTask,
  yesterdaySpendUsd,
  connected,
  onOpenTask,
  onOpenBudget,
  onRefresh,
}) => {
  const [open, setOpen] = useState(false);
  const [slots, setSlots] = useState<WorkerSlotStatus | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [emergency, setEmergency] = useState<EmergencyStatus | null>(null);
  const { submittingId, notice: approvalNotice, setNotice: setApprovalNotice, resolve: resolveApprovalAction } = useApprovalAction(onRefresh);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const approvalTaskIds = new Set(approvals.map((a) => a.taskId));
  const runningTasks = tasks.filter((t) => t.status === 'running' || t.status === 'queued');
  const stalledCount = runningTasks.filter((t) => !approvalTaskIds.has(t.id) && livenessByTask[t.id]?.health === 'stalled').length;
  const failedOrClarifyingCount = tasks.filter((t) => !approvalTaskIds.has(t.id) && (t.status === 'failed' || t.status === 'clarifying')).length;
  const needHumanCount = approvals.length + stalledCount + failedOrClarifyingCount;

  useEffect(() => {
    if (!open && runningTasks.length === 0) return;
    const ctrl = new AbortController();
    pegasApi.getEmergencyStatus(ctrl.signal).then(setEmergency).catch(() => undefined);
    return () => ctrl.abort();
  }, [open, runningTasks.length]);

  useEffect(() => {
    if (!open) { setApprovalNotice(null); return; }
    pegasApi.getWorkerSlots().then((r) => setSlots(r.slots)).catch(() => undefined);
    const onDocClick = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const handleProbe = async (taskId: string) => {
    setProbingId(taskId);
    try {
      await pegasApi.probeTask(taskId);
    } finally {
      setProbingId(null);
    }
  };



  const cuaActive = Boolean(emergency?.cuaOccupied) || emergency?.phase === 'stop_failed';
  const capsuleStyle: React.CSSProperties =
    cuaActive
      ? { background: 'var(--danger-soft)', color: 'var(--danger)', boxShadow: '0 0 0 1px var(--danger), 0 2px 8px rgba(0,0,0,0.08)' }
      : needHumanCount > 0
        ? { background: 'var(--warn-soft)', color: 'var(--warn)', boxShadow: '0 0 0 1px var(--warn-border), 0 2px 8px rgba(0,0,0,0.05)' }
        : { background: 'var(--bg-surface)', color: 'var(--ink-2)', boxShadow: 'var(--shadow-pill)' };

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full t-sm font-medium tr-fast tactile max-w-[320px]"
        style={capsuleStyle}
      >
        {needHumanCount > 0 ? (
          <>
            <ShieldAlert size={14} strokeWidth={1.8} className="shrink-0" />
            <span className="truncate t-num">
              {needHumanCount} 项待你拍板{runningTasks.length > 0 ? ` · ${runningTasks.length} 进行中` : ''}
            </span>
          </>
        ) : runningTasks.length > 0 ? (
          <>
            <Loader2 size={14} strokeWidth={1.8} className="spin-subtle shrink-0" style={{ color: 'var(--brand)' }} />
            <span className="truncate t-num" style={{ color: 'var(--ink)' }}>
              {runningTasks.length} 项后台推进中
            </span>
          </>
        ) : (
          <>
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ background: connected ? 'var(--ok)' : 'var(--warn)' }}
            />
            <span className="truncate t-num">
              {connected ? '运行正常' : '连接恢复中'}
              {yesterdaySpendUsd !== null ? ` · 昨日 $${yesterdaySpendUsd.toFixed(2)}` : ''}
            </span>
          </>
        )}
        <ChevronDown size={14} strokeWidth={1.6} className="shrink-0 opacity-70" />
      </button>

      {open && (
        <div
          className="fixed sm:absolute left-3 right-3 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 top-14 sm:top-full sm:mt-2 sm:w-[440px] max-h-[76vh] overflow-y-auto clean-scroll rounded-[20px] p-4 space-y-3.5 z-40"
          style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-sheet)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Activity size={15} strokeWidth={1.7} style={{ color: 'var(--brand)' }} />
              <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>后台实时生命体征</span>
            </div>
            <span className="t-sm t-num" style={{ color: 'var(--ink-3)' }}>
              {connected ? 'SSE 在线' : '离线重连'}
            </span>
          </div>

          {/* 3 + 1 Concurrency Worker Slot Bar */}
          {slots && (
            <div className="studio-well px-3.5 py-2.5 space-y-1.5">
              <div className="flex items-center justify-between t-sm">
                <span style={{ color: 'var(--ink-2)' }}>并发 Worker 槽位（3 常规 + 1 人类优先）</span>
                <span className="t-num font-medium" style={{ color: 'var(--ink)' }}>
                  {slots.activeRegular}/{slots.maxRegularSlots} 常规 · {slots.activeHumanEmergency}/{slots.humanReservedSlots} 应急
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {Array.from({ length: slots.maxRegularSlots }).map((_, i) => (
                  <div
                    key={`reg-${i}`}
                    className="h-1.5 rounded-full"
                    style={{ background: i < slots.activeRegular ? 'var(--brand)' : 'var(--border-strong)' }}
                  />
                ))}
                <div
                  className="h-1.5 rounded-full"
                  style={{ background: slots.activeHumanEmergency > 0 ? 'var(--warn)' : 'var(--ok-soft)', border: '1px solid var(--ok)' }}
                  title="人类优先预留应急槽"
                />
              </div>
            </div>
          )}

          {/* Pending Human Decisions */}
          {approvals.length > 0 && (
            <div className="space-y-2">
              <div className="t-sm font-semibold" style={{ color: 'var(--warn)' }}>
                待你拍板（{approvals.length}）
              </div>
              {approvalNotice && (
                <div className="t-xs font-medium px-1" style={{ color: 'var(--danger)' }}>
                  {approvalNotice}
                </div>
              )}
              {approvals.map((a) => {
                const linked = tasks.find((t) => t.id === a.taskId);
                if (isBoundOperationApproval(a.id)) {
                  return <InlineConversationApproval key={a.id} approval={a} task={linked} onRefresh={onRefresh}
                    onOpenTask={(task) => { setOpen(false); onOpenTask(task); }} />;
                }
                return (
                  <div key={a.id} className="studio-well p-3 space-y-2">
                    <div className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>
                      {linked?.title ?? a.actionKind}
                    </div>
                    <div className="t-sm whitespace-pre-wrap break-words" style={{ color: 'var(--ink-2)' }}>
                      {a.decisionContext?.decision || a.summary}
                    </div>
                    {(a.decisionContext?.rawDetail || a.payloadPreview) && (
                      <pre
                        className="t-xs t-mono whitespace-pre-wrap break-all rounded-[8px] px-2.5 py-2 max-h-36 overflow-y-auto clean-scroll border"
                        style={{ background: 'var(--bg-surface)', color: 'var(--ink)', borderColor: 'var(--border)' }}
                      >
                        {(a.decisionContext?.rawDetail || a.payloadPreview).trim()}
                      </pre>
                    )}
                    {a.approvalLockMissing && <div className="t-sm">{UNVERIFIED_APPROVAL_NOTICE}</div>}
                    {!a.approvalLockMissing && a.decisionContext?.impact && (
                      <div className="t-sm" style={{ color: 'var(--ink-3)' }}>影响：{a.decisionContext.impact}</div>
                    )}
                    <div className="flex items-center gap-2 pt-0.5">
                      {a.actionKind === 'budget_override' && a.id.startsWith('budget:') ? (
                        <button type="button" className="px-3.5 py-1 btn-ink t-sm font-medium" onClick={() => { setOpen(false); onOpenBudget(a.id); }}>
                          处理待继续
                        </button>
                      ) : <>
                      {!a.approvalLockMissing && (
                        <button
                          type="button"
                          disabled={submittingId === a.id}
                          onClick={() => void resolveApprovalAction(a.id, 'approved', { payloadDigest: a.payloadDigest })}
                          className="px-3.5 py-1 btn-ink t-sm font-medium"
                        >
                          {a.actionKind === 'human_intervention' ? '继续执行' : '批准执行'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={submittingId === a.id}
                        onClick={() => void resolveApprovalAction(a.id, 'rejected', { payloadDigest: a.payloadDigest })}
                        className="px-3.5 py-1 btn-sec t-sm font-medium"
                        style={{ color: 'var(--danger)' }}
                      >
                        {a.actionKind === 'human_intervention' ? '中止任务' : '拒绝'}
                      </button>
                      </>}
                      {linked && (
                        <button
                          type="button"
                          onClick={() => { setOpen(false); onOpenTask(linked); }}
                          className="ml-auto t-sm hover:underline"
                          style={{ color: 'var(--brand)' }}
                        >
                          档案
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Running Tasks Liveness List */}
          <div className="space-y-2">
            <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>
              运行中事项（{runningTasks.length}）
            </div>
            {runningTasks.length === 0 ? (
              <div className="studio-well px-3.5 py-3 flex items-center gap-2 t-sm" style={{ color: 'var(--ink-3)' }}>
                <CheckCircle2 size={15} strokeWidth={1.6} style={{ color: 'var(--ok)' }} />
                <span>当前无活跃后台运行，所有工作槽空闲。</span>
              </div>
            ) : (
              runningTasks.map((t) => {
                const snap = livenessByTask[t.id];
                const hm = healthMeta(snap?.health);
                return (
                  <div key={t.id} className="studio-well p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => { setOpen(false); onOpenTask(t); }}
                        className="t-sm font-semibold truncate hover:underline text-left"
                        style={{ color: 'var(--ink)' }}
                      >
                        {t.title}
                      </button>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="t-sm t-num font-medium" style={{ color: hm.color }}>{hm.label}</span>
                        <button
                          type="button"
                          disabled={stoppingId === t.id}
                          onClick={async () => {
                            setStoppingId(t.id);
                            try { await pegasApi.cancelTask(t.id); onRefresh(); } finally { setStoppingId(null); }
                          }}
                          className="px-2 py-0.5 rounded-md t-xs hover-soft disabled:opacity-50"
                          style={{ color: 'var(--danger)' }}
                        >
                          {stoppingId === t.id ? '停止中' : '停止'}
                        </button>
                        <button
                          type="button"
                          disabled={probingId === t.id}
                          onClick={() => void handleProbe(t.id)}
                          title="立即巡检"
                          className="p-1 rounded-full hover-soft"
                          style={{ color: 'var(--ink-3)' }}
                        >
                          <RefreshCw size={13} strokeWidth={1.6} className={probingId === t.id ? 'spin-subtle' : ''} />
                        </button>
                      </div>
                    </div>
                    <div className="t-sm truncate" style={{ color: 'var(--ink-2)' }}>
                      {snap?.currentPhase || `执行器 ${t.executorId} 正在推进…`}
                    </div>
                    <div className="t-sm t-num" style={{ color: 'var(--ink-3)' }}>
                      {snap ? `已运行 ${formatElapsed(snap.elapsedSec)} · ${snap.lastActivityAgoSec} 秒前有输出` : `执行器 ${t.executorId}`}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          
          {(runningTasks.length > 0 || cuaActive) && (
            <div className="pt-2 border-t flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
              <span className="t-xs" style={{ color: 'var(--ink-3)' }}>
                {cuaActive ? '桌面操控活跃中，可随时全局急停' : '全局急停快捷键 ⌘⇧.'}
              </span>
              <button
                type="button"
                onClick={() => { void pegasApi.emergencyStop().then((st) => { setEmergency(st); onRefresh(); }).catch(() => undefined); }}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg t-xs font-medium"
                style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
              >
                <Square size={11} />
                <span>全部停止</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
