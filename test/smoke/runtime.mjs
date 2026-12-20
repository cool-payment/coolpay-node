// Runs the built package end to end with a fetch double, without a test framework, so it also runs on Node.js
// versions the dev toolchain does not support (CI: 18, 20, 22, 24). Covers what differs per runtime: the
// Idempotency-Key UUID source, AbortController/timers, Response parsing, and the portable HMAC.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import {
  CoolPay,
  CoolPayAbortError,
  CoolPayRateLimitError,
  CoolPaySignatureError,
  CoolPayTimeoutError,
  CoolPayValidationError,
  constructEvent,
  eventMode,
  verify,
  verifySignature,
} from '@cool-payment/node';

const KEY = 'cp_test_sk_runtimeSmoke0123456789abcdef';
const calls = [];
const answers = [];
const fetchDouble = async (url, init) => {
  calls.push({ url: String(url), init });
  const next = answers.shift();
  if (next === 'hang') {
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  }
  return new Response(JSON.stringify(next.body), {
    status: next.status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'req_smoke', ...(next.headers ?? {}) },
  });
};
const coolpay = new CoolPay(KEY, { fetch: fetchDouble, baseUrl: 'http://127.0.0.1:9' });

// Success, with a generated UUID Idempotency-Key (node:crypto fallback on Node.js 18).
answers.push({ status: 201, body: { id: 's1', token: 't1' } });
const session = await coolpay.checkoutSessions.create({ merchant_ref: 'A', amount: 10000, items: [{ name: 'X', qty: 1, price: 10000 }] });
assert.equal(session.token, 't1');
const headers = new Headers(calls[0].init.headers);
assert.match(headers.get('idempotency-key'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
assert.equal(headers.get('authorization'), `Bearer ${KEY}`);
assert.match(headers.get('user-agent'), /^CoolPay-Node\/1\.0\.1 \(Node\.js /);

// Error mapping and a retry after 429.
answers.push({ status: 429, body: { errorCode: 'rate_limited', message: 'Too many' }, headers: { 'retry-after': '0' } });
answers.push({ status: 422, body: { errorCode: 'amount_mismatch', message: 'Mismatch', details: { amount: 1 } } });
const error = await coolpay.checkoutSessions.create({ merchant_ref: 'A', amount: 10000, items: [] }, { idempotencyKey: 'k-1' }).catch((e) => e);
assert.ok(error instanceof CoolPayValidationError);
assert.equal(error.code, 'amount_mismatch');
assert.equal(error.requestId, 'req_smoke');
assert.equal(new Headers(calls[1].init.headers).get('idempotency-key'), 'k-1');
assert.equal(new Headers(calls[2].init.headers).get('idempotency-key'), 'k-1');
answers.push({ status: 429, body: { errorCode: 'rate_limited', message: 'Later' }, headers: { 'retry-after': '11' } });
const limited = await coolpay.paymentMethods.list().catch((e) => e);
assert.ok(limited instanceof CoolPayRateLimitError);
assert.equal(limited.retryAfter, 11);
assert.equal(calls.length, 4); // a Retry-After over 10 seconds is thrown at once, not waited for

// Timeout and abort.
answers.push('hang');
const timeout = await coolpay.paymentMethods.list({}, { timeoutMs: 50, maxRetries: 0 }).catch((e) => e);
assert.ok(timeout instanceof CoolPayTimeoutError);
answers.push('hang');
const controller = new AbortController();
setTimeout(() => controller.abort(), 20);
const aborted = await coolpay.paymentMethods.list({}, { signal: controller.signal }).catch((e) => e);
assert.ok(aborted instanceof CoolPayAbortError);

// Webhooks: the portable HMAC against node:crypto, as coolpay-be signs.
const secret = 'cp_test_whsec_runtimeSmoke';
const liveSecret = 'cp_live_whsec_runtimeSmoke';
for (let i = 0; i < 50; i++) {
  const body = JSON.stringify({ event: 'payment.succeeded', reference: `TEST-${i}`, status: 'PAID', sandbox: true, note: randomBytes(i * 7).toString('base64') });
  const header = `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
  assert.equal(verifySignature(body, header, secret), true);
  assert.equal(verifySignature(Buffer.from(body), header, secret), true);
  assert.equal(verifySignature(body + ' ', header, secret), false);
  assert.equal(constructEvent(body, header, secret).reference, `TEST-${i}`);
  // Both modes' secrets: the sandbox one verifies, and the body agrees with it.
  const event = constructEvent(body, header, [liveSecret, secret]);
  assert.equal(verify(body, header, [liveSecret, secret]), 'sandbox');
  assert.equal(eventMode(event), 'sandbox');
  assert.equal(verify(body + ' ', header, [liveSecret, secret]), null);
}
assert.throws(() => constructEvent('{}', 'sha256=00', secret), CoolPaySignatureError);
assert.throws(() => constructEvent('{}', 'sha256=00', ['', undefined]), TypeError);

console.log(`runtime ok on Node.js ${process.versions.node} (globalThis.crypto ${typeof globalThis.crypto?.randomUUID === 'function' ? 'present' : 'absent: node:crypto fallback'})`);
