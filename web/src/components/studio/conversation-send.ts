import type { DeliveryIntent } from '@pegas/contracts';
import type { UploadedAttachment } from '../../api/client.js';

export interface ComposerRecovery {
  restore: () => string | undefined;
  clearIfUntouched: () => boolean;
}

export interface PendingMessage {
  id: string;
  rawText: string;
  text: string;
  attachments: UploadedAttachment[];
  targetTaskId: string | null;
  expectedRunId?: string | null;
  steerMode: DeliveryIntent;
  planMode?: true;
  workspaceDir?: string | null;
  overrideMode: 'auto' | 'task';
  status: 'sending' | 'saved' | 'error';
  error?: string;
  preview?: string;
  replyEventId?: string;
  retryAsNew?: boolean;
}

export function matchesRefilledMessage(
  message: PendingMessage, text: string, attachments: UploadedAttachment[], target: string | null, intent: DeliveryIntent,
): boolean {
  return message.rawText === text && message.targetTaskId === target && message.steerMode === intent
    && message.attachments.length === attachments.length
    && message.attachments.every((attachment, index) => attachment.id === attachments[index]?.id);
}

const draftKey = 'pegas:conversation-draft:v1';
export function loadConversationDraft(): string {
  try { return localStorage.getItem(draftKey) ?? ''; }
  catch { return ''; }
}

export function saveConversationDraft(value: string): void {
  try {
    if (value) localStorage.setItem(draftKey, value);
    else localStorage.removeItem(draftKey);
  } catch { /* The in-memory draft remains available when storage is disabled. */ }
}

const pendingPrefix = 'pegas:conversation-pending:v1:';
export const unknownDelivery = '连接中断，暂未收到回执。再次发送会核对原请求。';

export function rememberPendingMessage(message: PendingMessage): void {
  try {
    const attachments = message.attachments.map(({ path: _path, ...attachment }) => ({ ...attachment, path: '' }));
    localStorage.setItem(pendingPrefix + message.id, JSON.stringify({ ...message, attachments }));
  } catch { /* The same request remains available in memory. */ }
}

export function forgetPendingMessage(id: string): void {
  try { localStorage.removeItem(pendingPrefix + id); }
  catch { /* Storage may be disabled. */ }
}

export function loadPendingMessages(): PendingMessage[] {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(pendingPrefix)).flatMap((key) => {
      try {
        const message: PendingMessage | null = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (!message || message.id !== key.slice(pendingPrefix.length) || typeof message.rawText !== 'string'
          || !Array.isArray(message.attachments) || !message.attachments.every((item) => typeof item?.id === 'string')) return [];
        return [{ ...message, status: 'error' as const, error: unknownDelivery }];
      } catch { return []; }
    });
  } catch { return []; }
}
