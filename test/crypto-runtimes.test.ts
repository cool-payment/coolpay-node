// The HMAC fast path: node:crypto where the runtime hands it out synchronously (process.getBuiltinModule), the
// portable implementation elsewhere. Each case loads a fresh copy of the modules so the lookup runs again.
import { createHmac, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

type ProcessWithBuiltins = typeof process & { getBuiltinModule?: (id: string) => unknown };
const proc = process as ProcessWithBuiltins;
const original = proc.getBuiltinModule;

async function freshModules() {
  vi.resetModules();
  const crypto = await import('../src/crypto.js');
  const webhooks = await import('../src/webhooks.js');
  return { crypto, webhooks };
}

const SECRET = 'cp_test_whsec_runtime-paths-test';
const LIVE = 'cp_live_whsec_runtime-paths-test';
const BODY = '{"event":"payment.succeeded","reference":"TEST-1","status":"PAID","merchant_ref":"A-1","sandbox":true}';
const HEADER = `sha256=${createHmac('sha256', SECRET).update(BODY).digest('hex')}`;

afterEach(() => {
  proc.getBuiltinModule = original;
  vi.restoreAllMocks();
});

describe('HMAC runtime paths', () => {
  it('uses node:crypto on Node.js', async () => {
    if (typeof original !== 'function') return; // Node.js before 20.16: only the portable path exists
    const spy = vi.spyOn(proc, 'getBuiltinModule' as never);
    const { crypto } = await freshModules();
    const key = Buffer.from(SECRET);
    expect(crypto.nativeHmacSha256(key, Buffer.from(BODY))).not.toBeNull();
    crypto.hmacSha256(key, Buffer.from(BODY));
    // Looked up once, then cached.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('node:crypto');
  });

  it.each([
    ['getBuiltinModule is missing (Node.js 18, edge runtimes)', () => undefined],
    ['getBuiltinModule throws', () => () => {
      throw new Error('No such built-in module: node:crypto');
    }],
    ['node:crypto has no createHmac', () => () => ({})],
  ])('falls back to the portable path when %s', async (_label, replacement) => {
    proc.getBuiltinModule = replacement() as ProcessWithBuiltins['getBuiltinModule'];
    const { crypto, webhooks } = await freshModules();
    const key = randomBytes(40);
    const body = randomBytes(700);
    expect(crypto.nativeHmacSha256(key, body)).toBeNull();
    expect(Buffer.from(crypto.hmacSha256(key, body)).toString('hex')).toBe(createHmac('sha256', key).update(body).digest('hex'));
    expect(webhooks.verifySignature(BODY, HEADER, SECRET)).toBe(true);
    expect(webhooks.verify(BODY, HEADER, [LIVE, SECRET])).toBe('sandbox');
    expect(webhooks.constructEvent(BODY, HEADER, [SECRET, LIVE]).reference).toBe('TEST-1');
    expect(webhooks.generateTestHeader(BODY, SECRET)).toBe(HEADER);
  });

  it('gives identical webhook results on both paths', async () => {
    const bodies = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({ event: 'payment.succeeded', reference: `TEST-${i}`, status: 'PAID', note: randomBytes(i * 11).toString('base64') }),
    );
    const results = async () => {
      const { webhooks } = await freshModules();
      return bodies.map((body) => {
        const header = webhooks.generateTestHeader(body, SECRET);
        return [header, webhooks.verify(body, header, [LIVE, SECRET]), webhooks.verifySignature(`${body} `, header, SECRET)];
      });
    };
    const native = await results();
    proc.getBuiltinModule = undefined;
    const portable = await results();
    expect(portable).toEqual(native);
    expect(native.every(([, mode, tampered]) => mode === 'sandbox' && tampered === false)).toBe(true);
  });
});
