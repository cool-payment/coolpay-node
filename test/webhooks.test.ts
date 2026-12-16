import { createHash, createHmac, randomBytes } from 'node:crypto';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { hmacSha256, nativeHmacSha256, portableHmacSha256, sha256, timingSafeEqual, toHex } from '../src/crypto.js';
import {
  constructEvent,
  CoolPay,
  CoolPayError,
  CoolPaySignatureError,
  eventMode,
  generateTestHeader,
  normalizeSecret,
  secretMode,
  verify,
  verifySignature,
  webhooks,
  type CallbackSecrets,
  type CoolPayEvent,
  type Mode,
  type PaymentEvent,
  type WithdrawalCompletedEvent,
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
    expect(CoolPay.webhooks.verify).toBe(verify);
    expect(CoolPay.webhooks.secretMode).toBe(secretMode);
    expect(CoolPay.webhooks.eventMode).toBe(eventMode);
    expect(CoolPay.webhooks.normalizeSecret).toBe(normalizeSecret);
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
    for (const body of ['[1,2]', 'null', '"payment.succeeded"', '{}']) {
      expect(() => constructEvent(body, generateTestHeader(body, BE_SECRET), BE_SECRET), body).toThrow(/not a CoolPay event/);
    }
    for (const field of ['event', 'reference', 'status']) {
      const parsed = JSON.parse(BE_BODY) as Record<string, unknown>;
      for (const value of [undefined, '', 7]) {
        const body = JSON.stringify({ ...parsed, [field]: value });
        const run = () => constructEvent(body, generateTestHeader(body, BE_SECRET), BE_SECRET);
        expect(run, `${field}=${String(value)}`).toThrow(CoolPayError);
        expect(run, `${field}=${String(value)}`).toThrow(`it has no "${field}"`);
      }
    }
  });

  it('generateTestHeader signs exactly like coolpay-be', () => {
    expect(generateTestHeader(BE_BODY, BE_SECRET)).toBe(BE_HEADER);
    expect(generateTestHeader(Buffer.from(BE_UNICODE_BODY), BE_SECRET)).toBe(BE_UNICODE_HEADER);
  });
});

const LIVE_SECRET = 'cp_live_whsec_unit-test-live-secret-not-real';
const LIVE_BODY = BE_BODY.replace('"TEST-0007"', '"LIVE-0007"').replace('"sandbox":true', '"sandbox":false');

describe('callback secrets of both modes', () => {
  const both = [BE_SECRET, LIVE_SECRET];

  it('constructEvent accepts a body signed by any secret in the list', () => {
    expect(constructEvent(BE_BODY, BE_HEADER, both).reference).toBe('TEST-0007');
    expect(constructEvent(LIVE_BODY, signCallback(LIVE_BODY, LIVE_SECRET), both).reference).toBe('LIVE-0007');
    expect(constructEvent(LIVE_BODY, signCallback(LIVE_BODY, LIVE_SECRET), [LIVE_SECRET]).reference).toBe('LIVE-0007');
  });

  it('constructEvent refuses a body no secret in the list signed, naming how many were tried', () => {
    const forged = signCallback(BE_BODY, 'cp_test_whsec_someone-else');
    let error: unknown;
    try {
      constructEvent(BE_BODY, forged, both);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(CoolPaySignatureError);
    expect((error as CoolPaySignatureError).reason).toBe('mismatch');
    expect((error as Error).message).toContain('any of the 2 callback secrets');
    expect((error as Error).message).not.toContain(BE_SECRET);
    expect((error as Error).message).not.toContain(LIVE_SECRET);
    // A live body signed with the sandbox secret is still refused by a live-only list.
    expect(() => constructEvent(BE_BODY, BE_HEADER, [LIVE_SECRET])).toThrow(CoolPaySignatureError);
  });

  it('skips empty, null, and undefined entries, so both environment variables can be passed as they are', () => {
    const secrets: CallbackSecrets = ['', BE_SECRET, undefined, null];
    expect(constructEvent(BE_BODY, BE_HEADER, secrets).reference).toBe('TEST-0007');
    expect(verify(BE_BODY, BE_HEADER, secrets)).toBe('sandbox');
    expect(verify(BE_BODY, BE_HEADER, [undefined, BE_SECRET])).toBe('sandbox');
  });

  it.each([
    ['an empty string', ''],
    ['an empty list', []],
    ['a list of empty entries', ['', undefined, null]],
    ['undefined', undefined as unknown as string],
    ['null', null as unknown as string],
  ])('treats %s as a configuration error, not as a bad signature', (_label, secrets) => {
    for (const run of [() => constructEvent(BE_BODY, BE_HEADER, secrets), () => verify(BE_BODY, BE_HEADER, secrets)]) {
      expect(run).toThrow(TypeError);
      expect(run).toThrow(/no callback secret is configured/);
      expect(run).not.toThrow(CoolPaySignatureError);
    }
  });

  it('refuses a list entry that is not a string or is a secret API key', () => {
    expect(() => constructEvent(BE_BODY, BE_HEADER, [BE_SECRET, 7 as unknown as string])).toThrow(/string or a list of strings/);
    expect(() => constructEvent(BE_BODY, BE_HEADER, [BE_SECRET, 'cp_live_sk_abc'])).toThrow(/secret API key/);
  });

  it('verify returns the mode of the secret that signed the body, in any order', () => {
    const liveHeader = signCallback(LIVE_BODY, LIVE_SECRET);
    expect(verify(BE_BODY, BE_HEADER, both)).toBe('sandbox');
    expect(verify(BE_BODY, BE_HEADER, [...both].reverse())).toBe('sandbox');
    expect(verify(LIVE_BODY, liveHeader, both)).toBe('live');
    expect(verify(LIVE_BODY, liveHeader, [...both].reverse())).toBe('live');
    expect(verify(Buffer.from(LIVE_BODY), liveHeader, LIVE_SECRET)).toBe('live');
  });

  it.each([
    ['a wrong signature', `sha256=${'0'.repeat(64)}`],
    ['a missing header', undefined],
    ['an empty header', ''],
    ['a malformed header', 'sha256=abc'],
  ])('verify returns null for %s', (_label, header) => {
    expect(verify(BE_BODY, header, both)).toBeNull();
  });

  it('verify refuses a secret whose mode cannot be told, even when another secret matches', () => {
    for (const secrets of [[BE_SECRET, 'my-own-secret'], ['whsec_abc'], [BE_SECRET, 'cp_live_whsec_']]) {
      expect(() => verify(BE_BODY, BE_HEADER, secrets)).toThrow(/cp_test_whsec_ \(sandbox\) or cp_live_whsec_ \(live\)/);
    }
  });

  it('verifySignature keeps working with one secret', () => {
    expect(verifySignature(BE_BODY, BE_HEADER, BE_SECRET)).toBe(true);
    expect(verifySignature(BE_BODY, BE_HEADER, LIVE_SECRET)).toBe(false);
    expect(verifySignature(LIVE_BODY, signCallback(LIVE_BODY, LIVE_SECRET), LIVE_SECRET)).toBe(true);
  });
});

describe('whitespace around and inside the callback secret', () => {
  it.each([
    ['a trailing LF', `${BE_SECRET}\n`],
    ['a trailing CRLF', `${BE_SECRET}\r\n`],
    ['spaces and a tab around it', ` \t${BE_SECRET} \t`],
  ])('ignores %s in every helper', (_label, pasted) => {
    // A secret read with its line break (for example `echo ... | vercel env add`) used to pass secretMode() and then
    // fail every callback with 401, which holds the merchant's callback queue for about an hour.
    expect(normalizeSecret(pasted)).toBe(BE_SECRET);
    expect(generateTestHeader(BE_BODY, pasted)).toBe(BE_HEADER);
    expect(verifySignature(BE_BODY, BE_HEADER, pasted)).toBe(true);
    expect(constructEvent(BE_BODY, BE_HEADER, pasted).reference).toBe('TEST-0007');
    expect(constructEvent(BE_BODY, BE_HEADER, ['', pasted]).reference).toBe('TEST-0007');
    expect(constructEvent(LIVE_BODY, signCallback(LIVE_BODY, LIVE_SECRET), [pasted, `${LIVE_SECRET}\n`]).reference).toBe(
      'LIVE-0007',
    );
    expect(verify(BE_BODY, BE_HEADER, [pasted])).toBe('sandbox');
    expect(secretMode(pasted)).toBe('sandbox');
  });

  it('counts a blank secret as none', () => {
    expect(normalizeSecret(' \r\n')).toBe('');
    expect(normalizeSecret(undefined)).toBe('');
    expect(normalizeSecret(null)).toBe('');
    expect(secretMode('\n')).toBeNull();
    expect(() => verifySignature(BE_BODY, BE_HEADER, '\n')).toThrow(/callback secret is empty/);
    expect(() => generateTestHeader(BE_BODY, ' \t')).toThrow(/callback secret is empty/);
    for (const secrets of [' \n', [' \n', '\r\n'], ['\t', undefined]]) {
      expect(() => constructEvent(BE_BODY, BE_HEADER, secrets)).toThrow(/no callback secret is configured/);
      expect(() => verify(BE_BODY, BE_HEADER, secrets)).toThrow(/no callback secret is configured/);
    }
    // A blank other-mode secret is skipped like an empty one.
    expect(verify(BE_BODY, BE_HEADER, [BE_SECRET, '  \n'])).toBe('sandbox');
  });

  it.each([
    ['a space inside', 'cp_test_whsec_dGVzdC1j YWxsYmFjaw'],
    ['a line break inside', 'cp_test_whsec_dGVzdC1j\nYWxsYmFjaw'],
    ['a CRLF inside', 'cp_test_whsec_dGVzdC1j\r\nYWxsYmFjaw'],
    ['a tab inside', 'cp_test_whsec_dGVzdC1j\tYWxsYmFjaw'],
    ['a no-break space inside', 'cp_test_whsec_dGVzdC1j\u00a0YWxsYmFjaw'],
    ['a control character inside', 'cp_test_whsec_dGVzdC1j\u0000YWxsYmFjaw'],
  ])('treats a secret with %s as a configuration error that never shows the secret', (_label, broken) => {
    expect(secretMode(broken)).toBeNull();
    const calls = [
      () => normalizeSecret(broken),
      () => generateTestHeader(BE_BODY, broken),
      () => verifySignature(BE_BODY, BE_HEADER, broken),
      // Even when another configured secret would verify the body: the configuration has to be fixed.
      () => constructEvent(BE_BODY, BE_HEADER, [BE_SECRET, broken]),
      () => verify(BE_BODY, BE_HEADER, [BE_SECRET, broken]),
    ];
    for (const call of calls) {
      let error: unknown;
      try {
        call();
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect(error).not.toBeInstanceOf(CoolPaySignatureError);
      expect((error as Error).message).toContain('whitespace or a line break inside');
      expect((error as Error).message).not.toContain('YWxsYmFjaw');
      expect((error as Error).message).not.toContain('dGVzdC1j');
    }
  });
});

describe('secretMode and eventMode', () => {
  it.each([
    ['cp_test_whsec_abc', 'sandbox'],
    ['cp_live_whsec_abc', 'live'],
    ['  cp_live_whsec_abc\n', 'live'],
    ['cp_live_whsec_a bc', null],
    [' \n', null],
    ['cp_test_whsec_', null],
    ['cp_live_whsec_', null],
    ['cp_test_sk_abc', null],
    ['cp_live_sk_abc', null],
    ['whsec_abc', null],
    ['', null],
    [undefined, null],
  ] as const)('secretMode(%j) is %j', (secret, mode) => {
    expect(secretMode(secret as string)).toBe(mode);
  });

  it.each([
    [{ sandbox: true }, 'sandbox'],
    [{ sandbox: false }, 'live'],
    [{}, null],
    [{ sandbox: 'true' }, null],
    [{ sandbox: 1 }, null],
    [{ sandbox: null }, null],
    [null, null],
    [undefined, null],
  ] as const)('eventMode(%j) is %j', (event, mode) => {
    expect(eventMode(event)).toBe(mode);
  });

  it('eventMode reads the flag of a typed event', () => {
    expect(eventMode(constructEvent(BE_BODY, BE_HEADER, BE_SECRET))).toBe('sandbox');
    expectTypeOf(eventMode).returns.toEqualTypeOf<Mode | null>();
  });
});

describe('the documented callback pattern', () => {
  type Outcome = 401 | 'other_mode' | 'mode_mismatch' | 'process';

  /** The README's handler, without the order lookup. */
  function handle(rawBody: string, header: string | undefined, secrets: CallbackSecrets, activeMode: Mode): Outcome {
    let event: CoolPayEvent;
    try {
      event = constructEvent(rawBody, header, secrets);
    } catch (err) {
      if (err instanceof CoolPaySignatureError) return 401;
      throw err;
    }
    const mode = verify(rawBody, header, secrets);
    if (mode !== activeMode) return 'other_mode';
    if (eventMode(event) !== mode) return 'mode_mismatch';
    return 'process';
  }

  const sandboxBody = (sandbox: unknown) => BE_BODY.replace('"sandbox":true', `"sandbox":${JSON.stringify(sandbox)}`);

  it('processes a sandbox callback in sandbox mode', () => {
    expect(handle(BE_BODY, BE_HEADER, [BE_SECRET, LIVE_SECRET], 'sandbox')).toBe('process');
    expect(handle(BE_BODY, BE_HEADER, [BE_SECRET], 'sandbox')).toBe('process');
  });

  it('ignores (200) a sandbox callback while the shop runs live, instead of refusing it', () => {
    expect(handle(BE_BODY, BE_HEADER, [LIVE_SECRET, BE_SECRET], 'live')).toBe('other_mode');
  });

  it('ignores (200) a live callback while the shop runs in sandbox', () => {
    expect(handle(LIVE_BODY, signCallback(LIVE_BODY, LIVE_SECRET), [BE_SECRET, LIVE_SECRET], 'sandbox')).toBe('other_mode');
  });

  it('ignores a body whose sandbox flag disagrees with the secret that signed it', () => {
    // Signed with the sandbox secret but claims to be live: never let it mark a live order paid.
    for (const flag of [false, null, 'true', undefined]) {
      const body = flag === undefined ? BE_BODY.replace(',"sandbox":true', '') : sandboxBody(flag);
      expect(handle(body, signCallback(body, BE_SECRET), [BE_SECRET, LIVE_SECRET], 'sandbox'), String(flag)).toBe('mode_mismatch');
    }
    // Signed with the live secret but claims to be a sandbox payment.
    const liveSigned = sandboxBody(true).replace('"TEST-0007"', '"LIVE-0008"');
    expect(handle(liveSigned, signCallback(liveSigned, LIVE_SECRET), [LIVE_SECRET, BE_SECRET], 'live')).toBe('mode_mismatch');
  });

  it('answers 401 only when no secret verifies', () => {
    expect(handle(BE_BODY, signCallback(BE_BODY, 'cp_test_whsec_forged'), [BE_SECRET, LIVE_SECRET], 'sandbox')).toBe(401);
    expect(handle(BE_BODY, undefined, [BE_SECRET, LIVE_SECRET], 'sandbox')).toBe(401);
    // Without the other mode's secret a live callback is refused: the reason to configure both.
    expect(handle(LIVE_BODY, signCallback(LIVE_BODY, LIVE_SECRET), [BE_SECRET], 'sandbox')).toBe(401);
  });
});

// coolpay-be withdrawalCompletedBody (src/modules/withdrawal/withdrawal-callback.ts), key for key, as in
// docs/withdrawals.md. Signed with the LIVE callback secret.
const WITHDRAWAL_BODY =
  '{"event":"withdrawal.completed","reference":"WD-20261121-AB12CD","merchant_code":"MRC-1041277","amount":363144,' +
  '"fee":2000,"fee_bearer":"merchant","transfer_amount":361144,"bank_code":"BCA","account_last4":"4821",' +
  '"status":"COMPLETED","transfer_date":"2026-11-21","paid_at":"2026-11-21T08:12:00.000Z","payment_number":1,' +
  '"sandbox":false}';

describe('withdrawal.completed', () => {
  it('is typed as a withdrawal, not as a payment event', () => {
    const event = constructEvent(WITHDRAWAL_BODY, signCallback(WITHDRAWAL_BODY, LIVE_SECRET), [BE_SECRET, LIVE_SECRET]);
    expect(event).toEqual(JSON.parse(WITHDRAWAL_BODY));
    expect(event).not.toHaveProperty('merchant_ref');
    expect(event).not.toHaveProperty('method');
    expect(event).not.toHaveProperty('total_paid');
    switch (event.event) {
      case 'withdrawal.completed':
        expectTypeOf(event).toEqualTypeOf<WithdrawalCompletedEvent>();
        expectTypeOf(event.payment_number).toEqualTypeOf<number>();
        expectTypeOf(event).not.toHaveProperty('merchant_ref');
        expectTypeOf(event).not.toHaveProperty('method');
        expect(event.payment_number).toBe(1);
        break;
      default:
        expectTypeOf(event).toEqualTypeOf<PaymentEvent>();
        throw new Error('narrowed to a payment event');
    }
  });

  it('is a live callback: ignored by a sandbox shop that has the live secret, 401 for one that does not', () => {
    const header = signCallback(WITHDRAWAL_BODY, LIVE_SECRET);
    const event = constructEvent(WITHDRAWAL_BODY, header, [BE_SECRET, LIVE_SECRET]);
    expect(verify(WITHDRAWAL_BODY, header, [BE_SECRET, LIVE_SECRET])).toBe('live');
    expect(eventMode(event)).toBe('live');
    expect(() => constructEvent(WITHDRAWAL_BODY, header, BE_SECRET)).toThrow(CoolPaySignatureError);
  });

  it('CoolPayEvent narrows on every known event', () => {
    expectTypeOf<CoolPayEvent['event']>().toEqualTypeOf<
      'payment.succeeded' | 'payment.failed' | 'payment.expired' | 'withdrawal.completed'
    >();
    expectTypeOf<Extract<CoolPayEvent, { event: 'payment.failed' }>['merchant_ref']>().toEqualTypeOf<string | null>();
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
      expect(toHex(portableHmacSha256(key, body))).toBe(createHmac('sha256', key).update(body).digest('hex'));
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
  ])('RFC 4231 vector %#, on both paths', (keyHex, dataHex, expected) => {
    const key = Buffer.from(keyHex, 'hex');
    const data = Buffer.from(dataHex, 'hex');
    expect(toHex(portableHmacSha256(key, data))).toBe(expected);
    expect(toHex(nativeHmacSha256(key, data)!)).toBe(expected);
    expect(toHex(hmacSha256(key, data))).toBe(expected);
  });

  it('the node:crypto path gives the same bytes as the portable path', () => {
    for (let i = 0; i < 300; i++) {
      const key = randomBytes(i % 160);
      const body = randomBytes((i * 53) % 3000);
      const portable = portableHmacSha256(key, body);
      const native = nativeHmacSha256(key, body);
      expect(native).not.toBeNull();
      expect(toHex(native!)).toBe(toHex(portable));
      expect(toHex(hmacSha256(key, body))).toBe(toHex(portable));
    }
    const big = randomBytes(1024 * 1024 + 5);
    expect(toHex(nativeHmacSha256(Buffer.from('k'), big)!)).toBe(toHex(portableHmacSha256(Buffer.from('k'), big)));
  });

  it('timingSafeEqual compares length and every byte', () => {
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
  });
});
