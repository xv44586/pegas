import React, { useEffect, useState } from 'react';
import { Check, Loader2, ShieldAlert, Square, X } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { BudgetDecisionCard } from './BudgetDecisionCard.js';
import { cleanTaskTitle } from './conversation-feed.js';
import type { CumulativeFileItem } from './turn-aggregator.js';

const STATUS_META: Record<Task['status'], { label: string; color: string; bg: string; owner: string }> = {
  running: { label: '进行中', color: 'var(--brand)', bg: 'var(--brand-soft)', owner: 'Pegas 执行中' },
  queued: { label: '排队中', color: 'var(--brand)', bg: 'var(--brand-soft)', owner: '等待调度' },
  clarifying: { label: '待你补充', color: 'var(--warn)', bg: 'var(--warn-soft)', owner: '等你回复' },
  waiting_approval: { label: '待你拍板', color: 'var(--warn)', bg: 'var(--warn-soft)', owner: '等你审批' },
  waiting_continue: { label: '预算待续', color: 'var(--warn)', bg: 'var(--warn-soft)', owner: '等你确认续跑' },
  completed: { label: '已完成', color: 'var(--ok)', bg: 'var(--ok-soft)', owner: '可继续追问或验收' },
  failed: { label: '执行失败', color: 'var(--danger)', bg: 'var(--danger-soft)', owner: '需你介入或重试' },
  cancelled: { label: '已中止', color: 'var(--ink-3)', bg: 'var(--bg-soft)', owner: '可重新派发' },
};

export interface CumulativeFilesDrawerProps {
  files: CumulativeFileItem[];
  onClose: () => void;
}

export const CumulativeFilesDrawer: React.FC<CumulativeFilesDrawerProps> = ({ files, onClose }) => (
  <div
    className="shrink-0 border-b px-4 sm:px-6 py-3 max-h-56 overflow-y-auto clean-scroll"
    style={{ borderColor: 'var(--border)', background: 'var(--bg-soft)' }}
  >
    <div className="max-w-[740px] mx-auto space-y-2">
      <div className="flex items-center justify-between t-xs" style={{ color: 'var(--ink-3)' }}>
        <span>按各轮捕获的产物与 Diff 汇总（非 Git 分支实时净差）</span>
        <button type="button" onClick={onClose} className="hover:underline">收起</button>
      </div>
      {files.length === 0 ? (
        <div className="t-xs py-1" style={{ color: 'var(--ink-3)' }}>暂无记录到的文件改动或产物。</div>
      ) : (
        <div className="space-y-1">
          {files.map((f) => (
            <div
              key={f.path}
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] t-xs t-mono"
              style={{ background: 'var(--bg-surface)', color: 'var(--ink)' }}
            >
              <span className="truncate">{f.path}</span>
              <span className="flex items-center gap-2 shrink-0 t-num" style={{ color: 'var(--ink-3)' }}>
                {f.add > 0 && <span style={{ color: 'var(--ok)' }}>+{f.add}</span>}
                {f.del > 0 && <span style={{ color: 'var(--danger)' }}>-{f.del}</span>}
                {f.branch && <span>{f.branch}</span>}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  </div>
);

export interface TaskFocusStatusBannerProps {
  task: Task;
  turnCount: number;
  headline: string;
  archived: boolean;
  isRunning: boolean;
  taskApproval: PendingApprovalItem | null;
  onRefresh: () => void;
}

export const TaskFocusStatusBanner: React.FC<TaskFocusStatusBannerProps> = ({
  task,
  turnCount,
  headline,
  archived,
  isRunning,
  taskApproval,
  onRefresh,
}) => {
  const [resolving, setResolving] = useState(false);
  const [approvalFeedback, setApprovalFeedback] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelFeedback, setCancelFeedback] = useState<string | null>(null);
  const statusMeta = STATUS_META[task.status];

  useEffect(() => {
    setApprovalFeedback(null);
  }, [taskApproval?.id]);

  const isBudgetApproval = Boolean(
    taskApproval && taskApproval.actionKind === 'budget_override' && taskApproval.id.startsWith('budget:'),
  );

  const handleCancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    setCancelFeedback(null);
    try {
      await pegasApi.cancelTask(task.id);
      onRefresh();
    } catch (err) {
      setCancelFeedback(err instanceof Error ? err.message : '中止失败，请重试。');
      onRefresh();
    } finally {
      setCancelling(false);
    }
  };

  const handleResolveApproval = async (decision: 'approved' | 'rejected') => {
    if (!taskApproval || resolving) return;
    setResolving(true);
    setApprovalFeedback(null);
    try {
      await pegasApi.resolveApproval(taskApproval.id, decision, undefined, taskApproval.payloadDigest);
      onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/approval_payload_drift/i.test(msg)) {
        setApprovalFeedback('审批内容已发生变化（参数漂移），已刷新最新内容，请重新核对后再决定。');
        onRefresh();
      } else if (/404/.test(msg) || (/409/.test(msg) && !/daily_budget_reached/i.test(msg))) {
        setApprovalFeedback('该审批已在其他终端处理完成，状态已同步。');
        onRefresh();
      } else {
        setApprovalFeedback(msg || '审批提交失败，请重试。');
      }
    } finally {
      setResolving(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Compact 2-Line Task Status Strip (Codex Audit P2) */}
      <div
        className="rounded-[14px] border px-3.5 py-2.5 flex items-start justify-between gap-3"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}
      >
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className="inline-flex items-center px-2 py-0.5 rounded-full t-xs font-semibold"
              style={{ background: statusMeta.bg, color: statusMeta.color }}
            >
              {statusMeta.label}
            </span>
            <span className="t-xs" style={{ color: 'var(--ink-3)' }}>
              {statusMeta.owner} · 共 {turnCount} 轮
            </span>
            {archived && (
              <span className="t-xs px-1.5 py-0.5 rounded" style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
                已归档（仅隐藏活跃栏）
              </span>
            )}
          </div>
          <p className="t-sm line-clamp-2" style={{ color: 'var(--ink-2)' }}>{headline}</p>
          {cancelFeedback && <p className="t-xs" style={{ color: 'var(--danger)' }}>{cancelFeedback}</p>}
        </div>
        {isRunning && (
          <button
            type="button"
            disabled={cancelling}
            onClick={() => void handleCancel()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] btn-sec t-xs shrink-0 disabled:opacity-50"
            style={{ color: 'var(--danger)' }}
          >
            {cancelling ? <Loader2 size={11} className="animate-spin" /> : <Square size={11} strokeWidth={2} />}
            <span>中止</span>
          </button>
        )}
      </div>

      {/* Inline Decision Card when Blocked: reuse BudgetDecisionCard for budget_override */}
      {taskApproval && isBudgetApproval && (
        <BudgetDecisionCard
          approval={taskApproval}
          title={cleanTaskTitle(task.title)}
          onRefresh={onRefresh}
        />
      )}

      {taskApproval && !isBudgetApproval && (
        <div
          className="rounded-[14px] border p-3.5 space-y-2.5"
          style={{ background: 'var(--warn-soft)', borderColor: 'var(--warn-line)' }}
        >
          <div className="flex items-start gap-2">
            <ShieldAlert size={16} strokeWidth={1.9} style={{ color: 'var(--warn)' }} className="shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-1">
              <div className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>{taskApproval.summary}</div>
              {taskApproval.payloadPreview && (
                <pre
                  className="t-xs t-mono whitespace-pre-wrap break-all rounded-[8px] px-2.5 py-1.5"
                  style={{ background: 'var(--bg-surface)', color: 'var(--ink-2)' }}
                >
                  {taskApproval.payloadPreview}
                </pre>
              )}
              <div className="t-xs" style={{ color: 'var(--ink-3)' }}>
                {taskApproval.decisionContext?.impact || '批准后将在当前轮次继续执行；拒绝后本次操作不会执行并暂停当前事项。'}
              </div>
            </div>
          </div>
          {approvalFeedback && (
            <div className="t-xs font-medium" style={{ color: 'var(--warn)' }}>{approvalFeedback}</div>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={resolving}
              onClick={() => void handleResolveApproval('approved')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] t-xs font-semibold text-white tr-fast disabled:opacity-50"
              style={{ background: 'var(--brand)' }}
            >
              {resolving ? <Loader2 size={12} className="animate-spin" /> : <Check size={13} strokeWidth={2.2} />}
              <span>批准执行</span>
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void handleResolveApproval('rejected')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[10px] btn-sec t-xs disabled:opacity-50"
            >
              <X size={13} strokeWidth={2} />
              <span>拒绝</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
