// checkoutSessions.forOrder: one session per order, reused while it can still be paid, otherwise a new one with
// the next attempt number in the Idempotency-Key (CoolPay replays a key's stored answer for 24 hours).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CheckoutSessions,
  CoolPay,
  CoolPayAbortError,
  CoolPayServerError,
  type StoredCheckoutSession,
} from '../src/index.js';
import { json, LIVE_KEY, mockFetch, SESSION, TEST_KEY } from './helpers.js';

const NOW = Date.parse('2026-12-16T10:00:00.000Z');
const PARAMS = {
  merchant_ref: 'KS-0412',
  amount: 254500,
  shipping_fee: 4500,
  items: [
    { name: 'Kue lapis legit', qty: 1, price: 180000 },
    { name: 'Bolu pandan', qty: 2, price: 35000 },
  ],
};

/** A stored session that expires `minutes` after NOW. */
function stored(minutes: number, extra: Partial<Record<keyof StoredCheckoutSession, unknown>> = {}) {
  return {
    id: 'sess_stored',
    token: 'tok_stored',
    amount: 254500,
    mode: 'sandbox',
    expires_at: new Date(NOW + minutes * 60_000).toISOString(),
    attempt: 1,
    ...extra,
  };
}

/** The API answer for a new session, expiring an hour after NOW. */
const created = (id = 'sess_new') =>
  json(201, { ...SESSION, id, token: `tok_${id}`, expires_at: new Date(NOW + 3_600_000).toISOString() });

function setup(key = TEST_KEY, steps = [created()]) {
  const mock = mockFetch(steps);
  return { ...mock, coolpay: new CoolPay(key, { fetch: mock.fetch }) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('checkoutSessions.forOrder', () => {
  it('creates the first session with attempt 1 in the Idempotency-Key', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup();
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS);
    expect(session).toEqual({
      id: 'sess_new',
      token: 'tok_sess_new',
      amount: 254500,
      mode: 'sandbox',
      expires_at: new Date(NOW + 3_600_000).toISOString(),
      attempt: 1,
      reused: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe('/v1/checkout/sessions');
    expect(calls[0]!.body).toEqual(PARAMS);
    expect(calls[0]!.headers['idempotency-key']).toBe('order-KS-0412-254500-1');
  });

  it('reuses the stored session with exactly 20 minutes left, without calling CoolPay', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, []);
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(20));
    expect(session).toEqual({ ...stored(20), reused: true });
    expect(calls).toHaveLength(0);
    expect(CheckoutSessions.MIN_REMAINING_SECONDS).toBe(1200);
  });

  it('creates a new session with the next attempt when 19 minutes are left', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup();
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(19, { attempt: 2 }));
    expect(session).toMatchObject({ id: 'sess_new', attempt: 3, reused: false });
    expect(calls[0]!.headers['idempotency-key']).toBe('order-KS-0412-254500-3');
  });

  it('creates a new session for an expired one, one second short of 20 minutes too', async () => {
    vi.useFakeTimers({ now: NOW });
    for (const expiresAt of [NOW - 60_000, NOW + 1_199_000]) {
      const { coolpay, calls } = setup();
      const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, {
        ...stored(0),
        expires_at: new Date(expiresAt).toISOString(),
      });
      expect(session.attempt).toBe(2);
      expect(calls[0]!.headers['idempotency-key']).toBe('order-KS-0412-254500-2');
    }
  });

  it('creates a new session when the order amount changed', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup();
    const params = { ...PARAMS, amount: 264500, items: [{ name: 'Pesanan #KS-0412', qty: 1, price: 260000 }] };
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', params, stored(50));
    expect(session).toMatchObject({ amount: 264500, attempt: 2, reused: false });
    expect(calls[0]!.headers['idempotency-key']).toBe('order-KS-0412-264500-2');
  });

  it('creates a new session when the key mode changed', async () => {
    vi.useFakeTimers({ now: NOW });
    // Stored by a sandbox key, read by a live one.
    const { coolpay, calls } = setup(LIVE_KEY, [json(201, { ...SESSION, id: 'sess_live', mode: 'live' })]);
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(50));
    expect(session).toMatchObject({ id: 'sess_live', mode: 'live', attempt: 2, reused: false });
    expect(calls).toHaveLength(1);
    // And the other way round.
    const sandbox = setup();
    await sandbox.coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(50, { mode: 'live' }));
    expect(sandbox.calls).toHaveLength(1);
  });

  it.each([
    ['null', null, 1],
    ['undefined', undefined, 1],
    ['a string', 'sess_stored', 1],
    ['an array', [stored(50)], 1],
    ['an empty object', {}, 1],
    ['no token', { ...stored(50), token: undefined }, 2],
    ['an empty id', { ...stored(50), id: '' }, 2],
    ['an expiry that is not a date', { ...stored(50), expires_at: 'tomorrow' }, 2],
    ['an amount with a leading zero', { ...stored(50), amount: '0254500' }, 2],
    ['an amount with decimals', { ...stored(50), amount: '254500.00' }, 2],
    ['an unknown mode', { ...stored(50), mode: 'test' }, 2],
    ['attempt 0', { ...stored(50), attempt: 0 }, 1],
    ['attempt "0"', { ...stored(50), attempt: '0' }, 1],
    ['a fractional attempt', { ...stored(50), attempt: 1.5 }, 1],
    ['a negative attempt as text', { ...stored(50), attempt: '-4' }, 1],
    ['an attempt with a leading zero', { ...stored(50), attempt: '04' }, 1],
    ['an attempt with spaces', { ...stored(50), attempt: ' 4' }, 1],
    ['an attempt above 2^53 - 1', { ...stored(50), attempt: 2 ** 53 }, 1],
    ['an attempt above 2^53 - 1 as text', { ...stored(50), attempt: '9007199254740993' }, 1],
    ['an attempt of 17 digits', { ...stored(50), attempt: '10000000000000000' }, 1],
    ['a later attempt without a token', { ...stored(50), attempt: 4, token: null }, 5],
    ['a later attempt as text and nothing else', { attempt: '6' }, 7],
    ['a later attempt as text and a broken amount', { ...stored(50), amount: 'n/a', attempt: '6' }, 7],
  ])('treats stored data with %s as no usable session (next attempt %i)', async (_label, value, attempt) => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup();
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, value);
    expect(session).toMatchObject({ id: 'sess_new', attempt, reused: false });
    expect(calls[0]!.headers['idempotency-key']).toBe(`order-KS-0412-254500-${attempt}`);
  });

  it('reuses a stored session whose amount and attempt came back as digit strings', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, []);
    // A Redis hash, a key-value table, or a BIGINT column gives numbers back as text.
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(50, { amount: '254500', attempt: '3' }));
    expect(session).toEqual({ ...stored(50), amount: 254500, attempt: 3, reused: true });
    expect(calls).toHaveLength(0);
    expect(coolpay.checkoutSessions.reusable(stored(50, { amount: '254500', attempt: '3' }), 254500)).toBe(true);
    expect(coolpay.checkoutSessions.reusable(stored(50, { amount: '254501' }), 254500)).toBe(false);
  });

  it('counts a stored attempt given as text: attempt "3" and expired gives a key ending in -4', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup();
    // It used to restart at attempt 1, re-send `...-1`, and get the first (expired) session replayed.
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(-5, { amount: '254500', attempt: '3' }));
    expect(session).toMatchObject({ id: 'sess_new', amount: 254500, attempt: 4, reused: false });
    expect(calls[0]!.headers['idempotency-key']).toBe('order-KS-0412-254500-4');
  });

  it('round-trips through a store that keeps every field as text', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, [created('sess_1'), created('sess_2')]);
    const first = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS);
    const asText = (value: object) => Object.fromEntries(Object.entries(value).map(([key, field]) => [key, String(field)]));
    vi.setSystemTime(NOW + 30 * 60_000);
    expect(await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, asText(first))).toEqual({ ...first, reused: true });
    vi.setSystemTime(NOW + 50 * 60_000);
    const second = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, asText(first));
    expect(second).toMatchObject({ id: 'sess_2', attempt: 2, reused: false });
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([
      'order-KS-0412-254500-1',
      'order-KS-0412-254500-2',
    ]);
  });

  it('round-trips through JSON storage', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup();
    const first = await coolpay.checkoutSessions.forOrder(7, PARAMS);
    const fromDatabase: unknown = JSON.parse(JSON.stringify(first));
    vi.setSystemTime(NOW + 30 * 60_000);
    const again = await coolpay.checkoutSessions.forOrder(7, PARAMS, fromDatabase);
    expect(again).toEqual({ ...first, reused: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers['idempotency-key']).toBe('order-7-254500-1');
  });

  it('uses keyPrefix and passes the request options on', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, [created(), json(500, { errorCode: 'internal', message: 'Boom' })]);
    await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, null, { keyPrefix: 'toko-uji' });
    expect(calls[0]!.headers['idempotency-key']).toBe('toko-uji-KS-0412-254500-1');
    // maxRetries: 0 is honoured (one call for a 500), and an aborted signal stops the call before any request.
    await expect(coolpay.checkoutSessions.forOrder('KS-9', PARAMS, null, { maxRetries: 0 })).rejects.toBeInstanceOf(
      CoolPayServerError,
    );
    expect(calls).toHaveLength(2);
    await expect(
      coolpay.checkoutSessions.forOrder('KS-9', PARAMS, null, { signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(CoolPayAbortError);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['amount 0', 'KS-1', { ...PARAMS, amount: 0 }, {}, /params\.amount/],
    ['a fractional amount', 'KS-1', { ...PARAMS, amount: 10000.5 }, {}, /params\.amount/],
    ['an amount as text', 'KS-1', { ...PARAMS, amount: '10000' as unknown as number }, {}, /params\.amount/],
    ['an empty order id', '', PARAMS, {}, /orderId/],
    ['an order id with a space', 'KS 1', PARAMS, {}, /orderId/],
    ['an order id over 120 characters', 'x'.repeat(121), PARAMS, {}, /orderId/],
    ['a fractional order id', 1.5, PARAMS, {}, /orderId/],
    ['a prefix with a space', 'KS-1', PARAMS, { keyPrefix: 'my shop' }, /keyPrefix/],
    ['an empty prefix', 'KS-1', PARAMS, { keyPrefix: '' }, /keyPrefix/],
    ['a prefix over 60 characters', 'KS-1', PARAMS, { keyPrefix: 'p'.repeat(61) }, /keyPrefix/],
  ] as const)('refuses %s before any request', async (_label, orderId, params, options, message) => {
    const { coolpay, calls } = setup(TEST_KEY, []);
    await expect(coolpay.checkoutSessions.forOrder(orderId, params, null, options)).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  });

  it('reusable() answers the same question without a request', () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay } = setup(TEST_KEY, []);
    expect(coolpay.checkoutSessions.reusable(stored(20), 254500)).toBe(true);
    expect(coolpay.checkoutSessions.reusable(stored(19), 254500)).toBe(false);
    expect(coolpay.checkoutSessions.reusable(stored(50), 254501)).toBe(false);
    expect(coolpay.checkoutSessions.reusable(null, 254500)).toBe(false);
  });
});
