import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CoolPay, CoolPayApiError, isLoopbackHost, VERSION } from '../src/index.js';
import { apiError, json, LIVE_KEY, mockFetch, SESSION, TEST_KEY } from './helpers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('constructor', () => {
  it('derives the mode from the key prefix', () => {
    expect(new CoolPay(TEST_KEY).mode).toBe('sandbox');
    expect(new CoolPay(LIVE_KEY).mode).toBe('live');
  });

  it('uses the documented defaults', () => {
    const coolpay = new CoolPay(TEST_KEY);
    expect(coolpay.baseUrl).toBe('https://api.coolpay.id');
    expect(coolpay.timeoutMs).toBe(30_000);
    expect(coolpay.maxRetries).toBe(2);
  });

  it.each([
    ['empty', ''],
    ['publishable-looking', 'cp_test_pk_abc'],
    ['callback secret', 'cp_test_whsec_abcdef'],
    ['live callback secret', 'cp_live_whsec_abcdef'],
    ['trailing newline', `${TEST_KEY}\n`],
    ['prefix only', 'cp_test_sk_'],
    ['other vendor', 'sk_test_abcdef'],
  ])('refuses a bad key (%s) without echoing it', (_label, key) => {
    let error: unknown;
    try {
      new CoolPay(key);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(TypeError);
    const message = (error as Error).message;
    expect(message).toMatch(/cp_test_sk_|cp_live_sk_|secret API key/);
    if (key.length > 12) expect(message).not.toContain(key.trim());
  });

  it('says plainly when the callback secret is passed as the API key', () => {
    expect(() => new CoolPay('cp_test_whsec_abcdef')).toThrow(/callback secret/);
  });

  it('refuses a non-string key', () => {
    expect(() => new CoolPay(undefined as unknown as string)).toThrow(TypeError);
  });

  it('validates baseUrl, timeoutMs and maxRetries', () => {
    expect(() => new CoolPay(TEST_KEY, { baseUrl: 'api.coolpay.id' })).toThrow(/absolute/);
    expect(() => new CoolPay(TEST_KEY, { baseUrl: 'ftp://api.coolpay.id' })).toThrow(/http/);
    expect(() => new CoolPay(TEST_KEY, { baseUrl: 'https://user:pw@api.coolpay.id' })).toThrow(/credentials/);
    expect(() => new CoolPay(TEST_KEY, { timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => new CoolPay(TEST_KEY, { maxRetries: -1 })).toThrow(/maxRetries/);
    expect(() => new CoolPay(TEST_KEY, { maxRetries: 1.5 })).toThrow(/maxRetries/);
    expect(new CoolPay(TEST_KEY, { baseUrl: 'http://127.0.0.1:3043/' }).baseUrl).toBe('http://127.0.0.1:3043');
  });

  it.each([
    'http://api.coolpay.id',
    'http://api-local.coolpay.id',
    'http://10.0.0.5:3043',
    'http://127.0.0.2:3043',
    'http://localhost.example.com',
    'http://[::2]:3043',
  ])('refuses plain http to %s: the secret key travels in every request', (baseUrl) => {
    expect(() => new CoolPay(TEST_KEY, { baseUrl })).toThrow(/must use https/);
    expect(() => new CoolPay(TEST_KEY, { baseUrl })).toThrow(/localhost, 127\.0\.0\.1, and ::1/);
  });

  it.each([
    ['https://api.coolpay.id', 'https://api.coolpay.id'],
    ['https://api-local.coolpay.id/', 'https://api-local.coolpay.id'],
    ['http://localhost:3043', 'http://localhost:3043'],
    ['http://LOCALHOST:3043/', 'http://localhost:3043'],
    ['http://127.0.0.1:3043', 'http://127.0.0.1:3043'],
    ['http://[::1]:3043', 'http://[::1]:3043'],
  ])('accepts %s', (baseUrl, normalized) => {
    expect(new CoolPay(TEST_KEY, { baseUrl }).baseUrl).toBe(normalized);
  });

  it('isLoopbackHost knows the three loopback hosts only', () => {
    for (const host of ['localhost', 'LocalHost', '127.0.0.1', '::1', '[::1]']) expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ['127.0.0.2', '0.0.0.0', 'localhost.example.com', 'api.coolpay.id', '::2', '']) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });

  it('requires a fetch implementation', () => {
    const original = globalThis.fetch;
    // @ts-expect-error simulate a runtime without fetch
    delete globalThis.fetch;
    try {
      expect(() => new CoolPay(TEST_KEY)).toThrow(/fetch/);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('keeps VERSION equal to package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
    expect(CoolPay.VERSION).toBe(pkg.version);
  });
});

describe('request building', () => {
  it('creates a checkout session with the documented headers and body', async () => {
    const { fetch, calls } = mockFetch([json(201, SESSION)]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, baseUrl: 'http://127.0.0.1:3043' });
    const params = {
      merchant_ref: 'KS-0412',
      amount: 254500,
      shipping_fee: 4500,
      items: [
        { name: 'Kue lapis legit', qty: 1, price: 180000 },
        { name: 'Bolu pandan', qty: 2, price: 35000 },
      ],
      customer: { name: 'Rina', phone: '081234564417' },
      methods: ['qris', 'va_bca'],
    };
    const session = await coolpay.checkoutSessions.create(params, { idempotencyKey: 'KS-0412-254500' });

    expect(session).toEqual(SESSION);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url.href).toBe('http://127.0.0.1:3043/v1/checkout/sessions');
    expect(call.body).toEqual(params);
    expect(call.headers['authorization']).toBe(`Bearer ${TEST_KEY}`);
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers['accept']).toBe('application/json');
    expect(call.headers['idempotency-key']).toBe('KS-0412-254500');
    expect(call.headers['user-agent']).toMatch(new RegExp(`^CoolPay-Node/${VERSION} \\(Node\\.js \\d+\\.\\d+\\.\\d+; `));
  });

  it('sends a random UUID Idempotency-Key on a POST without one', async () => {
    const { fetch, calls } = mockFetch([json(201, SESSION), json(201, SESSION)]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const params = { merchant_ref: 'A-1', amount: 10000, items: [{ name: 'X', qty: 1, price: 10000 }] };
    await coolpay.checkoutSessions.create(params);
    await coolpay.checkoutSessions.create(params);
    expect(calls[0]!.headers['idempotency-key']).toMatch(UUID);
    expect(calls[1]!.headers['idempotency-key']).toMatch(UUID);
    expect(calls[0]!.headers['idempotency-key']).not.toBe(calls[1]!.headers['idempotency-key']);
  });

  it('refuses an idempotency key the API would refuse, before any request', async () => {
    const { fetch, calls } = mockFetch([]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const params = { merchant_ref: 'A-1', amount: 10000, items: [{ name: 'X', qty: 1, price: 10000 }] };
    await expect(coolpay.checkoutSessions.create(params, { idempotencyKey: '' })).rejects.toThrow(/idempotencyKey/);
    await expect(coolpay.checkoutSessions.create(params, { idempotencyKey: 'pesanan-é' })).rejects.toThrow(TypeError);
    await expect(coolpay.checkoutSessions.create(params, { idempotencyKey: 'x'.repeat(256) })).rejects.toThrow(
      TypeError,
    );
    await expect(coolpay.checkoutSessions.create(params, { idempotencyKey: ' order-1' })).rejects.toThrow(/outer spaces/);
    await expect(coolpay.checkoutSessions.create(params, { idempotencyKey: 'a\nb' })).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('never sends Idempotency-Key or a body on GET', async () => {
    const { fetch, calls } = mockFetch([json(200, { ...SESSION, payment: null })]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    await coolpay.checkoutSessions.retrieve('01a1dfe9-b19c');
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url.pathname).toBe('/v1/checkout/sessions/01a1dfe9-b19c');
    expect(calls[0]!.headers['idempotency-key']).toBeUndefined();
    expect(calls[0]!.headers['content-type']).toBeUndefined();
    expect(calls[0]!.body).toBeUndefined();
  });

  it('encodes path segments and refuses empty ids', async () => {
    const { fetch, calls } = mockFetch([json(200, {}), json(200, {}), json(200, {}), json(200, {})]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    await coolpay.transactions.retrieve('TEST-0007?x=1');
    await coolpay.transactions.close('TEST 9');
    await coolpay.paymentLinks.retrieve('lnk#1');
    await coolpay.checkoutSessions.retrieve('...%2e%2E.');
    expect(calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`)).toEqual([
      'GET /v1/transactions/TEST-0007%3Fx%3D1',
      'POST /v1/transactions/TEST%209/close',
      'GET /v1/payment-links/lnk%231',
      'GET /v1/checkout/sessions/...%252e%252E.',
    ]);
    expect(calls[1]!.headers['idempotency-key']).toMatch(UUID);
    expect(calls[1]!.body).toBeUndefined();
    await expect(coolpay.transactions.retrieve('')).rejects.toThrow(/reference/);
    await expect(coolpay.checkoutSessions.retrieve(undefined as unknown as string)).rejects.toThrow(/id/);
  });

  it.each([
    ['.', '.'],
    ['..', '..'],
    ['a slash', 'TEST/0007'],
    ['a leading slash', '/v1/transactions'],
    ['a backslash', 'TEST\\0007'],
    ['a dot segment with a slash', '../payment-links'],
    ['a newline', 'TEST-1\n'],
    ['a NUL byte', 'TEST\u00001'],
    ['DEL', 'TEST\u007f'],
    ['a C1 control character', 'TEST\u0085'],
    ['201 characters', 'x'.repeat(201)],
    ['a lone surrogate', 'TEST-\ud800'],
  ])('refuses %s as a path parameter before any request', async (_label, value) => {
    const { fetch, calls } = mockFetch([]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const attempts = [
      coolpay.transactions.retrieve(value),
      coolpay.transactions.close(value),
      coolpay.checkoutSessions.retrieve(value),
      coolpay.paymentLinks.retrieve(value),
    ];
    for (const attempt of attempts) {
      const error = await attempt.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toMatch(/not a valid CoolPay identifier/);
    }
    expect(calls).toHaveLength(0);
  });

  it('accepts an id of exactly 200 characters', async () => {
    const { fetch, calls } = mockFetch([json(200, {})]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    await coolpay.transactions.retrieve('x'.repeat(200));
    expect(calls[0]!.url.pathname).toBe(`/v1/transactions/${'x'.repeat(200)}`);
  });

  it('serialises query parameters and skips undefined ones', async () => {
    const { fetch, calls } = mockFetch([
      json(200, { data: [], has_more: false, next_cursor: null }),
      json(200, { sandbox: true, items: [] }),
      json(200, { sandbox: true, items: [] }),
      json(200, { amount: 50000, items: [] }),
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    await coolpay.transactions.list({ limit: 50, status: 'PAID', cursor: undefined, created_from: '2026-12-01T00:00:00+07:00' });
    await coolpay.paymentMethods.list();
    await coolpay.paymentMethods.list({ include_unavailable: true, group: 'va' });
    await coolpay.paymentMethods.fees({ amount: 50000, method: 'qris' });
    expect(calls[0]!.url.pathname).toBe('/v1/transactions');
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({
      limit: '50',
      status: 'PAID',
      created_from: '2026-12-01T00:00:00+07:00',
    });
    expect(calls[1]!.url.search).toBe('');
    expect(Object.fromEntries(calls[2]!.url.searchParams)).toEqual({ include_unavailable: 'true', group: 'va' });
    expect(calls[3]!.url.pathname).toBe('/v1/payment-methods/fees');
    expect(Object.fromEntries(calls[3]!.url.searchParams)).toEqual({ amount: '50000', method: 'qris' });
  });

  it('creates transactions and payment links with a JSON body', async () => {
    const { fetch, calls } = mockFetch([json(201, { reference: 'TEST-0001' }), json(201, { id: 'lnk_1' })]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    await coolpay.transactions.create({ method: 'va_bca', merchant_ref: 'INV-1', amount: 50000 }, { idempotencyKey: 'INV-1' });
    await coolpay.paymentLinks.create({ title: 'Donasi', amount: 25000, reusable: true, max_uses: null });
    expect(calls[0]!.body).toEqual({ method: 'va_bca', merchant_ref: 'INV-1', amount: 50000 });
    expect(calls[0]!.headers['idempotency-key']).toBe('INV-1');
    expect(calls[1]!.url.pathname).toBe('/v1/payment-links');
    expect(calls[1]!.body).toEqual({ title: 'Donasi', amount: 25000, reusable: true, max_uses: null });
  });

  it('rejects params that are not an object', async () => {
    const coolpay = new CoolPay(TEST_KEY, { fetch: mockFetch([]).fetch });
    await expect(coolpay.checkoutSessions.create(null as never)).rejects.toThrow(/params/);
    await expect(coolpay.transactions.list([] as never)).rejects.toThrow(/query/);
  });

  it('adds appInfo to the User-Agent, sanitised', async () => {
    const { fetch, calls } = mockFetch([json(200, { sandbox: true, items: [] })]);
    const coolpay = new CoolPay(TEST_KEY, {
      fetch,
      appInfo: { name: 'Toko Ku\r\nX-Evil: 1', version: '2.1.0', url: 'https://tokoku.example' },
    });
    await coolpay.paymentMethods.list();
    const ua = calls[0]!.headers['user-agent']!;
    expect(ua).toMatch(/^CoolPay-Node\/1\.0\.1 \(.+\) Toko-KuX-Evil:-1\/2\.1\.0 \(\+https:\/\/tokoku\.example\)$/);
    expect(ua).not.toMatch(/[\r\n]/);
    expect(() => new CoolPay(TEST_KEY, { appInfo: { name: '', version: '1' } })).toThrow(/appInfo/);
  });

  it('calls a custom fetch with globalThis as this', async () => {
    let receiver: unknown;
    const { fetch: inner } = mockFetch([json(200, { sandbox: true, items: [] })]);
    const coolpay = new CoolPay(TEST_KEY, {
      fetch: function (this: unknown, input: string | URL | Request, init?: RequestInit) {
        receiver = this;
        return inner(input, init);
      } as typeof fetch,
    });
    await coolpay.paymentMethods.list();
    expect(receiver).toBe(globalThis);
  });

  it('wraps a 2xx body that is not JSON in CoolPayApiError', async () => {
    const { fetch } = mockFetch([{ status: 200, raw: '<html>gateway</html>' }]);
    const coolpay = new CoolPay(TEST_KEY, { fetch });
    const error = await coolpay.paymentMethods.list().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CoolPayApiError);
    expect(error).toMatchObject({ status: 200, code: 'invalid_response', requestId: 'req_test_123' });
  });
});

describe('the secret key never leaks', () => {
  const secretPart = TEST_KEY.slice('cp_test_sk_'.length);

  it('is not in JSON, String, util.inspect, or enumerable properties', () => {
    const coolpay = new CoolPay(TEST_KEY, { fetch: mockFetch([]).fetch });
    const outputs = [
      JSON.stringify(coolpay),
      String(coolpay),
      `${coolpay}`,
      inspect(coolpay),
      inspect(coolpay, { showHidden: true, depth: Infinity, getters: true }),
      inspect(coolpay.checkoutSessions, { showHidden: true, depth: Infinity }),
      inspect({ client: coolpay }, { depth: Infinity }),
      JSON.stringify(coolpay.transactions),
      JSON.stringify(Object.getOwnPropertyNames(coolpay).map((k) => (coolpay as unknown as Record<string, unknown>)[k])),
    ];
    for (const output of outputs) expect(output).not.toContain(secretPart);
    expect(JSON.parse(JSON.stringify(coolpay))).toEqual({ mode: 'sandbox', baseUrl: 'https://api.coolpay.id' });
    expect(inspect(coolpay)).toBe("CoolPay { mode: 'sandbox', baseUrl: 'https://api.coolpay.id' }");
  });

  it('is not in any error, even when the server echoes headers', async () => {
    const { fetch } = mockFetch([
      json(401, apiError(401, 'unauthorized', 'Invalid API key')),
      { networkError: new TypeError('fetch failed') },
      { status: 502, raw: 'Bad gateway' },
    ]);
    const coolpay = new CoolPay(TEST_KEY, { fetch, maxRetries: 0 });
    const errors = [
      await coolpay.paymentMethods.list().catch((err: unknown) => err),
      await coolpay.paymentMethods.list().catch((err: unknown) => err),
      await coolpay.paymentMethods.list().catch((err: unknown) => err),
    ];
    for (const error of errors) {
      const dump = [inspect(error, { showHidden: true, depth: Infinity }), JSON.stringify(error), String(error)];
      for (const output of dump) expect(output).not.toContain(secretPart);
    }
  });
});
