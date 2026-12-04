import { HttpError } from './errors.js';
import type { DeliveryIntent, Task } from '@pegas/contracts';
import { stripTaskReferences } from './router.js';

export function resolveContinueTransition(
  task: Pick<Task, 'status' | 'mergedAt'>,
  delivery: DeliveryIntent,
  options: { hasAttachments: boolean; hasLiveHandle: boolean; changesApprovalDirection?: boolean },
) {
  switch (task.status) {
    case 'waiting_approval':
      return options.changesApprovalDirection ? 'confirm_approval_redirect' : 'reject_paused';
    case 'waiting_continue':
      return 'reject_paused';
    case 'clarifying':
      return 'require_clarification_reply';
    case 'queued':
      return 'append_queued';
    case 'running':
      if (delivery === 'supersede') return 'supersede_rerun';
      if (delivery === 'append' || options.hasAttachments || !options.hasLiveHandle) return 'append_running';
      return 'steer_running';
    case 'completed':
    case 'failed':
    case 'cancelled':
      return task.mergedAt ? 'spawn_derived_task' : 'reopen_in_place';
  }
}

export function changesApprovalDirection(text: string, hasAttachments: boolean): boolean {
  if (hasAttachments) return true;
  const instruction = stripTaskReferences(text).trim().replace(/[。！？!?.,，、\s]+$/gu, '').trim();
  if (!instruction) return false;
  const continuation = instruction.replace(/^(?:好的?|可以|没问题)[，、,\s]+/u, '');
  return !/^(?:(?:请|麻烦你?|可以)?\s*(?:按(?:原|原来的|之前的|既定的)?(?:计划|方案|指令|要求)\s*)?(?:继续(?:做|执行|运行|处理|原任务|这件事|这个任务)?|接着(?:做|处理|执行)|照常继续)(?:吧|了)?|好[的]?|可以|没问题|批准|同意|确认|(?:please\s+)?(?:go ahead|proceed|continue)(?:\s+as planned)?)$/iu.test(continuation);
}

function refersToTitle(topic: string, title: string): boolean {
  if (title.includes(topic)) return true;
  // A short reference can reverse two complete title terms, as in 导出报表 for 库存报表导出.
  for (let split = 2; split <= topic.length - 2; split++) {
    const trailing = topic.slice(split);
    const firstInTitle = title.indexOf(trailing);
    if (firstInTitle >= 0 && title.includes(topic.slice(0, split), firstInTitle + trailing.length)) return true;
  }
  return false;
}

const readbackTime = String.raw`(?:(?:现在|目前|当前|最新|这次|这件事|上一轮|本轮|已交付)的?\s*)?`;
const deliveryObject = '交付(?:物|结果|产物)?|结果|结论|产物|改动|diff';
const readbackRequest = new RegExp(
  String.raw`^(?:给我)?(?:看(?:一下|下|看)?|查看|查(?:一下|下)?|展示|打开|列出|提供|发(?:给)?我|告诉我)?\s*`
    + readbackTime + String.raw`(?:进度|进展|状态|${deliveryObject})(?:在哪(?:里)?|是什么)?(?:吗|呢)?$`, 'iu',
);
const showDelivery = new RegExp(
  String.raw`^(?:把|将)\s*${readbackTime}(?:${deliveryObject})\s*(?:发(?:给)?我|给我看(?:一下|下|看)?|展示给我)(?:吗|呢)?$`, 'iu',
);
const requestDelivery = new RegExp(
  String.raw`^${readbackTime}(?:${deliveryObject})(?:可不可以|可以|能不能|能否|能)?(?:给我看(?:一下|下|看)?|发给我)(?:吗|呢)?$`, 'iu',
);

export const taskReadbackScopes = ['current', 'latest_delivery', 'previous_delivery', 'acceptance'] as const;
export type TaskReadbackScope = typeof taskReadbackScopes[number];

export function taskReadbackScope(text: string, taskTitles: string[] = []): TaskReadbackScope | null {
  const question = stripTaskReferences(text).trim().replace(/^[，、,:：\s]+|[？?。！!\s]+$/gu, '');
  const request = question.replace(/^(?:请问|请|麻烦你?|我想|想|帮我|能不能|能否|能|可以)\s*/u, '')
    .replace(/^(?:(?:今天|昨天|刚才)的?)?(?:已验收的)?/u, '');
  const title = taskTitles.filter((value) => value && request.startsWith(value)).sort((a, b) => b.length - a.length)[0];
  const shortened = /^(?<title>[\p{L}\p{N} _-]{4,48})的(?=(?:最新|上一轮|本轮)?(?:交付|结果|产物|结论|进度|状态))/u.exec(request)?.groups?.title;
  const named = title ?? (shortened && taskTitles.some((candidate) => candidate.startsWith(shortened)) ? shortened : undefined);
  const subject = /^(?<topic>[\p{L}\p{N} _-]{2,48})?(?:[这那]件事|[这那]个任务)/u.exec(request);
  const topic = subject?.groups?.topic;
  const reference = subject && (!topic || taskTitles.some((candidate) => refersToTitle(topic, candidate))) ? subject[0] : '';
  const normalized = request.slice((named ?? reference).length).replace(/^[」，、,:：\s]+|^的/u, '');
  if (/^(?:好[的]?[，、,\s]+)?(?:(?:这次|本轮|当前)(?:的)?交付[，、,\s]*)?(?:我)?(?:确认验收|验收通过|接受(?:这次|本轮|当前)交付)$/u.test(normalized)) return 'acceptance';
  const isReadback = /^(?:(?:现在|当前|目前)的?\s*)?(?:(?:做到|跑到|执行到|进行到)哪(?:里|一步)?|(?:进度|进展)(?:如何|怎么样|是什么)?|什么状态|卡在(?:哪(?:里|一步)?|什么地方))(?:了)?(?:吗|呢)?$/iu.test(normalized)
    || /^(?:(?:现在|当前|目前)\s*)?完成了?(?:吗|呢)$/u.test(normalized)
    || readbackRequest.test(normalized) || showDelivery.test(normalized) || requestDelivery.test(normalized)
    || /^(?:what(?:'s| is) (?:the )?(?:status|progress|result)|how (?:far along|is it going)(?: are we)?|(?:show|give) me (?:the )?(?:status|result|diff|delivery))$/iu.test(question);
  if (!isReadback) return null;
  if (/上一轮/u.test(normalized)) return 'previous_delivery';
  if (!/本轮/u.test(normalized) && /结果|结论|产物|改动|交付|diff|result|delivery/iu.test(normalized)) return 'latest_delivery';
  return 'current';
}

export type TaskTransitionAction = 'reopen' | 'supersede_now' | 'edit' | 'steer' | 'merge';

export const TERMINAL_TASK_STATUSES = new Set<Task['status']>(['completed', 'failed', 'cancelled']);

export function assertTaskTransitionAllowed(task: Pick<Task, 'status'>, action: TaskTransitionAction): void {
  if (action === 'merge') {
    if (!TERMINAL_TASK_STATUSES.has(task.status)) {
      throw new HttpError(409, 'task_not_terminal', `当前任务处于 ${task.status} 状态，仅已结束任务允许合并。`);
    }
    return;
  }
  if (task.status === 'waiting_approval') {
    throw new HttpError(409, 'approval_decision_required', '请先处理该任务的审批卡，再继续运行。');
  }
  if (task.status === 'clarifying') {
    throw new HttpError(409, 'clarification_reply_required', '请从这件事项的澄清卡回复。');
  }
  if (task.status === 'waiting_continue') {
    throw new HttpError(409, 'budget_decision_required', '请先处理待继续卡片上的预算决策。');
  }
}
