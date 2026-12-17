// checkoutSessions.forOrder: one session per order, reused while it can still be paid, otherwise a new one with
// the next attempt number in the Idempotency-Key (CoolPay replays a key's stored answer for 24 hours).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CheckoutSessions,
  CoolPay,
  CoolPayAbortError,
  CoolPayConflictError,
  CoolPayServerError,
  CoolPayValidationError,
  type StoredCheckoutSession,
} from '../src/index.js';
import { apiError, json, LIVE_KEY, mockFetch, SESSION, TEST_KEY } from './helpers.js';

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

/** The `sessions` entry of a stored or created session. */
const entry = (session: { id: string; mode: string; expires_at: string }) => ({
  id: session.id,
  mode: session.mode,
  expires_at: session.expires_at,
});

/** The API answer for a new session, expiring an hour after NOW. */
const created = (id = 'sess_new') =>
  json(201, { ...SESSION, id, token: `tok_${id}`, expires_at: new Date(NOW + 3_600_000).toISOString() });

/** The API answer for a session replayed from an earlier request with the same key, expired `minutes` ago. */
const replayed = (minutes: number, id = 'sess_old') =>
  json(201, { ...SESSION, id, token: `tok_${id}`, expires_at: new Date(NOW - minutes * 60_000).toISOString() });

/** coolpay-be's answer for a key used with another body: 422 validation without details. */
const keyReused = () =>
  json(422, apiError(422, 'validation', 'This idempotency key was already used for a different request.'));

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
      sessions: [{ id: 'sess_new', mode: 'sandbox', expires_at: new Date(NOW + 3_600_000).toISOString() }],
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
    expect(session).toEqual({ ...stored(20), reused: true, sessions: [entry(stored(20))] });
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
    const live = { ...SESSION, id: 'sess_live', mode: 'live', expires_at: new Date(NOW + 3_600_000).toISOString() };
    const { coolpay, calls } = setup(LIVE_KEY, [json(201, live)]);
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
    expect(session).toEqual({ ...stored(50), amount: 254500, attempt: 3, reused: true, sessions: [entry(stored(50))] });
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

  it('moves to the next attempt when CoolPay refuses the key as used with another body', async () => {
    vi.useFakeTimers({ now: NOW });
    // Attempt 3 was created but its answer never stored; then the order changed at the same amount.
    const { coolpay, calls } = setup(TEST_KEY, [keyReused(), created()]);
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(-5, { attempt: 2 }));
    expect(session).toMatchObject({ id: 'sess_new', attempt: 4, reused: false });
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([
      'order-KS-0412-254500-3',
      'order-KS-0412-254500-4',
    ]);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
  });

  it('passes the refusal on after MAX_TRIES keys in one call', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, Array.from({ length: 6 }, keyReused));
    const error = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CoolPayValidationError);
    expect((error as CoolPayValidationError).isIdempotencyKeyReused()).toBe(true);
    expect(CheckoutSessions.MAX_TRIES).toBe(5);
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual(
      [1, 2, 3, 4, 5].map((attempt) => `order-KS-0412-254500-${attempt}`),
    );
  });

  it.each([
    ['a validation error with field issues', json(422, apiError(422, 'validation', 'Request validation failed', { details: { issues: [{ path: 'items.0.qty', message: 'Too small' }] } })), CoolPayValidationError],
    ['amount_mismatch', json(422, apiError(422, 'amount_mismatch', 'Items do not add up', { details: { amount: 254500 } })), CoolPayValidationError],
    ['a conflict while the first request still runs', json(409, apiError(409, 'conflict', 'A request with this idempotency key is still being processed.')), CoolPayConflictError],
  ] as const)('does not move to the next attempt for %s', async (_label, step, ErrorClass) => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, [step, created()]);
    const error = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, null, { maxRetries: 0 }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ErrorClass);
    expect(calls).toHaveLength(1);
  });

  it('moves to the next attempt when CoolPay replays a session that already expired', async () => {
    vi.useFakeTimers({ now: NOW });
    // The stored attempt was lost, so attempt 1 is sent again and CoolPay replays its expired session.
    const { coolpay, calls } = setup(TEST_KEY, [replayed(90), replayed(0, 'sess_old_2'), created()]);
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, null);
    expect(session).toMatchObject({ id: 'sess_new', attempt: 3, reused: false });
    expect(calls.map((call) => call.headers['idempotency-key'])).toEqual([
      'order-KS-0412-254500-1',
      'order-KS-0412-254500-2',
      'order-KS-0412-254500-3',
    ]);
  });

  it('moves on through a refused key and a replayed session in one call', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, [keyReused(), replayed(30), created()]);
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, stored(-1, { attempt: '7' }));
    expect(session).toMatchObject({ id: 'sess_new', attempt: 10 });
    expect(calls).toHaveLength(3);
  });

  it('hands out the fifth replayed session rather than calling CoolPay without end', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay, calls } = setup(TEST_KEY, Array.from({ length: 6 }, (_, i) => replayed(10, `sess_old_${i + 1}`)));
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS);
    expect(session).toMatchObject({ id: 'sess_old_5', attempt: 5, reused: false });
    expect(calls).toHaveLength(5);
    // The next call does not reuse it: it starts at attempt 6.
    expect(coolpay.checkoutSessions.reusable(session, 254500)).toBe(false);
  });

  it('keeps a replaced session in sessions, because its bills stay payable until its own expires_at', async () => {
    vi.useFakeTimers({ now: NOW });
    const secondEnd = new Date(NOW + 101 * 60_000).toISOString();
    const { coolpay, calls } = setup(TEST_KEY, [
      created('sess_1'),
      json(201, { ...SESSION, id: 'sess_2', token: 'tok_sess_2', expires_at: secondEnd }),
    ]);
    const first = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS);
    vi.setSystemTime(NOW + 41 * 60_000); // sess_1 has 19 minutes left: replaced, still payable
    const second = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, JSON.parse(JSON.stringify(first)));
    const again = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, JSON.parse(JSON.stringify(second)));

    const expected = [
      { id: 'sess_1', mode: 'sandbox', expires_at: new Date(NOW + 3_600_000).toISOString() },
      { id: 'sess_2', mode: 'sandbox', expires_at: secondEnd },
    ];
    expect(second).toMatchObject({ id: 'sess_2', attempt: 2, reused: false, sessions: expected });
    expect(again).toMatchObject({ id: 'sess_2', reused: true, sessions: expected });
    expect(calls).toHaveLength(2);
  });

  it('allEnded() is true only when every known session has passed its expires_at', () => {
    const { coolpay } = setup(TEST_KEY, []);
    const sessions = coolpay.checkoutSessions;
    const storedOrder = {
      ...stored(120, { id: 'sess_2', attempt: '2', amount: '254500' }), // text digits as some stores give them back
      sessions: [
        { id: 'sess_1', mode: 'sandbox', expires_at: new Date(NOW + 60 * 60_000).toISOString() },
        { id: 'sess_2', mode: 'sandbox', expires_at: new Date(NOW + 120 * 60_000).toISOString() },
      ],
    };
    expect(sessions.allEnded(storedOrder, NOW)).toBe(false); // both open
    expect(sessions.allEnded(storedOrder, NOW + 90 * 60_000)).toBe(false); // sess_1 ended, sess_2 still payable
    expect(sessions.allEnded(storedOrder, NOW + 120 * 60_000)).toBe(true); // exactly at the last end
    expect(sessions.allEnded(storedOrder, new Date(NOW + 121 * 60_000))).toBe(true);

    // Nothing known, or an end that cannot be read: never "ended".
    expect(sessions.allEnded(null, NOW)).toBe(false);
    expect(sessions.allEnded(undefined, NOW)).toBe(false);
    expect(sessions.allEnded({ sessions: [] }, NOW)).toBe(false);
    expect(sessions.allEnded({ attempt: '6' }, NOW)).toBe(false);
    expect(sessions.allEnded({ id: 'sess_x', expires_at: 'not a date' }, NOW + 1e12)).toBe(false);
    expect(sessions.allEnded({ ...storedOrder, sessions: [...storedOrder.sessions, { id: 'sess_3', expires_at: 'soon' }] }, NOW + 1e12)).toBe(false);
    expect(sessions.allEnded(storedOrder, Number.NaN)).toBe(false);
    // Data stored before the list existed: the current session alone.
    expect(sessions.allEnded(stored(-1), NOW)).toBe(true);
    expect(sessions.allEnded(stored(1), NOW)).toBe(false);
  });

  it('allEnded() never ends a live session by its clock while the client runs with a test key', () => {
    const at = NOW + 30 * 24 * 60 * 60_000; // a month later
    const live = { id: 'sess_live', mode: 'live', expires_at: new Date(NOW - 60 * 60_000).toISOString() };
    const sandbox = { id: 'sess_sbx', mode: 'sandbox', expires_at: new Date(NOW - 60 * 60_000).toISOString() };
    const unknown = { id: 'sess_old', mode: 'test', expires_at: new Date(NOW - 60 * 60_000).toISOString() };
    const testKey = setup(TEST_KEY, []).coolpay.checkoutSessions;
    const liveKey = setup(LIVE_KEY, []).coolpay.checkoutSessions;
    const order = (current: typeof live, list: (typeof live)[]) => ({ ...current, token: 'tok', amount: 254500, attempt: 2, sessions: list });

    // A test key cannot read a live session: real money is never cancelled on an assumption.
    expect(testKey.allEnded(order(live, [live]), at)).toBe(false);
    expect(testKey.allEnded({ ...live, token: 'tok' }, at)).toBe(false); // older data without a list
    // The same list under a live key ends by its clock.
    expect(liveKey.allEnded(order(live, [live]), at)).toBe(true);
    // A sandbox session under a live key still ends by its clock.
    expect(liveKey.allEnded(order(sandbox, [sandbox]), at)).toBe(true);
    // Mixed: one live session keeps a test-key client from calling the order ended; a live key decides by the clock.
    expect(testKey.allEnded(order(sandbox, [live, sandbox]), at)).toBe(false);
    expect(liveKey.allEnded(order(sandbox, [live, sandbox]), at)).toBe(true);
    expect(liveKey.allEnded(order(sandbox, [live, { ...sandbox, expires_at: new Date(at + 60_000).toISOString() }]), at)).toBe(false);
    // Sandbox and unknown modes (stored as '') keep the clock rule under a test key.
    expect(testKey.allEnded(order(sandbox, [sandbox]), at)).toBe(true);
    expect(testKey.allEnded(order(unknown, [unknown, sandbox]), at)).toBe(true);
  });

  it('allEnded() compares with the current time by default', () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay } = setup(TEST_KEY, []);
    expect(coolpay.checkoutSessions.allEnded(stored(1))).toBe(false);
    vi.setSystemTime(NOW + 60_000);
    expect(coolpay.checkoutSessions.allEnded(stored(1))).toBe(true);
  });

  it('keeps only the newest MAX_SESSIONS sessions', async () => {
    vi.useFakeTimers({ now: NOW });
    const list = Array.from({ length: CheckoutSessions.MAX_SESSIONS }, (_, i) => ({
      id: `sess_${i + 1}`,
      mode: 'sandbox',
      expires_at: new Date(NOW - 60 * 60_000).toISOString(),
    }));
    const { coolpay } = setup(TEST_KEY, [created('sess_21')]);
    const next = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, {
      ...stored(-60, { id: 'sess_20', attempt: 20 }),
      sessions: list,
    });
    expect(CheckoutSessions.MAX_SESSIONS).toBe(20);
    expect(next.sessions).toHaveLength(20);
    expect(next.sessions[0]!.id).toBe('sess_2');
    expect(next.sessions[19]!.id).toBe('sess_21');
    expect(next.attempt).toBe(21);
  });

  it('accepts stored data without a sessions list and adds the stored session to the new list', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay } = setup();
    const old = stored(10, { attempt: '3', amount: '254500' }); // stored before the list existed, digits as text
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, old);
    expect(session).toMatchObject({ id: 'sess_new', attempt: 4 });
    expect(session.sessions).toEqual([entry(old), entry({ id: 'sess_new', mode: 'sandbox', expires_at: new Date(NOW + 3_600_000).toISOString() })]);
  });

  it('skips malformed entries of a stored sessions list and keeps each id once', async () => {
    vi.useFakeTimers({ now: NOW });
    const { coolpay } = setup();
    const old = {
      ...stored(5),
      sessions: [
        null,
        'sess_x',
        { id: '', expires_at: 'x' },
        { id: 'sess_a', expires_at: 7 },
        { id: 'sess_b', mode: 'test', expires_at: '2026-12-16T09:00:00.000Z' },
        { id: 'sess_stored', mode: 'sandbox', expires_at: '2026-12-16T09:30:00.000Z' },
        { id: 'sess_b', mode: 'live', expires_at: '2026-12-16T09:45:00.000Z' },
      ],
    };
    const session = await coolpay.checkoutSessions.forOrder('KS-0412', PARAMS, old);
    expect(session.sessions.map((known) => [known.id, known.mode, known.expires_at])).toEqual([
      ['sess_b', '', '2026-12-16T09:00:00.000Z'],
      ['sess_stored', 'sandbox', '2026-12-16T09:30:00.000Z'],
      ['sess_new', 'sandbox', new Date(NOW + 3_600_000).toISOString()],
    ]);
    // A stored sessions list that is not a list is ignored; the stored session still counts.
    expect(coolpay.checkoutSessions.allEnded({ ...stored(-1), sessions: 'sess_1' }, NOW)).toBe(true);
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
