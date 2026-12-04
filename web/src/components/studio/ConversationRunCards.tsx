import React from 'react';
import { Activity, AlertTriangle } from 'lucide-react';
import type { Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';
import { useTaskLiveSlice } from '../../api/live-task-store.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import type { ActivityEntry } from './run-activity-grouping.js';
import { cleanTaskTitle, type FeedReplyRef } from './conversation-feed.js';
import { DecisionCard } from './DecisionCard.js';
import { ReplyQuoteBar } from './ReplyQuoteBar.js';
import { RunPlanCard } from './RunPlanCard.js';
import { describeWatchdogNotice } from './watchdog-notice.js';

interface LiveRunCardProps {
  task: Task;
  projectName?: string;
  started: boolean;
  tools?: ToolCallItem[];
  activity?: ActivityEntry[];
  progressEvents?: TimelineEvent[];
  liveDelta?: string;
  liveness?: TaskLivenessSnapshot;
  replyTo?: FeedReplyRef;
  focused?: boolean;
  routingV3?: boolean;
  onJumpToKey?: (targetKey: string) => void;
  onOpenTask: (task: Task) => void;
  onSteerTask?: (task: Task) => void;
  onRefresh: () => void;
}

export const LiveRunCard: React.FC<LiveRunCardProps> = ({
  task,
  projectName,
  started,
  tools: propTools,
  activity: propActivity,
  progressEvents = [],
  liveDelta: propDelta,
  liveness: propLiveness,
  replyTo,
  focused = false,
  routingV3 = false,
  onJumpToKey,
  onOpenTask,
  onSteerTask,
  onRefresh,
}) => {
  const live = useTaskLiveSlice(task.id);
  const tools = propTools ?? live.tools;
  const rawActivity = propActivity ?? live.activity;
  const activity = rawActivity.filter((a) => !task.activeRunId || a.runId === task.activeRunId);
  const liveDelta = propDelta ?? live.liveDelta;
  const liveness = propLiveness ?? live.liveness;
  const openArchive = () => onOpenTask(task);
  const currentLiveness = liveness?.runId === task.activeRunId ? liveness : undefined;
  const displayTitle = cleanTaskTitle(task.title);

  if (!routingV3 && started && currentLiveness?.health === 'stalled') {
    return (
      <div className="space-y-1.5">
        {replyTo && <ReplyQuoteBar replyTo={replyTo} onJumpToKey={onJumpToKey} />}
        <DecisionCard
          badge="Watchdog 告警"
          title={displayTitle}
          meta={`${projectName ?? '独立事项'} · ${task.executorId} · 已静默 ${currentLiveness.lastActivityAgoSec}s`}
          fallbackBackground={`任务已运行 ${Math.floor(currentLiveness.elapsedSec / 60)} 分钟，卡在「${currentLiveness.currentPhase}」，进程${currentLiveness.processAlive ? '存活但无输出' : '已失联'}。`}
          fallbackDecision="请选择如何恢复该后台任务"
          fallbackImpact="可从右侧单事面板查看本次运行和历史审计日志。"
          rawCommand={currentLiveness.tailPreview || undefined}
          actions={[
            { id: 'wait', label: '继续等待 5 分钟', variant: 'secondary', onClick: async () => { await pegasApi.probeTask(task.id); } },
            { id: 'retry', label: '中止并重跑', variant: 'primary', onClick: async () => { await pegasApi.reopenTask(task.id); onRefresh(); } },
            { id: 'builtin', label: 'builtin 兜底', variant: 'secondary', onClick: async () => { await pegasApi.reopenTask(task.id, undefined, 'builtin'); onRefresh(); } },
          ]}
          onOpenArchive={openArchive}
        />
      </div>
    );
  }

  return (
    <RunPlanCard
      task={task}
      routingV3={routingV3}
      projectName={projectName}
      started={started}
      tools={started ? tools.filter((tool) => tool.runId === task.activeRunId) : []}
      activity={started ? activity : []}
      progressEvents={progressEvents}
      liveDelta={started ? liveDelta : undefined}
      liveness={currentLiveness}
      replyTo={replyTo}
      focused={focused}
      onJumpToKey={onJumpToKey}
      onOpenArchive={openArchive}
      onSteer={onSteerTask ? () => onSteerTask(task) : undefined}
      onProbeNow={started ? () => void pegasApi.probeTask(task.id) : undefined}
    />
  );
};

interface RunHistoryCardProps {
  event: TimelineEvent;
  routingV3?: boolean;
  task?: Task;
  replyTo?: FeedReplyRef;
  onJumpToKey?: (targetKey: string) => void;
  onOpenTask: (task: Task) => void;
  onRefresh: () => void;
}

export const RunHistoryCard: React.FC<RunHistoryCardProps> = ({ event, task, routingV3, replyTo, onJumpToKey, onOpenTask, onRefresh }) => {
  const rawTitle = typeof event.metadata.title === 'string' ? event.metadata.title : task?.title ?? '后台任务';
  const title = cleanTaskTitle(rawTitle);
  const executor = typeof event.metadata.executorId === 'string' ? event.metadata.executorId : task?.executorId;
  const openArchive = task ? () => onOpenTask(task) : undefined;
  const openLabel = routingV3 && event.kind === 'run_failed' ? task?.activeRunId === event.runId ? '查看失败详情' : '查看事项' : '完整档案';

  if (!routingV3 && event.kind === 'run_failed' && task?.status === 'failed' && event.runId && task.activeRunId === event.runId) {
    const { runId } = event;
    const retry = async (note?: string, executorId?: string) => {
      try {
        await pegasApi.reopenTask(task.id, note, executorId, runId);
      } finally {
        onRefresh();
      }
    };
    return (
      <div className="space-y-1.5">
        {replyTo && <ReplyQuoteBar replyTo={replyTo} onJumpToKey={onJumpToKey} />}
        <DecisionCard
          badge="需要人工介入"
          title={title}
          meta={executor}
          fallbackBackground={event.content}
          fallbackDecision="补充指令后重跑，或查看失败详情。"
          fallbackImpact="重跑会启动新的 Worker，本次失败记录可在右侧单事面板中查看。"
          notePlaceholder="补充指令（可选）"
          actions={[
            { id: 'retry', label: '重跑', variant: 'primary', onClick: retry },
            ...(executor !== 'builtin' ? [{ id: 'builtin', label: '改用 builtin 重跑', variant: 'secondary' as const, onClick: (note?: string) => retry(note, 'builtin') }] : []),
          ]}
          onOpenArchive={openArchive}
        />
      </div>
    );
  }

  return (
    <article className="studio-card px-4 py-3 flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0 space-y-1">
        <div className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>
          {event.kind === 'run_started' ? event.content : 'Worker 执行失败'} · {title}
        </div>
        {event.kind === 'run_failed' && <p className="t-sm whitespace-pre-wrap break-words" style={{ color: 'var(--ink-2)' }}>{event.content}</p>}
        {executor && <div className="t-sm" style={{ color: 'var(--ink-3)' }}>{executor}</div>}
      </div>
      {openArchive && <button type="button" className="btn-sec px-3 py-1 t-sm" onClick={openArchive} aria-label={`${openLabel} · ${title}`}>
        {openLabel}
      </button>}
    </article>
  );
};

interface WatchdogNoticeCardProps {
  event: TimelineEvent;
  task?: Task;
  liveness?: TaskLivenessSnapshot;
  onOpenTask: (task: Task) => void;
}

export const WatchdogNoticeCard: React.FC<WatchdogNoticeCardProps> = ({ event, task, liveness, onOpenTask }) => {
  const vm = describeWatchdogNotice(event, task, liveness);

  return (
    <article
      className="rounded-[16px] px-4 py-3 flex flex-wrap items-start justify-between gap-3"
      style={
        vm.isStalledNotice
          ? { background: 'var(--warn-soft)', boxShadow: '0 0 0 1px var(--warn-border)' }
          : { background: 'var(--bg-surface)', boxShadow: 'var(--shadow-card)' }
      }
      data-testid="watchdog-notice-card"
      data-report-mode={vm.reportMode}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          {vm.isStalledNotice ? (
            <AlertTriangle size={14} strokeWidth={1.8} style={{ color: 'var(--warn)' }} className="shrink-0" />
          ) : (
            <Activity size={14} strokeWidth={1.8} style={{ color: 'var(--brand)' }} className="shrink-0" />
          )}
          <span className="t-sm font-semibold" style={{ color: vm.isStalledNotice ? 'var(--warn)' : 'var(--ink)' }}>
            {vm.heading}
          </span>
          <span className="t-sm truncate" style={{ color: 'var(--ink)' }}>· {vm.title}</span>
          <span
            className="px-2 py-0.5 rounded-full text-[11px] font-medium"
            style={
              vm.isStillStalled
                ? { background: 'var(--warn)', color: '#fff' }
                : { background: 'var(--bg-surface)', color: 'var(--ink-2)' }
            }
          >
            {vm.statusTag}
          </span>
        </div>
        <p className="t-sm whitespace-pre-wrap break-words" style={{ color: 'var(--ink-2)' }}>
          {vm.detailText}
        </p>
      </div>
      {task && (
        <button
          type="button"
          className="btn-sec px-3 py-1 t-sm shrink-0"
          onClick={() => onOpenTask(task)}
          aria-label={`查看「${vm.title}」的完整档案`}
        >
          完整档案
        </button>
      )}
    </article>
  );
};
