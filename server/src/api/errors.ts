export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(code: string, message: string, details?: unknown): AppError {
  return new AppError(400, code, message, details);
}

export function unauthorized(code = 'UNAUTHORIZED', message = 'Authentication required'): AppError {
  return new AppError(401, code, message);
}

export function forbidden(code = 'FORBIDDEN', message = 'You do not have permission to perform this action'): AppError {
  return new AppError(403, code, message);
}

export function notFound(code = 'NOT_FOUND', message = 'Resource not found'): AppError {
  return new AppError(404, code, message);
}

export function conflict(code: string, message: string, details?: unknown): AppError {
  return new AppError(409, code, message, details);
}

export function payloadTooLarge(
  code = 'FILE_TOO_LARGE',
  message = 'Uploaded file exceeds the maximum allowed size of 10 MB',
): AppError {
  return new AppError(413, code, message);
}

export function unprocessableEntity(code: string, message: string, details?: unknown): AppError {
  return new AppError(422, code, message, details);
}

export function tooManyRequests(
  code = 'RATE_LIMIT_EXCEEDED',
  message = 'Rate limit exceeded. Please retry later.',
  details?: unknown,
): AppError {
  return new AppError(429, code, message, details);
}
