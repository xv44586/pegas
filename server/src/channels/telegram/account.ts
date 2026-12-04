import { createHash } from 'node:crypto';
import { HttpError } from '../../domain/errors.js';
import type { OpsRepository } from '../../storage/repositories/ops-repo.js';

export function telegramAccount(botToken: string, ownerId: number): string {
  return createHash('sha256').update(JSON.stringify([botToken, ownerId])).digest('hex');
}

const photoTaskAccountKey = (taskId: string) => `telegram.photo_task_account.${taskId}`;

export function bindTelegramPhotoTask(ops: OpsRepository, taskId: string, account: string): void {
  const key = photoTaskAccountKey(taskId);
  if (!ops.insertKvIfAbsent(key, account) && ops.getKv(key) !== account) {
    throw new HttpError(409, 'telegram_photo_task_account_changed', '这件事项的手机来源已变更，请新建事项或在桌面继续。');
  }
}

export function canNotifyTelegramPhotoTask(ops: OpsRepository, taskId: string | null, account: string): boolean {
  const bound = taskId && telegramPhotoTaskAccount(ops, taskId);
  return !bound || bound === account;
}

export function telegramPhotoTaskAccount(ops: OpsRepository, taskId: string): string | null {
  return ops.getKv<string>(photoTaskAccountKey(taskId));
}
