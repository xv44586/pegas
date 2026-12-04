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
