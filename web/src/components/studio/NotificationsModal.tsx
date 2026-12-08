import React, { useState } from 'react';
import { Bell, ExternalLink, ShieldAlert, X } from 'lucide-react';
import type { OutboxMessageRecord, Task } from '@pegas/contracts';
import type { PendingApprovalItem } from '../../api/client.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { DailyBriefingCard } from './DailyBriefingCard.js';
import { OutboxRemindersCard } from './OutboxRemindersCard.js';
import { StudioDialog } from './StudioDialog.js';

export interface NotificationsModalProps {
  open: boolean;
  items: OutboxMessageRecord[];
  approvals?: PendingApprovalItem[];
  tasks: Task[];
  onClose: () => void;
  onOpenTask: (task: Task) => void;
  onRefreshInbox: () => void;
}

export const NotificationsModal: React.FC<NotificationsModalProps> = ({
  open,
  items,
  approvals = [],
  tasks,
  onClose,
  onOpenTask,
  onRefreshInbox,
}) => {
  const unreadCount = items.filter((it) => !it.readAt && !it.archivedAt).length;
  const approvalTaskIds = new Set(approvals.map((a) => a.taskId));
  const clarifyingTasks = tasks.filter((t) => t.status === 'clarifying' && !approvalTaskIds.has(t.id));
  const pendingCount = approvals.length + clarifyingTasks.length;
  const handleOpenTask = (task: Task) => {
    onClose();
    onOpenTask(task);
  };

  return (
    <StudioDialog
      open={open}
      onClose={onClose}
      ariaLabel="通知与每日早报"
      maxWidthClass="w-[min(640px,calc(100vw-24px))]"
    >
      <div className="flex flex-col max-h-[min(640px,calc(100dvh-40px))]">
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Bell size={16} strokeWidth={1.6} style={{ color: 'var(--ink-2)' }} />
            <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>
              通知与每日早报
            </span>
          </div>
          <form method="dialog">
            <button
              type="submit"
              aria-label="关闭通知面板"
              className="p-1.5 rounded-full hover-soft"
              style={{ color: 'var(--ink-2)' }}
            >
              <X size={16} strokeWidth={1.6} />
            </button>
          </form>
        </div>

        <div className="flex-1 overflow-y-auto clean-scroll p-5 space-y-4">
          {pendingCount > 0 && (
            <section className="studio-card p-3.5 space-y-2" aria-label="待你处理" data-testid="pending-actions-section">
              <div className="flex items-center gap-2">
                <ShieldAlert size={14} strokeWidth={1.7} style={{ color: 'var(--warn)' }} className="shrink-0" />
                <span className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>
                  待你处理（{pendingCount}）
                </span>
              </div>
              <div className="space-y-1.5">
                {approvals.map((a) => {
                  const linked = tasks.find((t) => t.id === a.taskId);
                  const title = linked ? cleanTaskTitle(linked.title) : a.actionKind;
                  return (
                    <div key={a.id} className="flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] studio-well">
                      <div className="min-w-0 flex-1">
                        <div className="t-xs font-semibold truncate" style={{ color: 'var(--ink)' }}>{title}</div>
                        <div className="t-xs truncate" style={{ color: 'var(--ink-2)' }}>{a.decisionContext?.decision || a.summary}</div>
                      </div>
                      {linked && (
                        <button
                          type="button"
                          onClick={() => handleOpenTask(linked)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg btn-sec t-xs shrink-0"
                          style={{ color: 'var(--brand)' }}
                        >
                          <span>去处理</span>
                          <ExternalLink size={11} />
                        </button>
                      )}
                    </div>
                  );
                })}
                {clarifyingTasks.map((t) => (
                  <div key={t.id} className="flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] studio-well">
                    <div className="min-w-0 flex-1">
                      <div className="t-xs font-semibold truncate" style={{ color: 'var(--ink)' }}>{cleanTaskTitle(t.title)}</div>
                      <div className="t-xs truncate" style={{ color: 'var(--ink-2)' }}>等待你答复澄清</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleOpenTask(t)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg btn-sec t-xs shrink-0"
                      style={{ color: 'var(--brand)' }}
                    >
                      <span>去答复</span>
                      <ExternalLink size={11} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {unreadCount > 0 ? (
            <OutboxRemindersCard
              items={items}
              tasks={tasks}
              onOpenTask={handleOpenTask}
              onRefreshInbox={onRefreshInbox}
            />
          ) : pendingCount === 0 ? (
            <div className="studio-well px-4 py-3.5 text-center t-xs" style={{ color: 'var(--ink-3)' }}>
              暂无待处理审批或未读通知
            </div>
          ) : null}

          <DailyBriefingCard
            onOpenTask={handleOpenTask}
            dismissible={false}
            defaultExpanded
            showEmptyState
          />
        </div>
      </div>
    </StudioDialog>
  );
};

export interface NotificationsBellProps {
  items: OutboxMessageRecord[];
  approvals?: PendingApprovalItem[];
  tasks: Task[];
  onOpenTask: (task: Task) => void;
  onRefreshInbox: () => void;
}

export const NotificationsBell: React.FC<NotificationsBellProps> = ({
  items,
  approvals = [],
  tasks,
  onOpenTask,
  onRefreshInbox,
}) => {
  const [open, setOpen] = useState(false);
  const unreadCount = items.filter((it) => !it.readAt && !it.archivedAt).length;
  const approvalTaskIds = new Set(approvals.map((a) => a.taskId));
  const clarifyingCount = tasks.filter((t) => t.status === 'clarifying' && !approvalTaskIds.has(t.id)).length;
  const totalBadge = approvals.length + clarifyingCount + unreadCount;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="通知与每日早报"
        aria-label={totalBadge > 0 ? `通知与每日早报（${totalBadge} 项待处理或未读）` : '通知与每日早报'}
        className="relative p-1.5 rounded-[10px] hover-soft tr-fast shrink-0"
        style={{ color: 'var(--ink-2)' }}
      >
        <Bell size={16} strokeWidth={1.6} />
        {totalBadge > 0 && (
          <span
            className="absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-1 rounded-full text-[10px] font-semibold flex items-center justify-center t-num"
            style={{ background: 'var(--warn)', color: '#fff' }}
          >
            {totalBadge > 9 ? '9+' : totalBadge}
          </span>
        )}
      </button>
      {open && (
        <NotificationsModal
          open={open}
          items={items}
          approvals={approvals}
          tasks={tasks}
          onClose={() => setOpen(false)}
          onOpenTask={onOpenTask}
          onRefreshInbox={onRefreshInbox}
        />
      )}
    </>
  );
};
