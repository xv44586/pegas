export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, publicMessage: string) {
    super(publicMessage);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** A delivery error whose message is safe to persist for the user. */
export class OutboxDeliveryError extends Error {}

export class WorkerStopUnconfirmedError extends HttpError {
  constructor() {
    super(409, 'worker_stop_unconfirmed', '尚未确认执行进程退出。此轮暂时保留执行槽，请稍后重试停止。');
  }
}
