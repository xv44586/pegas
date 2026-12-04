import type { DeliveryIntent, Task } from '@pegas/contracts';

export interface MessageRoutingOptions {
  taskId?: string;
  replyToTaskId?: string;
  expectedRunId?: string | null;
  clientMessageId?: string;
  deliveryIntent?: DeliveryIntent;
}

export interface RoutedMessageReceipt {
  route: 'chat' | 'task';
  reply: string | null;
  task: Task | null;
  continued?: boolean;
  originEventId?: string;
  replyEventId?: string;
  queued?: boolean;
  steerAccepted?: boolean;
  steerApplied?: boolean;
  deliveryState?: string;
}
