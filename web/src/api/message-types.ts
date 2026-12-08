import type { DeliveryIntent, Task } from '@pegas/contracts';

export interface UploadedAttachment {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  path: string;
}

export interface MessageRoutingOptions {
  planMode?: true;
  taskId?: string;
  replyToTaskId?: string;
  expectedRunId?: string | null;
  clientMessageId?: string;
  deliveryIntent?: DeliveryIntent;
  workspaceDir?: string | null;
}

export interface RoutedMessageReceipt {
  route: 'chat' | 'task';
  reply: string | null;
  task: Task | null;
  continued?: boolean;
  originEventId?: string;
  replyEventId?: string;
  approvalRedirectId?: string;
  queued?: boolean;
  steerAccepted?: boolean;
  steerApplied?: boolean;
  deliveryState?: string;
}
