import type { PostRequestOptions, Requester, RequestOptions } from './client.js';
import type {
  CheckoutSession,
  CheckoutSessionCreateParams,
  CheckoutSessionDetails,
  PaymentLink,
  PaymentLinkCreateParams,
  PaymentMethodFees,
  PaymentMethodFeesParams,
  PaymentMethodList,
  PaymentMethodListParams,
  Transaction,
  TransactionCreateParams,
  TransactionList,
  TransactionListParams,
} from './types.js';

const MAX_SEGMENT_LENGTH = 200;
// A slash or backslash would start another path segment, and control characters have no place in an id.
const UNSAFE_SEGMENT = /[/\\\p{Cc}]/u;

/**
 * Encodes one path parameter. Refuses values that could change which route is called: empty, `.` or `..` (URL
 * normalisation removes them, so `transactions.retrieve('.')` would read the list route), a slash or backslash,
 * control characters, and values over 200 characters.
 */
function segment(value: string, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`CoolPay: ${name} must be a non-empty string.`);
  }
  if (value === '.' || value === '..' || value.length > MAX_SEGMENT_LENGTH || UNSAFE_SEGMENT.test(value)) {
    throw new TypeError(
      `CoolPay: ${name} is not a valid CoolPay identifier: no "/", "\\", control characters, "." or "..", ` +
        `at most ${MAX_SEGMENT_LENGTH} characters.`,
    );
  }
  try {
    return encodeURIComponent(value);
  } catch {
    // A lone UTF-16 surrogate cannot be percent-encoded.
    throw new TypeError(`CoolPay: ${name} is not a valid CoolPay identifier: it is not well-formed text.`);
  }
}

function params<T extends object>(value: T, name: string): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`CoolPay: ${name} must be an object.`);
  }
  return value;
}

export class CheckoutSessions {
  readonly #request: Requester;

  constructor(request: Requester) {
    this.#request = request;
  }

  /**
   * `POST /v1/checkout/sessions`: creates a session for the payment popup. Send `token` to the browser
   * (`CoolPay.pay(token)`), keep `id` on your server to read the status later.
   *
   * Pass a stable `idempotencyKey` per order and amount so a double click returns the same session.
   */
  async create(params_: CheckoutSessionCreateParams, options?: PostRequestOptions): Promise<CheckoutSession> {
    return await this.#request({ method: 'POST', path: '/v1/checkout/sessions', body: params(params_, 'params') }, options);
  }

  /** `GET /v1/checkout/sessions/{id}`: the session status, the fallback when a callback does not arrive. */
  async retrieve(id: string, options?: RequestOptions): Promise<CheckoutSessionDetails> {
    return await this.#request({ method: 'GET', path: `/v1/checkout/sessions/${segment(id, 'id')}` }, options);
  }
}

export class Transactions {
  readonly #request: Requester;

  constructor(request: Requester) {
    this.#request = request;
  }

  /** `POST /v1/transactions`: creates a bill directly (your own payment page shows `instructions`). */
  async create(params_: TransactionCreateParams, options?: PostRequestOptions): Promise<Transaction> {
    return await this.#request({ method: 'POST', path: '/v1/transactions', body: params(params_, 'params') }, options);
  }

  /** `GET /v1/transactions`: one page, newest first. Pass `next_cursor` as `cursor` for the next page. */
  async list(query: TransactionListParams = {}, options?: RequestOptions): Promise<TransactionList> {
    return await this.#request({ method: 'GET', path: '/v1/transactions', query: { ...params(query, 'query') } }, options);
  }

  /** `GET /v1/transactions/{reference}`. */
  async retrieve(reference: string, options?: RequestOptions): Promise<Transaction> {
    return await this.#request({ method: 'GET', path: `/v1/transactions/${segment(reference, 'reference')}` }, options);
  }

  /** `POST /v1/transactions/{reference}/close`: closes an open payment code so it takes no more payments. */
  async close(reference: string, options?: PostRequestOptions): Promise<Transaction> {
    return await this.#request(
      { method: 'POST', path: `/v1/transactions/${segment(reference, 'reference')}/close` },
      options,
    );
  }
}

export class PaymentLinks {
  readonly #request: Requester;

  constructor(request: Requester) {
    this.#request = request;
  }

  /** `POST /v1/payment-links`: a link to a CoolPay pay page you can share. */
  async create(params_: PaymentLinkCreateParams, options?: PostRequestOptions): Promise<PaymentLink> {
    return await this.#request({ method: 'POST', path: '/v1/payment-links', body: params(params_, 'params') }, options);
  }

  /** `GET /v1/payment-links/{id}`. */
  async retrieve(id: string, options?: RequestOptions): Promise<PaymentLink> {
    return await this.#request({ method: 'GET', path: `/v1/payment-links/${segment(id, 'id')}` }, options);
  }
}

export class PaymentMethods {
  readonly #request: Requester;

  constructor(request: Requester) {
    this.#request = request;
  }

  /** `GET /v1/payment-methods`: methods active on your account, with fees and limits. */
  async list(query: PaymentMethodListParams = {}, options?: RequestOptions): Promise<PaymentMethodList> {
    return await this.#request({ method: 'GET', path: '/v1/payment-methods', query: { ...params(query, 'query') } }, options);
  }

  /** `GET /v1/payment-methods/fees`: the fee and what you receive for an amount, per method. */
  async fees(query: PaymentMethodFeesParams, options?: RequestOptions): Promise<PaymentMethodFees> {
    return await this.#request(
      { method: 'GET', path: '/v1/payment-methods/fees', query: { ...params(query, 'query') } },
      options,
    );
  }
}
