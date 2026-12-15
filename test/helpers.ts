// A recording fetch double for unit tests. Each queued step answers one call, in order.

export const TEST_KEY = 'cp_test_sk_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_xyz';
export const LIVE_KEY = 'cp_live_sk_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_xyz';

export interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal | undefined;
}

export type Step =
  | { status: number; body?: unknown; headers?: Record<string, string>; raw?: string }
  | { networkError: Error }
  | { hang: true }
  | ((call: RecordedCall) => Response | Promise<Response>);

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Step {
  return { status, body, headers };
}

export function apiError(status: number, errorCode: string, message: string, extra: Record<string, unknown> = {}) {
  return { errorCode, message, ...extra };
}

export function mockFetch(steps: Step[]) {
  const calls: RecordedCall[] = [];
  const queue = [...steps];
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: RecordedCall = {
      url: new URL(String(input)),
      method: init.method ?? 'GET',
      headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
      signal: init.signal ?? undefined,
    };
    calls.push(call);
    const step = queue.shift();
    if (!step) throw new Error(`mockFetch: no step left for call ${calls.length} (${call.method} ${call.url})`);
    if (typeof step === 'function') return step(call);
    if ('networkError' in step) throw step.networkError;
    if ('hang' in step) {
      // Never answers; rejects like fetch does when its signal aborts.
      return new Promise<Response>((_, reject) => {
        const signal = init.signal;
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    const text = step.raw ?? (step.body === undefined ? '' : JSON.stringify(step.body));
    return new Response(text, {
      status: step.status,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_test_123', ...step.headers },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, remaining: () => queue.length };
}

/** A network failure shaped like undici's `TypeError: fetch failed` with a `cause.code`. */
export function fetchFailed(code = 'ECONNREFUSED'): Error {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
}

export const SESSION = {
  id: '01a1dfe9-b19c-7d84-b38f-2e5ad5b4f307',
  token: 'tok_' + 'x'.repeat(39),
  status: 'open',
  mode: 'sandbox',
  merchant_ref: 'KS-0412',
  amount: 254500,
  shipping_fee: 4500,
  methods: ['qris', 'va_bca'],
  items: [
    { name: 'Kue lapis legit', qty: 1, price: 180000, image_url: null },
    { name: 'Bolu pandan', qty: 2, price: 35000, image_url: null },
  ],
  expires_at: '2026-11-16T15:53:16.950Z',
  created_at: '2026-11-15T15:53:16.957Z',
} as const;
