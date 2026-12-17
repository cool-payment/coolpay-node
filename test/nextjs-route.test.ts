// Runs examples/nextjs-route.ts (the README's App Router handler) with real Request objects.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateTestHeader } from '../src/index.js';
import { LIVE_KEY, TEST_KEY } from './helpers.js';

const SANDBOX_SECRET = 'cp_test_whsec_nextjs-route-test';
const LIVE_SECRET = 'cp_live_whsec_nextjs-route-test';

async function route(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return await import('../examples/nextjs-route.js');
}

function post(body: BodyInit, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/coolpay/callback', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    // Needed by undici for a stream body.
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

const payment = (sandbox: boolean) =>
  JSON.stringify({ event: 'payment.succeeded', reference: 'TEST-1', merchant_code: 'MRC-1', merchant_ref: 'A-1', amount: 50000, status: 'PAID', sandbox });

const withdrawal = JSON.stringify({ event: 'withdrawal.completed', reference: 'WD-1', status: 'COMPLETED', payment_number: 1, sandbox: false });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('examples/nextjs-route.ts', () => {
  const both = {
    COOLPAY_SECRET_KEY: TEST_KEY,
    COOLPAY_CALLBACK_SECRET: SANDBOX_SECRET,
    COOLPAY_CALLBACK_SECRET_OTHER_MODE: LIVE_SECRET,
  };

  it('accepts a sandbox callback in sandbox mode', async () => {
    const { POST } = await route(both);
    const body = payment(true);
    const res = await POST(post(body, { 'x-coolpay-signature': generateTestHeader(body, SANDBOX_SECRET) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
  });

  it('answers 401 when no secret verifies', async () => {
    const { POST } = await route(both);
    const body = payment(true);
    const res = await POST(post(body, { 'x-coolpay-signature': generateTestHeader(body, 'cp_test_whsec_other') }));
    expect(res.status).toBe(401);
  });

  it('answers 200 ignored for a live callback, a mismatched sandbox flag, and a live withdrawal', async () => {
    const { POST } = await route(both);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    for (const [body, secret] of [
      [payment(false), LIVE_SECRET],
      [payment(true), LIVE_SECRET],
      [payment(false), SANDBOX_SECRET],
      [withdrawal, LIVE_SECRET],
    ] as const) {
      const res = await POST(post(body, { 'x-coolpay-signature': generateTestHeader(body, secret) }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: true, ignored: 'other_mode' });
    }
    expect(info).toHaveBeenCalledTimes(4);
  });

  it('answers 200 ignored, with a log line, for payments of a payment link or an open payment code', async () => {
    const { POST } = await route(both);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    info.mockClear(); // the spy of an earlier test may still be in place
    const base = JSON.parse(payment(true)) as Record<string, unknown>;
    for (const extra of [
      { payment_link_id: 'lnk_1', payment_link_code: 'ABC123' },
      { payment_type: 'open', parent_reference: 'TEST-OPEN-1' },
      { event: 'payment.expired', status: 'EXPIRED', payment_link_id: 'lnk_1', payment_link_code: 'ABC123' },
    ]) {
      const body = JSON.stringify({ ...base, ...extra });
      const res = await POST(post(body, { 'x-coolpay-signature': generateTestHeader(body, SANDBOX_SECRET) }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: true, ignored: 'not_checkout' });
    }
    expect(info).toHaveBeenCalledTimes(3);
    // A checkout session payment of the same shape without those fields is processed.
    const body = payment(true);
    const res = await POST(post(body, { 'x-coolpay-signature': generateTestHeader(body, SANDBOX_SECRET) }));
    expect(await res.json()).toEqual({ received: true });
  });

  it('processes the withdrawal in live mode', async () => {
    const { POST } = await route({ ...both, COOLPAY_SECRET_KEY: LIVE_KEY, COOLPAY_CALLBACK_SECRET: LIVE_SECRET, COOLPAY_CALLBACK_SECRET_OTHER_MODE: SANDBOX_SECRET });
    const res = await POST(post(withdrawal, { 'x-coolpay-signature': generateTestHeader(withdrawal, LIVE_SECRET) }));
    expect(await res.json()).toEqual({ received: true });
  });

  it('refuses a body over 64 KB with 413, by Content-Length or while streaming', async () => {
    const { POST } = await route(both);
    const big = 'x'.repeat(64 * 1024 + 1);
    expect((await POST(post(big))).status).toBe(413);
    // A declared length over the limit is refused without reading the body at all.
    const declared = post('{}', { 'content-length': String(10 * 1024 * 1024) });
    expect(declared.headers.get('content-length')).toBe(String(10 * 1024 * 1024));
    expect((await POST(declared)).status).toBe(413);
    expect(declared.bodyUsed).toBe(false);

    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(16 * 1024));
        if (pulled > 1000) controller.close();
      },
    });
    const res = await POST(post(stream));
    expect(res.status).toBe(413);
    // It stopped reading right after the limit instead of buffering the whole stream.
    expect(pulled).toBeLessThan(10);
  });

  it('accepts a body of exactly 64 KB (then checks the signature)', async () => {
    const { POST } = await route(both);
    const body = payment(true).padEnd(64 * 1024, ' ');
    const res = await POST(post(body, { 'x-coolpay-signature': generateTestHeader(body, SANDBOX_SECRET) }));
    expect(res.status).toBe(200);
  });
});
