import { createHash, createHmac, randomBytes } from 'node:crypto';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { hmacSha256, sha256, timingSafeEqual, toHex } from '../src/crypto.js';
import {
  constructEvent,
  CoolPay,
  CoolPayError,
  CoolPaySignatureError,
  generateTestHeader,
  verifySignature,
  webhooks,
  type CoolPayEvent,
} from '../src/index.js';

// Produced by coolpay-be's own `paymentCallbackBody` and `signCallback`
// (src/modules/integration/merchant-callback.ts and api-key.ts), with a made-up secret.
const BE_SECRET = 'cp_test_whsec_unit-test-vector-not-a-real-secret';
const BE_BODY =
  '{"event":"payment.succeeded","reference":"TEST-0007","merchant_code":"MRC-7606899","merchant_ref":"WC-123",' +
  '"amount":50000,"fee":4000,"total_paid":50000,"method":"VA_BCA","status":"PAID","paid_at":"2026-12-16T01:02:03.000Z",' +
  '"sandbox":true}';
const BE_HEADER = 'sha256=da96b6c134e6a9c291ede6b0fa6cf1d5fdd3d1ca6076c3723b484ee19f21a8e4';
const BE_UNICODE_BODY =
  '{"event":"payment.expired","reference":"TEST-0008","merchant_code":"MRC-7606899","merchant_ref":"Pesanan “Kue” ☕ é",' +
  '"amount":125000,"fee":1375,"total_paid":125000,"method":"QRIS","status":"EXPIRED","paid_at":null,"sandbox":true,' +
  '"payment_link_id":"lnk_1","payment_link_code":"ABC123"}';
const BE_UNICODE_HEADER = 'sha256=854a40504cf097258562b58faa4670df86af0d15ce674c8eaaab35e700c7270b';

/** coolpay-be signCallback, line for line. */
function signCallback(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

describe('verifySignature', () => {
  it('accepts the coolpay-be vectors as string, Buffer, and Uint8Array', () => {
    for (const [body, header] of [
      [BE_BODY, BE_HEADER],
      [BE_UNICODE_BODY, BE_UNICODE_HEADER],
    ] as const) {
      expect(signCallback(body, BE_SECRET)).toBe(header);
      expect(verifySignature(body, header, BE_SECRET)).toBe(true);
      expect(verifySignature(Buffer.from(body, 'utf8'), header, BE_SECRET)).toBe(true);
      expect(verifySignature(new Uint8Array(Buffer.from(body, 'utf8')), header, BE_SECRET)).toBe(true);
    }
  });

  it('is the same function as CoolPay.webhooks and the webhooks export', () => {
    expect(CoolPay.webhooks.verifySignature).toBe(verifySignature);
    expect(webhooks.constructEvent).toBe(constructEvent);
    expect(CoolPay.webhooks.SIGNATURE_HEADER).toBe('X-CoolPay-Signature');
  });

  it('rejects a tampered body', () => {
    expect(verifySignature(BE_BODY.replace('50000,"fee"', '5000,"fee"'), BE_HEADER, BE_SECRET)).toBe(false);
    expect(verifySignature(`${BE_BODY} `, BE_HEADER, BE_SECRET)).toBe(false);
    // Re-serialised JSON is a different byte string: always verify the raw body.
    expect(verifySignature(JSON.stringify(JSON.parse(BE_BODY), null, 2), BE_HEADER, BE_SECRET)).toBe(false);
  });

  it('rejects the wrong secret', () => {
    expect(verifySignature(BE_BODY, BE_HEADER, 'cp_test_whsec_another-secret')).toBe(false);
    expect(verifySignature(BE_BODY, BE_HEADER, `${BE_SECRET}x`)).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['no prefix', BE_HEADER.slice('sha256='.length)],
    ['other algorithm', BE_HEADER.replace('sha256=', 'sha1=')],
    ['short', BE_HEADER.slice(0, -2)],
    ['long', `${BE_HEADER}00`],
    ['not hex', BE_HEADER.slice(0, -1) + 'g'],
    ['two signatures', `${BE_HEADER},${BE_HEADER}`],
    ['forged zeros (coolpay-be FORGED_SIGNATURE)', `sha256=${'0'.repeat(64)}`],
    ['array', [BE_HEADER] as unknown as string],
  ])('rejects a %s header', (_label, header) => {
    expect(verifySignature(BE_BODY, header, BE_SECRET)).toBe(false);
  });

  it('tolerates surrounding whitespace and upper-case hex', () => {
    expect(verifySignature(BE_BODY, `  ${BE_HEADER} `, BE_SECRET)).toBe(true);
    expect(verifySignature(BE_BODY, `sha256=${BE_HEADER.slice(7).toUpperCase()}`, BE_SECRET)).toBe(true);
  });

  it('throws on programming errors instead of answering false', () => {
    expect(() => verifySignature(JSON.parse(BE_BODY) as string, BE_HEADER, BE_SECRET)).toThrow(/express\.raw/);
    expect(() => verifySignature(BE_BODY, BE_HEADER, '')).toThrow(/callback secret is empty/);
    expect(() => verifySignature(BE_BODY, BE_HEADER, undefined as unknown as string)).toThrow(TypeError);
    expect(() => verifySignature(BE_BODY, BE_HEADER, 'cp_test_sk_abc')).toThrow(/secret API key/);
  });

  it('accepts a Buffer that is a slice of a larger pool', () => {
    const pool = Buffer.from(`xxxx${BE_BODY}yyyy`, 'utf8');
    const slice = pool.subarray(4, pool.length - 4);
    expect(verifySignature(slice, BE_HEADER, BE_SECRET)).toBe(true);
  });
});

describe('constructEvent', () => {
  it('returns the typed event', () => {
    const event = constructEvent(Buffer.from(BE_BODY), BE_HEADER, BE_SECRET);
    expect(event).toEqual({
      event: 'payment.succeeded',
      reference: 'TEST-0007',
      merchant_code: 'MRC-7606899',
      merchant_ref: 'WC-123',
      amount: 50000,
      fee: 4000,
      total_paid: 50000,
      method: 'VA_BCA',
      status: 'PAID',
      paid_at: '2026-12-16T01:02:03.000Z',
      sandbox: true,
    });
    expectTypeOf(event).toEqualTypeOf<CoolPayEvent>();
    if (event.event === 'payment.succeeded') {
      expectTypeOf(event.status).toEqualTypeOf<'PAID'>();
      expectTypeOf(event.paid_at).toEqualTypeOf<string>();
    }
    const expired = constructEvent(BE_UNICODE_BODY, BE_UNICODE_HEADER, BE_SECRET);
    expect(expired).toMatchObject({ event: 'payment.expired', status: 'EXPIRED', paid_at: null, payment_link_code: 'ABC123' });
    expect(expired.merchant_ref).toBe('Pesanan “Kue” ☕ é');
  });

  it.each([
    ['missing_header', undefined],
    ['malformed_header', 'sha256=abc'],
    ['mismatch', `sha256=${'0'.repeat(64)}`],
  ] as const)('throws CoolPaySignatureError with reason %s', (reason, header) => {
    let error: unknown;
    try {
      constructEvent(BE_BODY, header, BE_SECRET);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(CoolPaySignatureError);
    expect(error).toBeInstanceOf(CoolPayError);
    expect((error as CoolPaySignatureError).reason).toBe(reason);
    expect((error as Error).message).not.toContain(BE_SECRET);
  });

  it('refuses a signed body that is not a CoolPay event', () => {
    const notJson = 'not json';
    expect(() => constructEvent(notJson, generateTestHeader(notJson, BE_SECRET), BE_SECRET)).toThrow(/not valid JSON/);
    const array = '[1,2]';
    expect(() => constructEvent(array, generateTestHeader(array, BE_SECRET), BE_SECRET)).toThrow(/not a CoolPay event/);
  });

  it('generateTestHeader signs exactly like coolpay-be', () => {
    expect(generateTestHeader(BE_BODY, BE_SECRET)).toBe(BE_HEADER);
    expect(generateTestHeader(Buffer.from(BE_UNICODE_BODY), BE_SECRET)).toBe(BE_UNICODE_HEADER);
  });
});

describe('portable SHA-256 and HMAC', () => {
  it('matches node:crypto for every length around the block boundaries', () => {
    for (let length = 0; length <= 300; length++) {
      const data = randomBytes(length);
      expect(toHex(sha256(data))).toBe(createHash('sha256').update(data).digest('hex'));
    }
  });

  it('matches node:crypto HMAC for random keys and bodies, including keys over 64 bytes', () => {
    for (let i = 0; i < 200; i++) {
      const key = randomBytes(i % 150);
      const body = randomBytes((i * 37) % 2000);
      expect(toHex(hmacSha256(key, body))).toBe(createHmac('sha256', key).update(body).digest('hex'));
    }
  });

  it('hashes a 1 MB body correctly', () => {
    const data = randomBytes(1024 * 1024 + 3);
    expect(toHex(sha256(data))).toBe(createHash('sha256').update(data).digest('hex'));
  });

  // RFC 4231 test cases 1, 2, 6, and 7.
  it.each([
    ['0b'.repeat(20), Buffer.from('Hi There').toString('hex'), 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'],
    [
      Buffer.from('Jefe').toString('hex'),
      Buffer.from('what do ya want for nothing?').toString('hex'),
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    ],
    [
      'aa'.repeat(131),
      Buffer.from('Test Using Larger Than Block-Size Key - Hash Key First').toString('hex'),
      '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54',
    ],
    [
      'aa'.repeat(131),
      Buffer.from(
        'This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.',
      ).toString('hex'),
      '9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2',
    ],
  ])('RFC 4231 vector %#', (keyHex, dataHex, expected) => {
    expect(toHex(hmacSha256(Buffer.from(keyHex, 'hex'), Buffer.from(dataHex, 'hex')))).toBe(expected);
  });

  it('timingSafeEqual compares length and every byte', () => {
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
  });
});
