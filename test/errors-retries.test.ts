import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CoolPay,
  CoolPayAbortError,
  CoolPayApiError,
  CoolPayAuthenticationError,
  CoolPayConflictError,
  CoolPayConnectionError,
  CoolPayError,
  CoolPayGoneError,
  CoolPayNotFoundError,
  CoolPayPermissionError,
  CoolPayRateLimitError,
  CoolPayServerError,
  CoolPayTimeoutError,
  CoolPayValidationError,
  MAX_RETRY_AFTER_SECONDS,
} from '../src/index.js';
import { apiError, fetchFailed, json, mockFetch, SESSION, TEST_KEY } from './helpers.js';

const PARAMS = { merchant_ref: 'A-1', amount: 10000, items: [{ name: 'X', qty: 1, price: 10000 }] };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('error mapping', () => {
  it.each([
    [400, 'bad_request', CoolPayApiError],
    [401, 'unauthorized', CoolPayAuthenticationError],
    [403, 'live_mode_unavailable', CoolPayPermissionError],
    [404, 'not_found', CoolPayNotFoundError],
    [409, 'conflict', CoolPayConflictError],
    [410, 'checkout_session_closed', CoolPayGoneError],
    [413, 'payload_too_large', CoolPayApiError],
    [422, 'amount_mismatch', CoolPayValidationError],
    [429, 'rate_limited', CoolPayRateLimitError],
    [500, 'internal', CoolPayServerError],
    [502, 'pjp_unavailable', CoolPayServerError],
    [503, 'pjp_unavailable', CoolPayServerError],
  ] as const)('HTTP %i %s -> %o', async (status, errorCode, ErrorClass) => {
    const details = { amount: 10000, items_total: 9000, shipping_fee: 0 };
    const { fetch } = mockFetch([json(status, apiError(status, errorCode, `message for ${errorCode}`, { details }))]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const error = await coolpay.checkoutSessions.create(PARAMS).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ErrorClass);
    expect(error).toBeInstanceOf(CoolPayApiError);
    expect(error).toBeInstanceOf(CoolPayError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: ErrorClass.name,
      status,
      code: errorCode,
      message: `message for ${errorCode}`,
      details,
      requestId: 'req_test_123',
    });
    expect(String(error)).toBe(`${ErrorClass.name}: message for ${errorCode}`);
  });

  it('recognises the refusal of a reused Idempotency-Key and nothing else', async () => {
    const reused = 'This idempotency key was already used for a different request.';
    const { fetch } = mockFetch([
      // The answer of the dev stack (coolpay-be IDEMPOTENCY_KEY_REUSED): no details, only the message.
      json(422, apiError(422, 'validation', reused)),
      json(422, apiError(422, 'validation', 'Request validation failed', { details: { issues: [{ path: 'amount', message: 'Too small' }] } })),
      json(422, apiError(422, 'amount_mismatch', 'Items do not add up', { details: { amount: 1 } })),
      json(422, apiError(422, 'validation', 'Request validation failed', { details: { issues: [] } })),
      json(422, apiError(422, 'validation', reused, { details: { issues: [{ path: '', message: reused }] } })),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const answers: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const error = await coolpay.checkoutSessions.create(PARAMS, { idempotencyKey: 'order-1-10000-1' }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(CoolPayValidationError);
      answers.push((error as CoolPayValidationError).isIdempotencyKeyReused());
    }
    expect(answers).toEqual([true, false, false, false, false]);
  });

  it('reads retryAfter from Retry-After on 429 and 409', async () => {
    const { fetch } = mockFetch([
      json(429, apiError(429, 'rate_limited', 'Too many requests'), { 'retry-after': '120' }),
      json(409, apiError(409, 'conflict', 'Request in progress'), { 'retry-after': '2' }),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const rateLimited = await coolpay.paymentMethods.list().catch((err: unknown) => err);
    const conflict = await coolpay.checkoutSessions.create(PARAMS).catch((err: unknown) => err);
    expect(rateLimited).toBeInstanceOf(CoolPayRateLimitError);
    expect((rateLimited as CoolPayRateLimitError).retryAfter).toBe(120);
    expect(conflict).toBeInstanceOf(CoolPayConflictError);
    expect((conflict as CoolPayConflictError).retryAfter).toBe(2);
  });

  it('falls back to details.retryAfter and to an HTTP date', async () => {
    const inThirty = new Date(Date.now() + 30_000).toUTCString();
    const { fetch } = mockFetch([
      json(429, apiError(429, 'rate_limited', 'Slow down', { details: { reason: 'ovo_resend_cooldown', retryAfter: 42 } })),
      json(429, apiError(429, 'rate_limited', 'Slow down'), { 'retry-after': inThirty }),
      json(429, apiError(429, 'rate_limited', 'Slow down')),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const fromBody = (await coolpay.paymentMethods.list().catch((e: unknown) => e)) as CoolPayRateLimitError;
    const fromDate = (await coolpay.paymentMethods.list().catch((e: unknown) => e)) as CoolPayRateLimitError;
    const none = (await coolpay.paymentMethods.list().catch((e: unknown) => e)) as CoolPayRateLimitError;
    expect(fromBody.retryAfter).toBe(42);
    expect(fromDate.retryAfter).toBeGreaterThan(25);
    expect(fromDate.retryAfter).toBeLessThanOrEqual(30);
    expect(none.retryAfter).toBeNull();
  });

  it('maps a body that is not a CoolPay error to unexpected_response', async () => {
    const { fetch } = mockFetch([{ status: 502, raw: '<html>Bad Gateway</html>', headers: { 'x-request-id': '' } }]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const error = await coolpay.paymentMethods.list().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CoolPayServerError);
    expect(error).toMatchObject({ status: 502, code: 'unexpected_response', details: undefined });
    expect((error as Error).message).toMatch(/HTTP 502/);
  });

  it('wraps a network failure in CoolPayConnectionError with the cause', async () => {
    const cause = fetchFailed('ECONNREFUSED');
    const { fetch } = mockFetch([{ networkError: cause }]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const error = await coolpay.transactions.retrieve('TEST-1').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CoolPayConnectionError);
    expect(error).not.toBeInstanceOf(CoolPayTimeoutError);
    expect((error as Error).message).toBe(
      'Could not reach CoolPay for GET /v1/transactions/TEST-1: fetch failed (ECONNREFUSED)',
    );
    expect((error as Error).cause).toBe(cause);
  });
});

describe('retries', () => {
  it('retries 5xx and 429 with the same Idempotency-Key, then succeeds', async () => {
    const { fetch, calls } = mockFetch([
      json(503, apiError(503, 'pjp_unavailable', 'Unavailable'), { 'retry-after': '0' }),
      json(429, apiError(429, 'rate_limited', 'Too many'), { 'retry-after': '0' }),
      json(201, SESSION),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const session = await coolpay.checkoutSessions.create(PARAMS);
    expect(session.id).toBe(SESSION.id);
    expect(calls).toHaveLength(3);
    const keys = new Set(calls.map((c) => c.headers['idempotency-key']));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toBeTruthy();
  });

  it('retries a network error on GET', async () => {
    const { fetch, calls } = mockFetch([{ networkError: fetchFailed('ECONNRESET') }, json(200, { sandbox: true, items: [] })]);
    vi.spyOn(Math, 'random').mockReturnValue(1); // shortest jittered delay: 375 ms
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    await expect(coolpay.paymentMethods.list()).resolves.toEqual({ sandbox: true, items: [] });
    expect(calls).toHaveLength(2);
  });

  it('stops after maxRetries and throws the last error', async () => {
    const steps = Array.from({ length: 4 }, () => json(500, apiError(500, 'internal', 'Boom'), { 'retry-after': '0' }));
    const { fetch, calls } = mockFetch(steps);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 2 });
    await expect(coolpay.paymentMethods.list()).rejects.toBeInstanceOf(CoolPayServerError);
    expect(calls).toHaveLength(3);
  });

  it('honours a per-call maxRetries', async () => {
    const { fetch, calls } = mockFetch([json(500, apiError(500, 'internal', 'Boom'))]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 5 });
    await expect(coolpay.paymentMethods.list({}, { maxRetries: 0 })).rejects.toBeInstanceOf(CoolPayServerError);
    expect(calls).toHaveLength(1);
  });

  it.each([400, 401, 403, 404, 409, 410, 422])('never retries HTTP %i', async (status) => {
    const { fetch, calls } = mockFetch([
      json(status, apiError(status, 'x', 'no'), { 'retry-after': '0' }),
      json(200, {}),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 2 });
    await expect(coolpay.checkoutSessions.create(PARAMS)).rejects.toBeInstanceOf(CoolPayApiError);
    expect(calls).toHaveLength(1);
  });

  it('waits Retry-After seconds before retrying', async () => {
    vi.useFakeTimers();
    const { fetch, calls } = mockFetch([
      json(429, apiError(429, 'rate_limited', 'Too many'), { 'retry-after': '3' }),
      json(200, { sandbox: true, items: [] }),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const promise = coolpay.paymentMethods.list();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ sandbox: true, items: [] });
    expect(calls).toHaveLength(2);
  });

  it('backs off exponentially without Retry-After (500 ms, then 1 s)', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0); // no jitter
    const { fetch, calls } = mockFetch([
      json(502, apiError(502, 'pjp_unavailable', 'x')),
      json(502, apiError(502, 'pjp_unavailable', 'x')),
      json(200, { sandbox: true, items: [] }),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const promise = coolpay.paymentMethods.list();
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toBeTruthy();
    expect(calls).toHaveLength(3);
  });

  it('does not block on a Retry-After longer than 10 seconds', async () => {
    expect(MAX_RETRY_AFTER_SECONDS).toBe(10);
    for (const seconds of ['3600', '60', '11', '10.5']) {
      const { fetch, calls } = mockFetch([json(429, apiError(429, 'rate_limited', 'Later'), { 'retry-after': seconds })]);
      const coolpay = new CoolPay(TEST_KEY, { fetch });
      const error = await coolpay.paymentMethods.list().catch((err: unknown) => err);
      expect(error, seconds).toBeInstanceOf(CoolPayRateLimitError);
      expect((error as CoolPayRateLimitError).retryAfter, seconds).toBe(Number(seconds));
      expect(calls, seconds).toHaveLength(1);
    }
  });

  it('throws a 5xx with a long Retry-After at once, with retryAfter set', async () => {
    const { fetch, calls } = mockFetch([json(503, apiError(503, 'pjp_unavailable', 'Later'), { 'retry-after': '30' })]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const error = await coolpay.checkoutSessions.create(PARAMS).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CoolPayServerError);
    expect((error as CoolPayServerError).retryAfter).toBe(30);
    expect(calls).toHaveLength(1);
  });

  it('does not block on a long details.retryAfter either', async () => {
    const { fetch, calls } = mockFetch([
      json(429, apiError(429, 'rate_limited', 'Slow down', { details: { reason: 'ovo_resend_cooldown', retryAfter: 42 } })),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const error = await coolpay.paymentMethods.list().catch((err: unknown) => err);
    expect((error as CoolPayRateLimitError).retryAfter).toBe(42);
    expect(calls).toHaveLength(1);
  });

  it('waits a Retry-After of exactly 10 seconds, then retries', async () => {
    vi.useFakeTimers();
    const { fetch, calls } = mockFetch([
      json(503, apiError(503, 'pjp_unavailable', 'x'), { 'retry-after': '10' }),
      json(200, { sandbox: true, items: [] }),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const promise = coolpay.paymentMethods.list();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ sandbox: true, items: [] });
    expect(calls).toHaveLength(2);
  });

  it('a 5xx without Retry-After has retryAfter null', async () => {
    const { fetch } = mockFetch([json(500, apiError(500, 'internal', 'Boom'))]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const error = await coolpay.paymentMethods.list().catch((err: unknown) => err);
    expect((error as CoolPayServerError).retryAfter).toBeNull();
  });
});

describe('abort and timeout', () => {
  it('throws CoolPayTimeoutError after timeoutMs and retries it', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { fetch, calls } = mockFetch([{ hang: true }, json(200, { sandbox: true, items: [] })]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, timeoutMs: 1_000 });
    const promise = coolpay.paymentMethods.list();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(promise).resolves.toEqual({ sandbox: true, items: [] });
    expect(calls).toHaveLength(2);
  });

  it('throws CoolPayTimeoutError when every attempt times out', async () => {
    vi.useFakeTimers();
    const { fetch } = mockFetch([{ hang: true }]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, timeoutMs: 250, maxRetries: 0 });
    const promise = coolpay.checkoutSessions.retrieve('s1').catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(250);
    const error = await promise;
    expect(error).toBeInstanceOf(CoolPayTimeoutError);
    expect(error).toBeInstanceOf(CoolPayConnectionError);
    expect((error as Error).message).toBe('CoolPay did not answer GET /v1/checkout/sessions/s1 within 250 ms.');
  });

  it('honours a per-call timeoutMs', async () => {
    vi.useFakeTimers();
    const { fetch } = mockFetch([{ hang: true }]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const promise = coolpay.paymentMethods.list({}, { timeoutMs: 100 }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    expect(await promise).toBeInstanceOf(CoolPayTimeoutError);
  });

  it('aborts an in-flight request through the signal, without retrying', async () => {
    const { fetch, calls } = mockFetch([{ hang: true }, json(200, {})]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const controller = new AbortController();
    const promise = coolpay.paymentMethods.list({}, { signal: controller.signal }).catch((err: unknown) => err);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    controller.abort(new Error('user left'));
    const error = await promise;
    expect(error).toBeInstanceOf(CoolPayAbortError);
    expect((error as Error).cause).toEqual(new Error('user left'));
    expect(calls).toHaveLength(1);
  });

  it('does not call fetch when the signal is already aborted', async () => {
    const { fetch, calls } = mockFetch([]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    await expect(coolpay.checkoutSessions.create(PARAMS, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      CoolPayAbortError,
    );
    expect(calls).toHaveLength(0);
  });

  it('aborts while waiting between retries', async () => {
    vi.useFakeTimers();
    const { fetch, calls } = mockFetch([json(503, apiError(503, 'unavailable', 'x'), { 'retry-after': '10' }), json(200, {})]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const controller = new AbortController();
    const promise = coolpay.paymentMethods.list({}, { signal: controller.signal }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    expect(await promise).toBeInstanceOf(CoolPayAbortError);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(1);
  });

  it('clears its timer and listener after a successful call', async () => {
    const { fetch } = mockFetch([json(200, { sandbox: true, items: [] })]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    await coolpay.paymentMethods.list({}, { signal: controller.signal });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(clear).toHaveBeenCalled();
  });
});
