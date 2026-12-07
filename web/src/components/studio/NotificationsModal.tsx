import React, { useState } from 'react';
import { Bell, X } from 'lucide-react';
import type { OutboxMessageRecord, Task } from '@pegas/contracts';
import { DailyBriefingCard } from './DailyBriefingCard.js';
import { OutboxRemindersCard } from './OutboxRemindersCard.js';
import { StudioDialog } from './StudioDialog.js';

export interface NotificationsModalProps {
  open: boolean;
  items: OutboxMessageRecord[];
  tasks: Task[];
  onClose: () => void;
  onOpenTask: (task: Task) => void;
  onRefreshInbox: () => void;
}

export const NotificationsModal: React.FC<NotificationsModalProps> = ({
  open,
  items,
  tasks,
  onClose,
  onOpenTask,
  onRefreshInbox,
}) => {
  const unreadCount = items.filter((it) => !it.readAt && !it.archivedAt).length;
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
          {unreadCount > 0 ? (
            <OutboxRemindersCard
              items={items}
              tasks={tasks}
              onOpenTask={handleOpenTask}
              onRefreshInbox={onRefreshInbox}
            />
          ) : (
            <div className="studio-well px-4 py-3.5 text-center t-xs" style={{ color: 'var(--ink-3)' }}>
              暂无未读到期提醒或通知
            </div>
          )}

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
  tasks: Task[];
  onOpenTask: (task: Task) => void;
  onRefreshInbox: () => void;
}

export const NotificationsBell: React.FC<NotificationsBellProps> = ({
  items,
  tasks,
  onOpenTask,
  onRefreshInbox,
}) => {
  const [open, setOpen] = useState(false);
  const unreadCount = items.filter((it) => !it.readAt && !it.archivedAt).length;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="通知与每日早报"
        aria-label={unreadCount > 0 ? `通知与每日早报（${unreadCount} 条未读）` : '通知与每日早报'}
        className="relative p-1.5 rounded-[10px] hover-soft tr-fast shrink-0"
        style={{ color: 'var(--ink-2)' }}
      >
        <Bell size={16} strokeWidth={1.6} />
        {unreadCount > 0 && (
          <span
            className="absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-1 rounded-full text-[10px] font-semibold flex items-center justify-center t-num"
            style={{ background: 'var(--warn)', color: '#fff' }}
          >
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>
      {open && (
        <NotificationsModal
          open={open}
          items={items}
          tasks={tasks}
          onClose={() => setOpen(false)}
          onOpenTask={onOpenTask}
          onRefreshInbox={onRefreshInbox}
        />
      )}
    </>
  );
};
