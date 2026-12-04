const DUPLICATE_REQUEST_ID = 'DUPLICATE_REQUEST_ID';

export interface ErrorRisk {
  retryable?: boolean;
  failureClass?: 'relay_client' | 'relay_transient' | 'provider_permanent' | 'provider_transient' | 'provider_unknown';
  action?: 'FIX_REQUEST' | 'WAIT_AND_QUERY' | 'RETRY_LATER' | 'PAUSE_AND_POLL' | 'CHECK_PROVIDER';
  retryAfterSeconds?: number;
  data?: Record<string, unknown>;
}

export class AppError extends Error implements ErrorRisk {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  readonly retryable?: ErrorRisk['retryable'];
  readonly failureClass?: ErrorRisk['failureClass'];
  readonly action?: ErrorRisk['action'];
  readonly retryAfterSeconds?: ErrorRisk['retryAfterSeconds'];
  readonly data?: ErrorRisk['data'];

  constructor(statusCode: number, code: string, message: string, details?: unknown, risk: ErrorRisk = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.retryable = risk.retryable;
    this.failureClass = risk.failureClass;
    this.action = risk.action;
    this.retryAfterSeconds = risk.retryAfterSeconds;
    this.data = risk.data;
  }
}

export function toAppError(
  error: unknown,
  overrides: ErrorRisk & Partial<Pick<AppError, 'statusCode' | 'code' | 'message'>> = {},
): AppError {
  const base = error instanceof AppError ? error : undefined;
  return new AppError(
    overrides.statusCode ?? base?.statusCode ?? 500,
    overrides.code ?? base?.code ?? 'INTERNAL_ERROR',
    overrides.message ?? base?.message ?? 'An internal error occurred',
    base?.details,
    { ...base, ...overrides },
  );
}

export function clientError(statusCode: number, code: string, message: string): AppError {
  return new AppError(statusCode, code, message, undefined, {
    retryable: false,
    failureClass: 'relay_client',
    action: 'FIX_REQUEST',
  });
}

export function createDuplicateRequestIdError(requestId: string): AppError {
  return new AppError(409, DUPLICATE_REQUEST_ID, `requestId already exists: ${requestId}`, { requestId });
}

export function isDuplicateRequestIdError(error: unknown): error is AppError {
  return error instanceof AppError && error.code === DUPLICATE_REQUEST_ID;
}
