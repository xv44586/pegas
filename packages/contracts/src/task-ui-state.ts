import type { Task } from './domain.js';
import type { TaskLivenessSnapshot } from './watchdog.js';

export interface TaskUiContext {
  liveness?: Pick<TaskLivenessSnapshot, 'taskId' | 'runId' | 'health'> | null;
  emergency?: { phase: 'running' | 'stopping' | 'stop_failed' | 'stopped' } | null;
}

const states = {
  running: ['running', '进行中', '后台执行中', 'details'],
  queued: ['running', '进行中', '等待调度', 'details'],
  quiet: ['running', '进行中', '静默运行', 'details'],
  stalled: ['blocked', '卡住了', '当前运行无响应', 'inspect'],
  paused: ['blocked', '卡住了', '队列已暂停', 'inspect'],
  approval: ['blocked', '卡住了', '等待审批', 'decide'],
  clarification: ['blocked', '卡住了', '等待答复', 'answer'],
  budget: ['blocked', '卡住了', '需要预算决策', 'decide'],
  failure: ['blocked', '卡住了', '运行失败', 'inspect'],
  completed: ['done', '已完成', '本轮已完成', 'details'],
  cancelled: ['done', '已中止', '本轮已中止', 'details'],
  interrupted: ['done', '已中止', '全局急停中断本轮', 'inspect'],
} as const;

export function deriveTaskUiState(task: Pick<Task, 'id' | 'activeRunId' | 'status' | 'interruptedRunId'>, context: TaskUiContext = {}) {
  function reason(): keyof typeof states {
    switch (task.status) {
      case 'running': {
        const live = context.liveness;
        return live && live.taskId === task.id && live.runId === task.activeRunId && live.health !== 'healthy' ? live.health : 'running';
      }
      case 'queued': return context.emergency && context.emergency.phase !== 'running' ? 'paused' : 'queued';
      case 'failed': return task.activeRunId && task.interruptedRunId === task.activeRunId ? 'interrupted' : 'failure';
      case 'waiting_approval': return 'approval';
      case 'waiting_continue': return 'budget';
      case 'clarifying': return 'clarification';
      default: return task.status;
    }
  }
  const key = reason();
  const [state, label, description, action] = states[key];
  return { state, label, reason: key, description, action };
}
