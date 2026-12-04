import { createHash } from 'node:crypto';

export function telegramAccount(botToken: string, ownerId: number): string {
  return createHash('sha256').update(JSON.stringify([botToken, ownerId])).digest('hex');
}
