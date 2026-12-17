// The SDK against a real CoolPay API (local dev stack or sandbox). Uses only a sandbox key; creates a few test
// bills (well under the sandbox limit of 20 actions per minute).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CoolPay,
  CoolPayAuthenticationError,
  CoolPayConflictError,
  CoolPayNotFoundError,
  CoolPayPermissionError,
  CoolPayValidationError,
} from '../../src/index.js';

function loadEnv(): Record<string, string> {
  const file = process.env.COOLPAY_ENV_FILE;
  if (!file) throw new Error('Set COOLPAY_ENV_FILE to a sandbox merchant env file.');
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()]),
  );
}

const env = loadEnv();
if (!env.COOLPAY_SECRET_KEY?.startsWith('cp_test_sk_')) throw new Error('Live tests run with a sandbox key only.');
const baseUrl = env.COOLPAY_API_BASE ?? env.COOLPAY_DEV_API;
const coolpay = new CoolPay(env.COOLPAY_SECRET_KEY, { baseUrl, appInfo: { name: 'coolpay-node-live-test', version: '1.0.0' } });
const run = `LIVE-${Date.now().toString(36).toUpperCase()}`;

describe('live API', () => {
  it('lists payment methods and fees', async () => {
    const methods = await coolpay.paymentMethods.list({ include_unavailable: true });
    expect(methods.sandbox).toBe(true);
    expect(methods.items.map((m) => m.code)).toContain('va_bca');
    const fees = await coolpay.paymentMethods.fees({ amount: 50000, method: 'va_bca' });
    expect(fees.items[0]).toMatchObject({ method_code: 'va_bca', total_paid: 50000 });
    expect(fees.items[0]!.net_amount).toBe(50000 - fees.items[0]!.fee);
  });

  it('creates a checkout session, replays it for the same idempotency key, and reads it back', async () => {
    const params = { merchant_ref: `${run}-S`, amount: 50000, items: [{ name: 'Kopi Gayo', qty: 1, price: 50000 }] };
    const key = `${run}-S-50000`;
    const first = await coolpay.checkoutSessions.create(params, { idempotencyKey: key });
    const replay = await coolpay.checkoutSessions.create(params, { idempotencyKey: key });
    expect(first).toMatchObject({ status: 'open', mode: 'sandbox', merchant_ref: `${run}-S`, amount: 50000, shipping_fee: 0 });
    expect(replay.id).toBe(first.id);
    expect(replay.token).toBe(first.token);

    const other = await coolpay
      .checkoutSessions.create({ ...params, amount: 60000, items: [{ name: 'Kopi Gayo', qty: 1, price: 60000 }] }, { idempotencyKey: key })
      .catch((err: unknown) => err);
    expect(other).toBeInstanceOf(CoolPayValidationError);
    expect((other as CoolPayValidationError).code).toBe('validation');
    expect((other as CoolPayValidationError).isIdempotencyKeyReused()).toBe(true);

    const details = await coolpay.checkoutSessions.retrieve(first.id);
    expect(details).toMatchObject({ id: first.id, status: 'open', payment: null, merchant_ref: `${run}-S` });
  });

  it('forOrder reuses the stored session and creates a new one (next attempt) when too little time is left', async () => {
    const params = { merchant_ref: `${run}-F`, amount: 50000, items: [{ name: 'Kopi Gayo', qty: 1, price: 50000 }], expires_in: 3600 };
    const first = await coolpay.checkoutSessions.forOrder(`${run}-F`, params, null, { keyPrefix: 'live-test' });
    expect(first).toMatchObject({ amount: 50000, mode: 'sandbox', attempt: 1, reused: false });

    const reused = await coolpay.checkoutSessions.forOrder(`${run}-F`, params, JSON.parse(JSON.stringify(first)), { keyPrefix: 'live-test' });
    expect(reused).toEqual({ ...first, reused: true });

    // The same order once its session is about to expire: attempt 2 is a new key, so CoolPay creates a new
    // session instead of replaying the first answer.
    const nearlyExpired = { ...first, expires_at: new Date(Date.now() + 5 * 60_000).toISOString() };
    const second = await coolpay.checkoutSessions.forOrder(`${run}-F`, params, nearlyExpired, { keyPrefix: 'live-test' });
    expect(second).toMatchObject({ attempt: 2, reused: false, amount: 50000, mode: 'sandbox' });
    expect(second.id).not.toBe(first.id);
    expect(second.token).not.toBe(first.token);
    // The replaced session stays known: its bills can still be paid until its own expires_at.
    expect(second.sessions.map((known) => known.id)).toEqual([first.id, second.id]);
    expect(coolpay.checkoutSessions.allEnded(second)).toBe(false);
    expect(coolpay.checkoutSessions.allEnded(second, Date.parse(second.expires_at))).toBe(true);
    expect(Date.parse(second.expires_at) - Date.now()).toBeGreaterThan(50 * 60_000);
    expect((await coolpay.checkoutSessions.retrieve(second.id)).status).toBe('open');
  });

  it('maps amount_mismatch with its details', async () => {
    const error = await coolpay.checkoutSessions
      .create({ merchant_ref: `${run}-M`, amount: 50000, shipping_fee: 1000, items: [{ name: 'A', qty: 1, price: 50000 }] })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CoolPayValidationError);
    expect(error).toMatchObject({ status: 422, code: 'amount_mismatch', details: { amount: 50000, items_total: 50000, shipping_fee: 1000 } });
    expect((error as CoolPayValidationError).requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect((error as CoolPayValidationError).isIdempotencyKeyReused()).toBe(false);
  });

  it('forOrder moves to the next attempt when the key was already used with another body', async () => {
    // Attempt 1 was created but its answer never stored; then the order changed at the same amount.
    const order = `${run}-R`;
    const params = { merchant_ref: order, amount: 50000, items: [{ name: 'Kopi Gayo', qty: 1, price: 50000 }], expires_in: 3600 };
    const lost = await coolpay.checkoutSessions.create(params, { idempotencyKey: `live-test-${order}-50000-1` });
    const changed = { ...params, items: [{ name: 'Kopi Gayo giling', qty: 1, price: 50000 }] };
    const session = await coolpay.checkoutSessions.forOrder(order, changed, null, { keyPrefix: 'live-test' });
    expect(session).toMatchObject({ attempt: 2, reused: false, amount: 50000, mode: 'sandbox' });
    expect(session.id).not.toBe(lost.id);
    expect(await coolpay.checkoutSessions.retrieve(session.id)).toMatchObject({ status: 'open', merchant_ref: order });
  });

  it('creates and reads a direct VA bill, lists it, and refuses to close a closed bill', async () => {
    const bill = await coolpay.transactions.create(
      { method: 'va_bca', merchant_ref: `${run}-T`, amount: 25000 },
      { idempotencyKey: `${run}-T-25000` },
    );
    expect(bill).toMatchObject({ merchant_ref: `${run}-T`, payment_type: 'closed', method_code: 'va_bca', status: 'PENDING', amount: 25000, sandbox: true });
    expect(bill.instructions?.pay_code).toMatch(/^\d+$/);
    const again = await coolpay.transactions.retrieve(bill.reference);
    expect(again.reference).toBe(bill.reference);
    const page = await coolpay.transactions.list({ merchant_ref: `${run}-T`, limit: 5 });
    expect(page.data.map((t) => t.reference)).toEqual([bill.reference]);
    expect(page).toMatchObject({ has_more: false, next_cursor: null });
    const close = await coolpay.transactions.close(bill.reference).catch((err: unknown) => err);
    expect(close).toBeInstanceOf(CoolPayConflictError);
  });

  it('creates and closes an open payment code', async () => {
    const code = await coolpay.transactions.create({ method: 'va_bni', merchant_ref: `${run}-O`, payment_type: 'open' });
    expect(code).toMatchObject({ payment_type: 'open', status: 'PENDING', amount: null });
    const closed = await coolpay.transactions.close(code.reference, { idempotencyKey: `${run}-O-close` });
    expect(closed).toMatchObject({ reference: code.reference, status: 'CANCELED', instructions: null });
  });

  it('payment links: created for an approved merchant, 409 invalid_state for a draft one', async () => {
    // Payment links need an approved (active) merchant. The lab merchants are drafts, so this asserts the
    // documented refusal; with an approved sandbox merchant it creates and reads a link instead.
    const result = await coolpay.paymentLinks.create({ title: `Uji SDK ${run}`, amount: 15000 }).catch((err: unknown) => err);
    if (result instanceof CoolPayConflictError) {
      expect(result).toMatchObject({ status: 409, code: 'invalid_state', details: { reason: 'merchant_not_active' } });
      const missing = await coolpay.paymentLinks.retrieve('00000000-0000-7000-8000-000000000000').catch((err: unknown) => err);
      expect(missing).toBeInstanceOf(CoolPayNotFoundError);
      return;
    }
    const link = result as Awaited<ReturnType<typeof coolpay.paymentLinks.create>>;
    expect(link).toMatchObject({ amount: 15000, reusable: false, status: 'active', sandbox: true });
    expect((await coolpay.paymentLinks.retrieve(link.id)).url).toBe(link.url);
  });

  it('maps 401, 403, and 404 from the real API', async () => {
    const unknownKey = new CoolPay('cp_test_sk_thisKeyDoesNotExist000000000000000000000', { baseUrl, maxRetries: 0 });
    await expect(unknownKey.paymentMethods.list()).rejects.toBeInstanceOf(CoolPayAuthenticationError);
    const liveKey = new CoolPay('cp_live_sk_thisKeyDoesNotExist000000000000000000000', { baseUrl, maxRetries: 0 });
    const live = await liveKey.paymentMethods.list().catch((err: unknown) => err);
    // An unknown live key is just unknown (401); a real live key answers 403 live_mode_unavailable.
    expect(live instanceof CoolPayAuthenticationError || live instanceof CoolPayPermissionError).toBe(true);
    const missing = await coolpay.checkoutSessions.retrieve('00000000-0000-7000-8000-000000000000').catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(CoolPayNotFoundError);
    expect(missing).toMatchObject({ status: 404, code: 'not_found' });
  });
});
