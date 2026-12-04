import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCheck,
  CheckCircle2,
  Inbox,
  Search,
  ShieldAlert,
  Sun,
} from 'lucide-react';
import type { OutboxMessageRecord, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem } from '../api/client.js';
import { InboxDetailPane } from '../components/studio/InboxDetailPane.js';
import {
  buildInboxModel,
  filterInboxThreads,
  formatInboxTime,
  inboxPreview,
  INBOX_KIND_FILTERS,
  outboxKindLabel,
  type InboxActionEntry,
  type InboxKindFilter,
  type InboxOutboxThread,
  type InboxTab,
} from '../components/studio/inbox-model.js';
import { BriefingPage } from './BriefingPage.js';

export interface InboxPageProps {
  approvals: PendingApprovalItem[];
  tasks: Task[];
  livenessByTask: Record<string, TaskLivenessSnapshot>;
  outboxItems: OutboxMessageRecord[];
  initialTab?: InboxTab;
  onOpenTask: (taskId: string, deliveryId?: string) => void;
  onRefresh: () => void;
  onRefreshInbox?: () => void;
}

export const InboxPage: React.FC<InboxPageProps> = ({
  approvals,
  tasks,
  livenessByTask,
  outboxItems,
  initialTab,
  onOpenTask,
  onRefresh,
  onRefreshInbox,
}) => {
  const model = useMemo(
    () => buildInboxModel({ approvals, tasks, livenessByTask, outboxItems }),
    [approvals, tasks, livenessByTask, outboxItems],
  );

  const [tab, setTab] = useState<InboxTab>(() => {
    if (initialTab) return initialTab;
    return model.actionCount > 0 ? 'action' : model.unreadCount > 0 ? 'unread' : 'action';
  });
  const userSwitchedTabRef = useRef(Boolean(initialTab));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [sessionReadIds, setSessionReadIds] = useState<Set<string>>(() => new Set());
  const [kindFilter, setKindFilter] = useState<InboxKindFilter>('all');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Auto-switch from empty 'action' to 'unread' once async inbox data arrives (unless user switched manually).
  useEffect(() => {
    if (!userSwitchedTabRef.current && tab === 'action' && model.actionCount === 0 && model.unreadCount > 0) {
      setTab('unread');
    }
  }, [tab, model.actionCount, model.unreadCount]);

  // Keep threads just marked read during this unread-tab session visible so the detail pane never jumps away.
  const visibleUnreadThreads = useMemo(() => {
    if (sessionReadIds.size === 0) return model.unreadThreads;
    const pinned = model.archiveThreads.filter((t) => sessionReadIds.has(t.id) && !t.isArchived);
    if (pinned.length === 0) return model.unreadThreads;
    const seen = new Set(model.unreadThreads.map((t) => t.id));
    return [...model.unreadThreads, ...pinned.filter((t) => !seen.has(t.id))].sort((a, b) => b.at.localeCompare(a.at));
  }, [model.unreadThreads, model.archiveThreads, sessionReadIds]);

  const filteredArchive = useMemo(
    () => filterInboxThreads(model.archiveThreads, kindFilter, query),
    [model.archiveThreads, kindFilter, query],
  );

  const currentList: Array<InboxActionEntry | InboxOutboxThread> =
    tab === 'action' ? model.actionItems : tab === 'unread' ? visibleUnreadThreads : tab === 'archive' ? filteredArchive : [];

  const activeItem = currentList.find((item) => item.id === selectedId) ?? currentList[0] ?? null;
  const refreshInboxOnly = onRefreshInbox ?? onRefresh;

  const switchTab = (next: InboxTab) => {
    userSwitchedTabRef.current = true;
    setTab(next);
    setSelectedId(null);
    setMobileDetailOpen(false);
    setSessionReadIds(new Set());
    setActionError(null);
  };

  const handleSelectThread = async (thread: InboxOutboxThread) => {
    setSelectedId(thread.id);
    setMobileDetailOpen(true);
    setActionError(null);
    if (thread.unreadIds.length > 0) {
      if (tab === 'unread') {
        setSessionReadIds((prev) => new Set(prev).add(thread.id));
      }
      try {
        await pegasApi.updateInboxState('read', thread.unreadIds);
        refreshInboxOnly();
      } catch {
        // Ignore transient read-sync errors
      }
    }
  };

  const handleThreadAction = async (action: 'read' | 'unread' | 'archive' | 'unarchive', ids: string[]) => {
    if (busy || ids.length === 0) return;
    setBusy(true);
    setActionError(null);
    try {
      await pegasApi.updateInboxState(action, ids);
      if (action === 'archive' && selectedId) {
        setSessionReadIds((prev) => {
          if (!prev.has(selectedId)) return prev;
          const next = new Set(prev);
          next.delete(selectedId);
          return next;
        });
      }
      refreshInboxOnly();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMarkAllRead = async () => {
    if (busy || model.unreadCount === 0) return;
    setBusy(true);
    setActionError(null);
    try {
      await pegasApi.updateInboxState('read_all');
      setSessionReadIds(new Set());
      refreshInboxOnly();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="shrink-0 px-4 sm:px-6 pt-4 pb-3 space-y-3" style={{ borderBottom: '1px solid var(--border)' }}>
        <div className="max-w-[1120px] mx-auto flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="t-heading m-0 flex items-center gap-2" style={{ color: 'var(--ink)' }}>
              <Inbox size={19} strokeWidth={1.7} style={{ color: 'var(--brand)' }} />
              <span>收件箱</span>
            </h1>
            <p className="t-sm m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
              集中处理待拍板事项、未读异步交付、Watchdog 告警与每日简报。
            </p>
          </div>
          {tab === 'unread' && model.unreadCount > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleMarkAllRead()}
              className="btn-sec px-3.5 py-1.5 t-sm font-medium inline-flex items-center gap-1.5"
            >
              <CheckCheck size={14} strokeWidth={1.7} />
              <span>全部标为已读</span>
            </button>
          )}
        </div>

        <div className="max-w-[1120px] mx-auto flex flex-wrap items-center gap-2">
          {(
            [
              { id: 'action' as const, label: '待处理', count: model.actionCount, warn: true },
              { id: 'unread' as const, label: '未读动态', count: model.unreadCount, warn: false },
              { id: 'briefing' as const, label: '每日简报', count: 0, warn: false },
              { id: 'archive' as const, label: '历史归档', count: model.archiveThreads.length, warn: false },
            ]
          ).map((t) => {
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => switchTab(t.id)}
                aria-pressed={active}
                className="px-3.5 py-1.5 rounded-full t-sm font-medium inline-flex items-center gap-1.5 tr-fast"
                style={
                  active
                    ? { background: 'var(--ink)', color: 'var(--bg-surface)' }
                    : { background: 'var(--bg-surface)', color: 'var(--ink-2)', boxShadow: 'var(--shadow-pill)' }
                }
              >
                {t.id === 'briefing' && <Sun size={13} strokeWidth={1.7} />}
                <span>{t.label}</span>
                {t.count > 0 && (
                  <span
                    className="px-1.5 py-0.2 rounded-full text-[11px] t-num font-semibold"
                    style={
                      active
                        ? { background: 'color-mix(in srgb, currentColor 18%, transparent)', color: 'var(--bg-surface)' }
                        : t.warn
                          ? { background: 'var(--warn-soft)', color: 'var(--warn)' }
                          : { background: 'var(--bg-soft)', color: 'var(--ink-2)' }
                    }
                  >
                    {t.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {tab === 'briefing' ? (
        <div className="flex-1 overflow-hidden">
          <BriefingPage tasks={tasks} onOpenTask={(task) => onOpenTask(task.id)} />
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-hidden">
          <div className="h-full max-w-[1120px] mx-auto grid grid-cols-1 md:grid-cols-[340px_minmax(0,1fr)]">
            <section
              className={`h-full min-h-0 overflow-y-auto clean-scroll p-3 space-y-2.5 md:border-r ${mobileDetailOpen ? 'hidden md:block' : 'block'}`}
              style={{ borderColor: 'var(--border)' }}
              aria-label="收件箱列表"
            >
              {tab === 'archive' && (
                <div className="space-y-2 pb-1">
                  <div
                    className="flex items-center gap-2 px-3 py-1.5 rounded-[12px]"
                    style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)' }}
                  >
                    <Search size={14} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} />
                    <input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索历史通知标题或内容…"
                      className="flex-1 bg-transparent outline-none t-sm"
                      style={{ color: 'var(--ink)' }}
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {INBOX_KIND_FILTERS.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setKindFilter(f.id)}
                        className="px-2.5 py-1 rounded-full text-[12px] font-medium tr-fast"
                        style={
                          kindFilter === f.id
                            ? { background: 'var(--brand)', color: '#fff' }
                            : { background: 'var(--bg-surface)', color: 'var(--ink-2)' }
                        }
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {currentList.length === 0 ? (
                <div className="py-12 px-4 text-center space-y-2">
                  <CheckCircle2 size={24} strokeWidth={1.6} className="mx-auto" style={{ color: 'var(--ok)' }} />
                  <div className="t-body font-medium" style={{ color: 'var(--ink)' }}>
                    {tab === 'action' ? '没有待拍板事项' : tab === 'unread' ? '全部已读，收件箱已清空' : '暂无匹配的历史记录'}
                  </div>
                  <div className="t-sm" style={{ color: 'var(--ink-3)' }}>
                    {tab === 'action'
                      ? '后台任务、审批与 Watchdog 巡检一切正常。'
                      : tab === 'unread'
                        ? '新的任务交付、告警或每日简报会自动汇总到这里。'
                        : '尝试切换筛选类型或清空搜索词。'}
                  </div>
                </div>
              ) : tab === 'action' ? (
                model.actionItems.map((item) => {
                  const selected = activeItem?.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setSelectedId(item.id);
                        setMobileDetailOpen(true);
                      }}
                      className="w-full text-left rounded-[14px] p-3 space-y-1 tr-fast"
                      style={
                        selected
                          ? { background: 'var(--warn-soft)', boxShadow: '0 0 0 1px var(--warn-border)' }
                          : { background: 'var(--bg-surface)', boxShadow: 'var(--shadow-card)' }
                      }
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="inline-flex items-center gap-1.5 text-[11px] font-semibold"
                          style={{ color: item.kind === 'failed' ? 'var(--danger)' : 'var(--warn)' }}
                        >
                          {item.kind === 'approval' ? <ShieldAlert size={12} /> : <AlertTriangle size={12} />}
                          {item.kind === 'failed' ? '执行失败' : item.kind === 'stalled' ? '疑似卡死' : item.kind === 'clarifying' ? '待补充说明' : '待你拍板'}
                        </span>
                        <span className="text-[11px] t-num" style={{ color: 'var(--ink-3)' }}>
                          {formatInboxTime(item.at)}
                        </span>
                      </div>
                      <div className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{item.title}</div>
                      <div className="t-sm line-clamp-2" style={{ color: 'var(--ink-2)' }}>{item.subtitle}</div>
                    </button>
                  );
                })
              ) : (
                (currentList as InboxOutboxThread[]).map((thread) => {
                  const selected = activeItem?.id === thread.id;
                  return (
                    <button
                      key={thread.id}
                      type="button"
                      onClick={() => void handleSelectThread(thread)}
                      className="w-full text-left rounded-[14px] p-3 space-y-1 tr-fast"
                      style={
                        selected
                          ? { background: 'var(--bg-surface)', boxShadow: '0 0 0 1.5px var(--brand)' }
                          : { background: 'var(--bg-surface)', boxShadow: 'var(--shadow-card)' }
                      }
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="inline-flex items-center gap-1.5 text-[11px] font-medium"
                          style={{ color: thread.category === 'alert' ? 'var(--warn)' : 'var(--brand)' }}
                        >
                          {thread.hasUnread && (
                            <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: 'var(--brand)' }} />
                          )}
                          <Bell size={11} />
                          {outboxKindLabel(thread.latest.kind)}
                          {thread.messages.length > 1 && ` · ${thread.messages.length} 条`}
                        </span>
                        <span className="text-[11px] t-num" style={{ color: 'var(--ink-3)' }}>
                          {formatInboxTime(thread.at)}
                        </span>
                      </div>
                      <div className="t-sm font-semibold truncate" style={{ color: 'var(--ink)' }}>{thread.title}</div>
                      <div className="t-sm line-clamp-2" style={{ color: 'var(--ink-2)' }}>{inboxPreview(thread.latest)}</div>
                    </button>
                  );
                })
              )}
            </section>

            <section
              className={`h-full min-h-0 min-w-0 overflow-y-auto clean-scroll p-4 sm:p-6 ${mobileDetailOpen ? 'block' : 'hidden md:block'}`}
              aria-label="收件箱详情"
            >
              <InboxDetailPane
                activeItem={activeItem}
                busy={busy}
                actionError={actionError}
                formatTime={formatInboxTime}
                onBack={() => setMobileDetailOpen(false)}
                onThreadAction={(action, ids) => void handleThreadAction(action, ids)}
                onOpenTask={onOpenTask}
                onRefresh={onRefresh}
              />
            </section>
          </div>
        </div>
      )}
    </div>
  );
};
