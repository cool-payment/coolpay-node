import type { PostRequestOptions, Requester, RequestOptions } from './client.js';
import { CoolPayValidationError } from './errors.js';
import type {
  CheckoutSession,
  CheckoutSessionCreateParams,
  CheckoutSessionDetails,
  Mode,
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

/**
 * One checkout session of an order, as kept in `sessions`. A replaced session is not dead: its bills stay payable
 * until its own `expires_at`.
 */
export interface KnownCheckoutSession {
  id: string;
  /** `sandbox` or `live`; `''` when stored data did not say. */
  mode: Mode | '';
  expires_at: string;
}

/**
 * A checkout session kept with an order (for example in a JSON column), so the same session can be shown again
 * instead of creating a new one. What `checkoutSessions.forOrder()` returns; pass it back next time.
 */
export interface StoredCheckoutSession {
  id: string;
  token: string;
  /** The amount the session was created for, in whole rupiah. */
  amount: number;
  mode: Mode;
  expires_at: string;
  /** 1 for the order's first session, one higher for every new one. Part of the `Idempotency-Key`. */
  attempt: number;
  /**
   * Every session of the order (the newest `CheckoutSessions.MAX_SESSIONS`, the newest last), this one included.
   * Missing in data stored before the list existed: then the session above is the only one known.
   */
  sessions?: KnownCheckoutSession[];
}

export interface OrderCheckoutSession extends StoredCheckoutSession {
  /** `true` when the stored session was handed back without calling CoolPay. */
  reused: boolean;
  sessions: KnownCheckoutSession[];
}

export interface ForOrderOptions extends RequestOptions {
  /** Start of the `Idempotency-Key`, 1 to 60 printable ASCII characters without spaces. Default `order`. */
  keyPrefix?: string;
}

// Printable ASCII without spaces, so the Idempotency-Key stays within the API's 255 printable characters.
const ORDER_ID_PATTERN = /^[\x21-\x7e]{1,120}$/;
const KEY_PREFIX_PATTERN = /^[\x21-\x7e]{1,60}$/;
// Up to 16 digits without a leading zero; Number.isSafeInteger() then refuses what is above 2^53 - 1.
const WHOLE_NUMBER_TEXT = /^[1-9][0-9]{0,15}$/;

/**
 * A positive whole number given as a number or as a string of digits (key-value tables, Redis hashes, and BIGINT
 * columns give numbers back as text), otherwise `null`. Unsafe integers are refused.
 */
function whole(value: unknown): number | null {
  const number = typeof value === 'string' && WHOLE_NUMBER_TEXT.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * Whether CoolPay answered with a session that is already over: a new session never is, so this is the replayed
 * answer of an earlier request with the same key.
 */
function replayedExpired(session: CheckoutSession): boolean {
  const expiresAt = Date.parse(String(session.expires_at));
  return !Number.isNaN(expiresAt) && expiresAt <= Date.now();
}

/** Sessions kept in `sessions`, the newest last. */
const MAX_SESSIONS = 20;

/**
 * The sessions of an order known from stored data: the `sessions` list plus the stored current session (data stored
 * before the list existed has only that one). Entries without an `id` or a string `expires_at` are skipped; the
 * newest `MAX_SESSIONS` are kept.
 */
function knownSessions(stored: unknown): KnownCheckoutSession[] {
  if (stored === null || typeof stored !== 'object') return [];
  const list = (stored as { sessions?: unknown }).sessions;
  const entries: unknown[] = Array.isArray(list) ? [...(list as unknown[]), stored] : [stored];
  const known = new Map<string, KnownCheckoutSession>();
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const { id, mode, expires_at: expiresAt } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || id === '' || typeof expiresAt !== 'string' || known.has(id)) continue;
    known.set(id, { id, mode: mode === 'sandbox' || mode === 'live' ? mode : '', expires_at: expiresAt });
  }
  return [...known.values()].slice(-MAX_SESSIONS);
}

/** The `attempt` of stored data, or `null` when there is none or it is not a positive whole number. */
function storedAttempt(stored: unknown): number | null {
  return stored !== null && typeof stored === 'object' ? whole((stored as { attempt?: unknown }).attempt) : null;
}

export class CheckoutSessions {
  /**
   * A stored session is reused only while at least this many seconds remain: a virtual account needs 10 minutes
   * and QRIS 15 minutes when the customer picks the method.
   */
  static readonly MIN_REMAINING_SECONDS = 1200;

  /** Keys `forOrder()` tries per call before a refused key or a replayed expired session is passed on. */
  static readonly MAX_TRIES = 5;

  /** Sessions `forOrder()` keeps in `sessions`, the newest last. */
  static readonly MAX_SESSIONS = MAX_SESSIONS;

  readonly #request: Requester;
  readonly #mode: Mode;

  constructor(request: Requester, mode: Mode) {
    this.#request = request;
    this.#mode = mode;
  }

  /**
   * `POST /v1/checkout/sessions`: creates a session for the payment popup. Send `token` to the browser
   * (`CoolPay.pay(token)`), keep `id` on your server to read the status later.
   *
   * CoolPay replays the stored answer of an `Idempotency-Key` for 24 hours: the same key with the same body returns
   * the first session even after it expired, and the same key with another body is refused (422). For an order's
   * session use `forOrder()`, which keeps the session with the order and puts an attempt number in the key.
   */
  async create(params_: CheckoutSessionCreateParams, options?: PostRequestOptions): Promise<CheckoutSession> {
    return await this.#request({ method: 'POST', path: '/v1/checkout/sessions', body: params(params_, 'params') }, options);
  }

  /**
   * The session to show for an order: the stored one while it can still be paid, otherwise a new one. Store the
   * result with the order and pass it back as `stored` next time.
   *
   * The stored session is reused while its amount and mode are the same and at least 20 minutes remain
   * (`MIN_REMAINING_SECONDS`). Otherwise a new session is created with the `Idempotency-Key`
   * `<keyPrefix>-<orderId>-<amount>-<attempt>`, the attempt one higher than the stored one, so an expired session
   * is never replayed and a double click while the request runs still gets one session.
   *
   * The attempt also moves on, up to `MAX_TRIES` keys per call, when CoolPay refuses a key because it was used with
   * another body (`CoolPayValidationError.isIdempotencyKeyReused()`: a session was created but its answer was never
   * stored, then the order changed at the same amount), and when CoolPay replays a session that already expired (the
   * stored attempt was lost). Other errors are passed on at once.
   *
   * A replaced session is not dead: its bills stay payable until its own `expires_at`, and a late payment can still
   * complete it. So the result keeps every session of the order in `sessions` (id, mode, expires_at; the newest
   * `MAX_SESSIONS`), carried over from `stored`, and `allEnded()` tells when all of them have passed their end.
   *
   * ```ts
   * const session = await coolpay.checkoutSessions.forOrder(order.number, params, order.coolpaySession);
   * // Store it under the order's lock, after checking the order still awaits payment (see the README).
   * await saveOrder({ ...order, coolpaySession: session });
   * res.json({ token: session.token });
   * ```
   *
   * @param orderId Your order's identifier, 1 to 120 printable ASCII characters without spaces (or a whole number).
   * @param stored What `forOrder` returned last time for this order, or `null`. `amount` and `attempt` may come back
   *   from storage as digit strings. Anything malformed is treated as no usable session, but its `attempt` still
   *   counts when it is a positive whole number: starting again at 1 would replay the first, possibly expired session.
   * @throws {TypeError} when `params.amount`, `orderId`, or `keyPrefix` is invalid, before any request.
   * @throws {CoolPayValidationError} with `isIdempotencyKeyReused()` when `MAX_TRIES` keys in a row were refused.
   */
  async forOrder(
    orderId: string | number,
    params_: CheckoutSessionCreateParams,
    stored?: unknown,
    options: ForOrderOptions = {},
  ): Promise<OrderCheckoutSession> {
    const amount = params(params_, 'params').amount;
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new TypeError('CoolPay: params.amount must be a positive whole number of rupiah.');
    }
    const order = typeof orderId === 'number' && Number.isSafeInteger(orderId) ? String(orderId) : orderId;
    if (typeof order !== 'string' || !ORDER_ID_PATTERN.test(order)) {
      throw new TypeError('CoolPay: orderId must be 1 to 120 printable ASCII characters without spaces.');
    }
    const { keyPrefix = 'order', ...requestOptions } = options;
    if (typeof keyPrefix !== 'string' || !KEY_PREFIX_PATTERN.test(keyPrefix)) {
      throw new TypeError('CoolPay: keyPrefix must be 1 to 60 printable ASCII characters without spaces.');
    }

    if (this.reusable(stored, amount)) {
      const { id, token, mode, expires_at } = stored as StoredCheckoutSession;
      return { id, token, amount, mode, expires_at, attempt: storedAttempt(stored)!, reused: true, sessions: knownSessions(stored) };
    }

    // The stored attempt counts even when the rest of the stored data is unusable: starting again at 1 would replay
    // the first session of this order and amount, which may have expired.
    let attempt = (storedAttempt(stored) ?? 0) + 1;
    let session: CheckoutSession;
    for (let tries = 1; ; tries++, attempt++) {
      try {
        session = await this.create(params_, {
          ...requestOptions,
          idempotencyKey: `${keyPrefix}-${order}-${amount}-${attempt}`,
        });
      } catch (err) {
        // A key used with another body can never succeed again within 24 hours: try the next attempt number.
        if (err instanceof CoolPayValidationError && err.isIdempotencyKeyReused() && tries < CheckoutSessions.MAX_TRIES) {
          continue;
        }
        throw err;
      }
      if (tries >= CheckoutSessions.MAX_TRIES || !replayedExpired(session)) break;
    }
    const mode = session.mode ?? this.#mode;
    // The replaced sessions stay in the list: their bills can still be paid until their own expires_at.
    const sessions = knownSessions(stored).filter((known) => known.id !== session.id);
    sessions.push({ id: session.id, mode, expires_at: session.expires_at });
    return {
      id: session.id,
      token: session.token,
      amount,
      mode,
      expires_at: session.expires_at,
      attempt,
      reused: false,
      sessions: sessions.slice(-MAX_SESSIONS),
    };
  }

  /**
   * Whether every known session of the order (`sessions` of what `forOrder()` returned, or the stored session alone
   * in older data) has passed its `expires_at`: the earliest moment an order may be cancelled. A bill-level
   * `payment.failed` or `payment.expired` is not enough. `false` when no session is known or an end cannot be read.
   *
   * Even then, cancel only when no session is known to be paid (`retrieve()` shows `completed`, or a
   * `payment.succeeded` arrived but was not applied), and still apply a later `payment.succeeded`: a late payment
   * can complete an ended session.
   *
   * Real money is never cancelled on an assumption: a test key cannot read a live session, so while this client runs
   * with a test key, an order with a `live` session never counts as ended by the clock (`false`). It is settled once
   * the application is back on its live key. A sandbox session under a live key still ends by its clock, and so does
   * a session whose mode is unknown (`''`, older stored data).
   *
   * @param stored What `forOrder()` returned last time for this order (`amount` and `attempt` may be digit strings).
   * @param now The moment to compare with, a `Date` or milliseconds since the epoch. Default: now.
   */
  allEnded(stored: unknown, now: Date | number = Date.now()): boolean {
    const at = now instanceof Date ? now.getTime() : now;
    if (typeof at !== 'number' || !Number.isFinite(at)) return false;
    const sessions = knownSessions(stored);
    if (sessions.length === 0) return false;
    if (this.#mode === 'sandbox' && sessions.some((known) => known.mode === 'live')) return false;
    return sessions.every((known) => {
      const end = Date.parse(known.expires_at);
      return !Number.isNaN(end) && end <= at;
    });
  }

  /**
   * Whether a stored session can be shown again for this amount: well formed, the same amount and mode as this
   * client, and at least `MIN_REMAINING_SECONDS` before `expires_at`. `amount` and `attempt` may be digit strings.
   */
  reusable(stored: unknown, amount: number): boolean {
    if (stored === null || typeof stored !== 'object') return false;
    const record = stored as Record<string, unknown>;
    for (const field of ['id', 'token', 'mode', 'expires_at']) {
      if (typeof record[field] !== 'string' || record[field] === '') return false;
    }
    if (whole(record.amount) !== amount || record.mode !== this.#mode || storedAttempt(record) === null) return false;
    const expiresAt = Date.parse(record.expires_at as string);
    if (Number.isNaN(expiresAt)) return false;
    return expiresAt - Date.now() >= CheckoutSessions.MIN_REMAINING_SECONDS * 1000;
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
