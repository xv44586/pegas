import type { DecisionContext, Task, TaskLivenessSnapshot, TimelineEvent } from '@pegas/contracts';

export interface WatchdogNoticeViewModel {
  isStalledNotice: boolean;
  reportMode: 'escalate_stalled' | 'ambient_update';
  heading: string;
  title: string;
  detailText: string;
  statusTag: string;
  isStillStalled: boolean;
}

export function describeWatchdogNotice(
  event: TimelineEvent,
  task?: Task,
  liveness?: TaskLivenessSnapshot,
): WatchdogNoticeViewModel {
  const meta = (event.metadata ?? {}) as {
    reportMode?: string;
    decisionContext?: DecisionContext;
    snapshot?: TaskLivenessSnapshot;
  };
  const isStalledNotice = meta.reportMode === 'escalate_stalled' || meta.snapshot?.health === 'stalled' || event.content.includes('疑似卡死');
  const title = meta.snapshot?.taskTitle || task?.title || '后台任务';
  const detailText = meta.decisionContext?.background || event.content;
  const isStillStalled = Boolean(
    task && task.status === 'running' && (!event.runId || task.activeRunId === event.runId) && liveness?.health === 'stalled',
  );
  const statusTag = isStalledNotice
    ? isStillStalled
      ? '待处理'
      : task?.status === 'completed'
        ? '后续已完成'
        : task?.status === 'running'
          ? '已恢复活跃'
          : '历史告警'
    : '长耗时巡检';

  return {
    isStalledNotice,
    reportMode: isStalledNotice ? 'escalate_stalled' : 'ambient_update',
    heading: isStalledNotice ? 'Watchdog 疑似卡死提醒' : 'Watchdog 巡检进展',
    title,
    detailText,
    statusTag,
    isStillStalled,
  };
}
