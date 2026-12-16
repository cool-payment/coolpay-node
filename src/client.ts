import {
  CoolPayAbortError,
  CoolPayConnectionError,
  CoolPayTimeoutError,
  createApiError,
  type CoolPayApiError,
} from './errors.js';
import { CheckoutSessions, PaymentLinks, PaymentMethods, Transactions } from './resources.js';
import { randomUuid, runtimeDescription } from './runtime.js';
import type { Mode } from './types.js';
import { VERSION } from './version.js';
import { webhooks } from './webhooks.js';

export const DEFAULT_BASE_URL = 'https://api.coolpay.id';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;

/** Identifies your integration in the `User-Agent` CoolPay logs, for example your plugin or app. */
export interface AppInfo {
  name: string;
  version: string;
  url?: string;
}

export interface CoolPayOptions {
  /**
   * Default `https://api.coolpay.id` (sandbox and live share it). Must be https; plain http is accepted only for
   * `localhost`, `127.0.0.1`, and `::1`, for a test server on the same machine.
   */
  baseUrl?: string;
  /** Per attempt, including reading the body. Default 30,000. */
  timeoutMs?: number;
  /**
   * Retries after a network error, a timeout, 429, or 5xx. Default 2. Every request is safe to retry: GET
   * requests read only, and every POST carries an `Idempotency-Key`. A `Retry-After` up to 10 seconds is waited
   * for; a longer one throws at once with `retryAfter` set.
   */
  maxRetries?: number;
  appInfo?: AppInfo;
  /** A custom `fetch` (a proxy agent, a test double). Default: the runtime's global `fetch`. */
  fetch?: typeof fetch;
}

export interface RequestOptions {
  /** Abort this call. A request aborted by its signal is never retried and throws `CoolPayAbortError`. */
  signal?: AbortSignal;
  /** Overrides the client's `timeoutMs` for this call. */
  timeoutMs?: number;
  /** Overrides the client's `maxRetries` for this call. */
  maxRetries?: number;
}

export interface PostRequestOptions extends RequestOptions {
  /**
   * `Idempotency-Key`, 1 to 255 printable ASCII characters. CoolPay replays the stored answer of a key for 24 hours:
   * the same key with the same body returns the first answer (even a session that has expired since), and with
   * another body it is refused (422). So never build the key from the order and amount alone: add an attempt
   * number and raise it when you need a new session (`checkoutSessions.forOrder()` does this for you).
   * Without a key the SDK sends a random UUID, which protects only its own retries of this one call.
   */
  idempotencyKey?: string;
}

/** @internal The HTTP call shared by the resources. */
export interface RequestSpec {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
}

/** @internal */
export type Requester = <T>(spec: RequestSpec, options?: PostRequestOptions) => Promise<T>;

interface AttemptResult {
  status: number;
  headers: Headers;
  text: string;
}

const KEY_PATTERN = /^cp_(test|live)_sk_[A-Za-z0-9_-]+$/;
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,255}$/;
const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;
/**
 * A `Retry-After` longer than this is not waited for: the error is thrown at once with its `retryAfter`, so a
 * request (for example a checkout page) never hangs for minutes. Same limit as coolpay-php.
 */
export const MAX_RETRY_AFTER_SECONDS = 10;
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

function validateSecretKey(secretKey: unknown): asserts secretKey is string {
  // The messages never contain the value: it is a secret.
  if (typeof secretKey !== 'string' || secretKey.length === 0) {
    throw new TypeError(
      'CoolPay: a secret API key is required (cp_test_sk_... for sandbox), from Dashboard > Integrasi.',
    );
  }
  if (/^cp_(test|live)_whsec_/.test(secretKey)) {
    throw new TypeError(
      'CoolPay: this is the callback secret (cp_..._whsec_). Pass the secret API key (cp_test_sk_ or cp_live_sk_) ' +
        'here and use the callback secret only with CoolPay.webhooks.',
    );
  }
  if (/\s/.test(secretKey)) {
    throw new TypeError('CoolPay: the secret API key contains whitespace. Trim the value you load from the environment.');
  }
  if (!KEY_PATTERN.test(secretKey)) {
    throw new TypeError('CoolPay: the secret API key must start with cp_test_sk_ (sandbox) or cp_live_sk_ (live).');
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Whether a URL host is this machine: `localhost`, `127.0.0.1`, or `::1` (with or without brackets). Plain http is
 * accepted only there, for a CoolPay stack running on the same machine.
 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1'));
}

function normalizeBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError('CoolPay: baseUrl must be an absolute https URL, for example https://api.coolpay.id.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError('CoolPay: baseUrl must use https.');
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new TypeError('CoolPay: baseUrl must not contain credentials, a query, or a fragment.');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    // The secret key travels in the Authorization header of every request.
    throw new TypeError(
      'CoolPay: baseUrl must use https (the secret key travels in every request); plain http is allowed only for ' +
        'localhost, 127.0.0.1, and ::1.',
    );
  }
  return url.href.replace(/\/+$/, '');
}

function positiveNumber(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`CoolPay: ${name} must be a positive number of milliseconds.`);
  }
  return value;
}

function retryCount(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > 10) {
    throw new TypeError('CoolPay: maxRetries must be a whole number from 0 to 10.');
  }
  return value;
}

/** Keeps a header value to printable ASCII so a stray character cannot break or inject headers. */
function headerSafe(value: string): string {
  return value.replace(/[^\x20-\x7e]/g, '').trim();
}

function buildUserAgent(appInfo: AppInfo | undefined): string {
  const sdk = `CoolPay-Node/${VERSION} (${runtimeDescription()})`;
  if (!appInfo) return sdk;
  const name = headerSafe(String(appInfo.name ?? '')).replace(/[\s/]+/g, '-');
  const version = headerSafe(String(appInfo.version ?? '')).replace(/\s+/g, '-');
  if (!name || !version) throw new TypeError('CoolPay: appInfo needs a name and a version.');
  const url = appInfo.url ? ` (+${headerSafe(String(appInfo.url))})` : '';
  return `${sdk} ${name}/${version}${url}`;
}

/** Seconds from a `Retry-After` header (delta seconds or an HTTP date). */
function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, (date - Date.now()) / 1000);
}

function retryAfterFromBody(body: unknown): number | null {
  const details = (body as { details?: { retryAfter?: unknown } } | null)?.details;
  const value = details && typeof details === 'object' ? details.retryAfter : undefined;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Milliseconds to wait before the next attempt, or `null` when the API asked for a wait too long to block on. */
function retryDelayMs(attempt: number, retryAfter: number | null): number | null {
  if (retryAfter !== null) return retryAfter > MAX_RETRY_AFTER_SECONDS ? null : Math.ceil(retryAfter * 1000);
  const base = Math.min(MAX_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS * 2 ** attempt);
  return Math.round(base * (1 - Math.random() * 0.25));
}

function abortError(signal: AbortSignal): CoolPayAbortError {
  return new CoolPayAbortError('The request was aborted.', { cause: signal.reason });
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? `${err.message} (${code})` : err.message;
}

function toApiError(result: AttemptResult): { error: CoolPayApiError; retryAfter: number | null } {
  let body: unknown = null;
  try {
    body = JSON.parse(result.text);
  } catch {
    body = null;
  }
  const parsed = body as { errorCode?: unknown; message?: unknown; details?: unknown } | null;
  const isErrorBody = !!parsed && typeof parsed.errorCode === 'string' && typeof parsed.message === 'string';
  const retryAfter = parseRetryAfter(result.headers.get('retry-after')) ?? retryAfterFromBody(body);
  const error = createApiError({
    status: result.status,
    code: isErrorBody ? (parsed.errorCode as string) : 'unexpected_response',
    message: isErrorBody
      ? (parsed.message as string)
      : `CoolPay answered HTTP ${result.status} without a CoolPay error body.`,
    details: isErrorBody ? parsed.details : undefined,
    requestId: result.headers.get('x-request-id'),
    retryAfter,
  });
  return { error, retryAfter };
}

/**
 * The CoolPay Merchant API client. Create one per secret key and reuse it.
 *
 * ```ts
 * const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!);
 * const session = await coolpay.checkoutSessions.forOrder(order.id, { ... }, order.coolpaySession);
 * ```
 */
export class CoolPay {
  /**
   * Callback verification: `CoolPay.webhooks.constructEvent(rawBody, header, [sandboxSecret, liveSecret])`, then
   * `CoolPay.webhooks.verify(...)` for the mode of the secret that signed it.
   */
  static readonly webhooks = webhooks;
  static readonly VERSION = VERSION;

  /** `sandbox` for a `cp_test_sk_` key, `live` for a `cp_live_sk_` key. */
  readonly mode: Mode;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;

  readonly checkoutSessions: CheckoutSessions;
  readonly transactions: Transactions;
  readonly paymentLinks: PaymentLinks;
  readonly paymentMethods: PaymentMethods;

  // A private field: not enumerable, not in JSON, not shown by util.inspect.
  readonly #secretKey: string;
  readonly #fetch: typeof fetch;
  readonly #userAgent: string;

  constructor(secretKey: string, options: CoolPayOptions = {}) {
    validateSecretKey(secretKey);
    this.#secretKey = secretKey;
    this.mode = secretKey.startsWith('cp_live_sk_') ? 'live' : 'sandbox';
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.timeoutMs = positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.maxRetries = retryCount(options.maxRetries, DEFAULT_MAX_RETRIES);
    this.#userAgent = buildUserAgent(options.appInfo);

    const fetchImpl = options.fetch ?? (globalThis.fetch as typeof fetch | undefined);
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('CoolPay: no global fetch found. Use Node.js 18 or later, or pass options.fetch.');
    }
    this.#fetch = fetchImpl;

    const requester: Requester = (spec, requestOptions) => this.#request(spec, requestOptions);
    this.checkoutSessions = new CheckoutSessions(requester, this.mode);
    this.transactions = new Transactions(requester);
    this.paymentLinks = new PaymentLinks(requester);
    this.paymentMethods = new PaymentMethods(requester);
  }

  async #request<T>(spec: RequestSpec, options: PostRequestOptions = {}): Promise<T> {
    const timeoutMs = positiveNumber(options.timeoutMs, this.timeoutMs, 'timeoutMs');
    const maxRetries = retryCount(options.maxRetries, this.maxRetries);
    const signal = options.signal;

    let idempotencyKey: string | undefined;
    if (spec.method === 'POST') {
      const key = options.idempotencyKey;
      // Printable ASCII; no leading or trailing space, which HTTP would strip and so change the key.
      if (key !== undefined && (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key) || key.trim() !== key)) {
        throw new TypeError('CoolPay: idempotencyKey must be 1 to 255 printable ASCII characters, without outer spaces.');
      }
      idempotencyKey = options.idempotencyKey ?? (await randomUuid());
    }
    // GET only reads; a POST is replayed by the API for the same Idempotency-Key, so a retry never doubles it.
    const retryable = spec.method === 'GET' || idempotencyKey !== undefined;

    const url = new URL(this.baseUrl + spec.path);
    for (const [name, value] of Object.entries(spec.query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.#secretKey}`,
      'User-Agent': this.#userAgent,
    };
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;
    let body: string | undefined;
    if (spec.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(spec.body);
    }
    const label = `${spec.method} ${url.pathname}`;

    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw abortError(signal);
      let result: AttemptResult;
      try {
        result = await this.#attempt(url.href, { method: spec.method, headers, body }, timeoutMs, signal, label);
      } catch (err) {
        if (err instanceof CoolPayConnectionError && retryable && attempt < maxRetries) {
          await sleep(retryDelayMs(attempt, null)!, signal);
          continue;
        }
        throw err;
      }

      if (result.status >= 200 && result.status < 300) {
        try {
          return JSON.parse(result.text) as T;
        } catch {
          throw createApiError({
            status: result.status,
            code: 'invalid_response',
            message: `CoolPay answered ${label} with a body that is not JSON.`,
            requestId: result.headers.get('x-request-id'),
          });
        }
      }

      const { error, retryAfter } = toApiError(result);
      if (retryable && attempt < maxRetries && isRetryableStatus(result.status)) {
        const delay = retryDelayMs(attempt, retryAfter);
        if (delay !== null) {
          await sleep(delay, signal);
          continue;
        }
      }
      throw error;
    }
  }

  async #attempt(
    url: string,
    init: { method: string; headers: Record<string, string>; body: string | undefined },
    timeoutMs: number,
    signal: AbortSignal | undefined,
    label: string,
  ): Promise<AttemptResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // Called with globalThis as `this`: some runtimes throw "Illegal invocation" for an unbound fetch.
      const response = await this.#fetch.call(globalThis, url, { ...init, signal: controller.signal });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text };
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      if (timedOut) {
        throw new CoolPayTimeoutError(`CoolPay did not answer ${label} within ${timeoutMs} ms.`, { cause: err });
      }
      throw new CoolPayConnectionError(`Could not reach CoolPay for ${label}: ${describeFetchError(err)}`, {
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  toJSON(): { mode: Mode; baseUrl: string } {
    return { mode: this.mode, baseUrl: this.baseUrl };
  }

  toString(): string {
    return `CoolPay { mode: '${this.mode}', baseUrl: '${this.baseUrl}' }`;
  }

  [INSPECT](): string {
    return this.toString();
  }
}
