import { telegramTaskAccountKey } from '../../channels/telegram/account.js';
import type { TransactionManager } from '../db.js';

export interface TelegramHistoryScope {
  ownerId: number;
  account: string;
}

export interface CompletedTaskSummary {
  id: string;
  title: string;
  summary: string;
  finishedAt: string | null;
}

export function queryCompletedTaskSummaries(
  tx: TransactionManager, projectId: string, query: string, limit: number, viewer: TelegramHistoryScope | null,
): CompletedTaskSummary[] {
  const messagePrefix = viewer ? `tg:${viewer.ownerId}:${viewer.account}:` : null;
  return tx.db.prepare(`
    SELECT t.id, t.title, r.summary, r.finished_at AS finishedAt
    FROM tasks t
    JOIN runs r ON r.id = t.active_run_id AND r.task_id = t.id AND r.status = 'succeeded' AND r.summary IS NOT NULL
    JOIN timeline_events delivery ON delivery.id = 'delivery:' || r.id AND delivery.task_id = t.id
      AND delivery.run_id = r.id AND delivery.kind = 'delivery_card'
    WHERE t.project_id = :projectId AND t.status = 'completed' AND t.ui_archived_at IS NULL
      AND (instr(lower(t.title), lower(:query)) > 0 OR instr(lower(r.summary), lower(:query)) > 0)
      AND (:messagePrefix IS NULL OR (
        NOT EXISTS (
          SELECT 1 FROM kv_state binding
          WHERE binding.key = :bindingPrefix || t.id AND binding.value_json <> :account
        )
        AND NOT EXISTS (
          SELECT 1 FROM timeline_events origin
          WHERE origin.task_id = t.id AND origin.kind = 'user_message' AND origin.source_channel = 'telegram'
            AND (origin.external_message_id IS NULL
              OR substr(origin.external_message_id, 1, length(:messagePrefix)) <> :messagePrefix
              OR substr(origin.external_message_id, length(:messagePrefix) + 1, 1) NOT GLOB '[1-9]'
              OR substr(origin.external_message_id, length(:messagePrefix) + 1) GLOB '*[^0-9]*')
        )
      ))
    ORDER BY t.updated_at DESC, t.id DESC LIMIT :limit
  `).all({
    projectId, query, limit, messagePrefix, bindingPrefix: telegramTaskAccountKey(''), account: JSON.stringify(viewer?.account ?? ''),
  }) as unknown as CompletedTaskSummary[];
}
