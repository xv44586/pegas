import React, { useState } from 'react';
import { BellRing, Check, ExternalLink } from 'lucide-react';
import type { OutboxMessageRecord, Task } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';
import { PegasAvatar } from '../PegasAvatar.js';

export interface OutboxRemindersCardProps {
  items: OutboxMessageRecord[];
  tasks: Task[];
  onOpenTask: (task: Task) => void;
  onRefreshInbox: () => void;
}

export const OutboxRemindersCard: React.FC<OutboxRemindersCardProps> = ({
  items,
  tasks,
  onOpenTask,
  onRefreshInbox,
}) => {
  const [busyId, setBusyId] = useState<string | null>(null);
  const unread = items.filter((it) => !it.readAt && !it.archivedAt);
  if (unread.length === 0) return null;
  const visible = unread.slice(0, 6);

  const markRead = async (id: string) => {
    setBusyId(id);
    try {
      await pegasApi.updateInboxState('read', [id]);
      onRefreshInbox();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      className="studio-card p-3.5 space-y-2"
      aria-label="到期提醒与未读通知"
      data-testid="outbox-reminders-card"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <PegasAvatar size={20} />
          <BellRing size={14} style={{ color: 'var(--warn)' }} className="shrink-0" />
          <span className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>
            到期提醒与通知（{unread.length}）
          </span>
        </div>
        {unread.length > 1 && (
          <button
            type="button"
            disabled={busyId === '__all__'}
            onClick={async () => {
              setBusyId('__all__');
              try {
                await pegasApi.updateInboxState('read', visible.map((it) => it.id));
                onRefreshInbox();
              } finally {
                setBusyId(null);
              }
            }}
            className="px-2 py-0.5 rounded-lg hover-soft t-xs disabled:opacity-50"
            style={{ color: 'var(--ink-3)' }}
          >
            {unread.length > visible.length ? `已读当前 ${visible.length} 条` : '全部已读'}
          </button>
        )}
      </div>

      <div className="space-y-1.5">
        {visible.map((item) => {
          const linked = item.taskId ? tasks.find((t) => t.id === item.taskId) : undefined;
          const payload = (item.payload ?? {}) as { title?: string; markdown?: string };
          const text = item.summaryText || payload.title || payload.markdown || '定时提醒已触发';
          return (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] studio-well"
            >
              <div className="min-w-0 flex-1">
                <div className="t-xs font-medium break-words" style={{ color: 'var(--ink)' }}>
                  {text}
                </div>
                <div className="text-[11px] t-num" style={{ color: 'var(--ink-3)' }}>
                  {Number.isFinite(Date.parse(item.createdAt))
                    ? new Date(item.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
                    : ''}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {linked && (
                  <button
                    type="button"
                    onClick={() => onOpenTask(linked)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg hover-soft t-xs"
                    style={{ color: 'var(--brand)' }}
                  >
                    <span>查看</span>
                    <ExternalLink size={11} />
                  </button>
                )}
                <button
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() => void markRead(item.id)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg btn-sec t-xs disabled:opacity-50"
                >
                  <Check size={11} />
                  <span>知道了</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};
