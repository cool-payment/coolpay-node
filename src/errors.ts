// Error classes. None of them ever holds the secret key or request headers: API errors are built from the
// response only, and connection errors only wrap the runtime's fetch error.

/** Base class of every error thrown by this SDK. */
export class CoolPayError extends Error {
  static {
    this.prototype.name = 'CoolPayError';
  }

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export interface CoolPayApiErrorInit {
  status: number;
  code: string;
  message: string;
  details?: unknown;
  requestId: string | null;
  retryAfter?: number | null;
}

/** The API answered with a non-2xx status (or a 2xx body that is not JSON). */
export class CoolPayApiError extends CoolPayError {
  static {
    this.prototype.name = 'CoolPayApiError';
  }
  /** HTTP status code. */
  readonly status: number;
  /** The stable `errorCode` from the response body, for example `validation` or `amount_mismatch`. */
  readonly code: string;
  /** `details` from the response body, shaped per `code` (for example `{ issues: [...] }` for `validation`). */
  readonly details: unknown;
  /** `X-Request-Id` of the response. Quote it when you contact CoolPay support. */
  readonly requestId: string | null;

  constructor(init: CoolPayApiErrorInit) {
    super(init.message);
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.requestId = init.requestId;
  }
}

/** 401: the secret key is missing, unknown, rotated, or not a secret key. */
export class CoolPayAuthenticationError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayAuthenticationError';
  }
}

/** 403: for example `live_mode_unavailable` or an IP outside the allowlist. */
export class CoolPayPermissionError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayPermissionError';
  }
}

/** 404: the session, transaction, or link does not exist for this key and mode. */
export class CoolPayNotFoundError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayNotFoundError';
  }
}

/** 409: for example the same `Idempotency-Key` is still being processed, or an invalid state. */
export class CoolPayConflictError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayConflictError';
  }
  /** Seconds from `Retry-After`, when the API sent one. */
  readonly retryAfter: number | null;

  constructor(init: CoolPayApiErrorInit) {
    super(init);
    this.retryAfter = init.retryAfter ?? null;
  }
}

/** 410: the resource has ended, for example `checkout_session_closed`. */
export class CoolPayGoneError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayGoneError';
  }
}

/**
 * 422: `validation`, `amount_mismatch`, `payment_method_unavailable`, `pjp_rejected`, and similar. `validation` lists
 * the fields in `details.issues`. `isIdempotencyKeyReused()` tells the refusal of an `Idempotency-Key` that was
 * already used with another body.
 */
export class CoolPayValidationError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayValidationError';
  }

  /**
   * Whether CoolPay refused the request because its `Idempotency-Key` was already used with another body in the last
   * 24 hours. A create with that key can never succeed again: send the request with a new key (for example the next
   * attempt number). CoolPay answers it as `validation` without field issues.
   */
  isIdempotencyKeyReused(): boolean {
    const details = this.details;
    const issues = details !== null && typeof details === 'object' ? (details as { issues?: unknown }).issues : undefined;
    return (
      this.status === 422 &&
      this.code === 'validation' &&
      !(Array.isArray(issues) && issues.length > 0) &&
      /idempotency key was already used/i.test(this.message)
    );
  }
}

/** 429: too many requests for this key. */
export class CoolPayRateLimitError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayRateLimitError';
  }
  /** Seconds to wait, from `Retry-After` (or `details.retryAfter`). */
  readonly retryAfter: number | null;

  constructor(init: CoolPayApiErrorInit) {
    super(init);
    this.retryAfter = init.retryAfter ?? null;
  }
}

/** 5xx: CoolPay or a payment processor behind it is unavailable. Safe to retry with the same idempotency key. */
export class CoolPayServerError extends CoolPayApiError {
  static {
    this.prototype.name = 'CoolPayServerError';
  }
  /** Seconds from `Retry-After`, when the API sent one. */
  readonly retryAfter: number | null;

  constructor(init: CoolPayApiErrorInit) {
    super(init);
    this.retryAfter = init.retryAfter ?? null;
  }
}

/** The request never got an HTTP answer (DNS, TLS, connection reset, and so on). */
export class CoolPayConnectionError extends CoolPayError {
  static {
    this.prototype.name = 'CoolPayConnectionError';
  }
}

/** No answer within `timeoutMs`. */
export class CoolPayTimeoutError extends CoolPayConnectionError {
  static {
    this.prototype.name = 'CoolPayTimeoutError';
  }
}

/** The caller aborted the request through its `signal`. `cause` holds the signal's reason. */
export class CoolPayAbortError extends CoolPayError {
  static {
    this.prototype.name = 'CoolPayAbortError';
  }
}

export type SignatureFailureReason = 'missing_header' | 'malformed_header' | 'mismatch';

/** The callback signature is missing, malformed, or does not match the raw body. Answer such a request 401. */
export class CoolPaySignatureError extends CoolPayError {
  static {
    this.prototype.name = 'CoolPaySignatureError';
  }
  readonly reason: SignatureFailureReason;

  constructor(reason: SignatureFailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

type ApiErrorClass = new (init: CoolPayApiErrorInit) => CoolPayApiError;

const BY_STATUS: Record<number, ApiErrorClass> = {
  401: CoolPayAuthenticationError,
  403: CoolPayPermissionError,
  404: CoolPayNotFoundError,
  409: CoolPayConflictError,
  410: CoolPayGoneError,
  422: CoolPayValidationError,
  429: CoolPayRateLimitError,
};

/** Builds the error class that matches an HTTP status. */
export function createApiError(init: CoolPayApiErrorInit): CoolPayApiError {
  const ErrorClass = BY_STATUS[init.status] ?? (init.status >= 500 ? CoolPayServerError : CoolPayApiError);
  return new ErrorClass(init);
}
