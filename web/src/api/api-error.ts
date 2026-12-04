export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  override readonly cause?: unknown;

  constructor(status: number, message: string, opts?: { code?: string; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ApiError';
    this.status = status;
    this.code = opts?.code;
    this.cause = opts?.cause;
  }
}
