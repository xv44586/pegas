import type { Task } from '@pegas/contracts';
import { HttpError } from '../../domain/errors.js';
import type { TransactionManager } from '../db.js';
import { listPendingFollowUpRows } from './task-followup-repo.js';
import { mapTask } from './task-timeline-queries.js';

export function assertTaskUnaccepted(task: Pick<Task, 'mergedAt'> | null): void {
  if (task?.mergedAt) throw new HttpError(409, 'task_already_accepted', '该事项已验收。发送新的执行要求可创建后续事项。');
}

export function successfulDeliveryRunId(tx: TransactionManager, task: Pick<Task, 'id' | 'status' | 'activeRunId'>): string | null {
  if (task.status !== 'completed' || !task.activeRunId) return null;
  const current = tx.db.prepare(`
    SELECT id FROM runs WHERE id = ? AND task_id = ? AND status = 'succeeded'
    AND EXISTS (SELECT 1 FROM timeline_events WHERE id = ? AND task_id = ? AND run_id = runs.id AND kind = 'delivery_card')
  `).get(task.activeRunId, task.id, `delivery:${task.activeRunId}`, task.id);
  return current ? task.activeRunId : null;
}

export function acceptCurrentDelivery(tx: TransactionManager, taskId: string, expectedRunId: string): { acceptedAt: string; changed: boolean } {
  return tx.run(() => {
    const row = tx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown> | undefined;
    if (!row) throw new HttpError(404, 'not_found', '找不到对应事项。');
    const task = mapTask(row);
    if (task.activeRunId !== expectedRunId) throw new HttpError(409, 'run_changed', '交付轮次已变化。请刷新后审阅当前交付。');
    if (successfulDeliveryRunId(tx, task) !== expectedRunId) {
      throw new HttpError(409, 'delivery_not_ready', '当前轮次还没有可验收的成功交付。');
    }
    if (task.mergedAt) return { acceptedAt: task.mergedAt, changed: false };
    if (listPendingFollowUpRows(tx, taskId).some((event) => event.metadata.v3SteerStatus !== 'accepted')) {
      throw new HttpError(409, 'pending_followup', '还有指令等待执行。请查看后续交付，或在主对话取消排队指令。');
    }
    const acceptedAt = new Date().toISOString();
    tx.db.prepare('UPDATE tasks SET merged_at = ?, updated_at = ? WHERE id = ?').run(acceptedAt, acceptedAt, taskId);
    return { acceptedAt, changed: true };
  });
}
