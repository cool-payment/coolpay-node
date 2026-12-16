// Every configured secret is checked, also after one matched, so the time taken does not tell which one matched.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/crypto.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/crypto.js')>();
  return { ...original, hmacSha256: vi.fn(original.hmacSha256), timingSafeEqual: vi.fn(original.timingSafeEqual) };
});

const crypto = await import('../src/crypto.js');
const { constructEvent, generateTestHeader, verify } = await import('../src/webhooks.js');

const SANDBOX = 'cp_test_whsec_constant-time-test';
const LIVE = 'cp_live_whsec_constant-time-test';
const BODY = '{"event":"payment.succeeded","reference":"TEST-1","status":"PAID","sandbox":true}';

afterEach(() => {
  vi.mocked(crypto.hmacSha256).mockClear();
  vi.mocked(crypto.timingSafeEqual).mockClear();
});

describe('no early exit over the secrets', () => {
  it.each([
    ['the first secret matches', [SANDBOX, LIVE]],
    ['the last secret matches', [LIVE, SANDBOX]],
    ['no secret matches', [LIVE, 'cp_test_whsec_other']],
  ])('verify and constructEvent check every secret when %s', (_label, secrets) => {
    const header = generateTestHeader(BODY, SANDBOX);
    vi.mocked(crypto.hmacSha256).mockClear();
    vi.mocked(crypto.timingSafeEqual).mockClear();

    verify(BODY, header, secrets);
    expect(crypto.hmacSha256).toHaveBeenCalledTimes(2);
    expect(crypto.timingSafeEqual).toHaveBeenCalledTimes(2);

    vi.mocked(crypto.hmacSha256).mockClear();
    try {
      constructEvent(BODY, header, secrets);
    } catch {
      // the "no secret matches" case throws CoolPaySignatureError
    }
    expect(crypto.hmacSha256).toHaveBeenCalledTimes(2);
  });
});
