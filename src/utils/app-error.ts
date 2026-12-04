const DUPLICATE_REQUEST_ID = 'DUPLICATE_REQUEST_ID';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function createDuplicateRequestIdError(requestId: string): AppError {
  return new AppError(409, DUPLICATE_REQUEST_ID, `requestId already exists: ${requestId}`, { requestId });
}

export function isDuplicateRequestIdError(error: unknown): error is AppError {
  return error instanceof AppError && error.code === DUPLICATE_REQUEST_ID;
}
