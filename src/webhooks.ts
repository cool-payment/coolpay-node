// Callback (webhook) verification. CoolPay signs the exact bytes it sends:
// `X-CoolPay-Signature: sha256=<hex HMAC-SHA256 of the raw body with the callback secret>`.
// Always verify the RAW body: a body parsed and re-serialised as JSON can differ byte for byte.

import { fromHex, hmacSha256, timingSafeEqual, toHex } from './crypto.js';
import { CoolPayError, CoolPaySignatureError } from './errors.js';
import type { CoolPayEvent } from './types.js';

/** The header that carries the signature. Node lowercases header names: `req.headers['x-coolpay-signature']`. */
export const SIGNATURE_HEADER = 'X-CoolPay-Signature';
/** The header that carries the event name (`payment.succeeded`, ...). The body's `event` is the signed copy. */
export const EVENT_HEADER = 'X-CoolPay-Event';

/** The raw request body: a string (UTF-8) or bytes (`Buffer` is a `Uint8Array`). */
export type RawBody = string | Uint8Array;

const SIGNATURE_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;
const encoder = new TextEncoder();

function bodyBytes(rawBody: RawBody): Uint8Array {
  if (typeof rawBody === 'string') return encoder.encode(rawBody);
  // ArrayBuffer.isView instead of instanceof, so a Buffer from another realm (vm, test runners) still works.
  if (ArrayBuffer.isView(rawBody)) return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  throw new TypeError(
    'CoolPay webhooks: rawBody must be the raw request body as a string or Buffer. ' +
      'With Express use express.raw({ type: "application/json" }) on the callback route, not express.json().',
  );
}

function secretBytes(secret: string): Uint8Array {
  if (typeof secret !== 'string' || secret.length === 0) {
    // An empty key would make every signature forgeable, so a missing secret is a hard error.
    throw new TypeError('CoolPay webhooks: the callback secret is empty. Set it from Dashboard > Integrasi.');
  }
  if (/^cp_(test|live)_sk_/.test(secret)) {
    throw new TypeError(
      'CoolPay webhooks: this is a secret API key (cp_..._sk_). Pass the callback secret (cp_test_whsec_ or cp_live_whsec_).',
    );
  }
  return encoder.encode(secret);
}

type Check = { ok: true } | { ok: false; reason: CoolPaySignatureError['reason'] };

function check(rawBody: RawBody, header: string | null | undefined, secret: string): Check {
  const body = bodyBytes(rawBody);
  const key = secretBytes(secret);
  if (typeof header !== 'string' || header.trim() === '') return { ok: false, reason: 'missing_header' };
  const match = SIGNATURE_PATTERN.exec(header.trim());
  const given = match ? fromHex(match[1]!) : null;
  if (!given) return { ok: false, reason: 'malformed_header' };
  const expected = hmacSha256(key, body);
  return timingSafeEqual(expected, given) ? { ok: true } : { ok: false, reason: 'mismatch' };
}

/**
 * Whether `header` is a valid CoolPay signature of `rawBody`. Constant-time comparison.
 *
 * @param rawBody The raw request body, exactly as received.
 * @param header The `X-CoolPay-Signature` header value.
 * @param secret Your callback secret (`cp_test_whsec_...` or `cp_live_whsec_...`).
 */
export function verifySignature(rawBody: RawBody, header: string | null | undefined, secret: string): boolean {
  return check(rawBody, header, secret).ok;
}

/**
 * Verifies the signature, then parses the callback body.
 *
 * @throws {CoolPaySignatureError} when the signature is missing, malformed, or wrong. Answer such a request 401.
 */
export function constructEvent(rawBody: RawBody, header: string | null | undefined, secret: string): CoolPayEvent {
  const result = check(rawBody, header, secret);
  if (!result.ok) {
    const messages = {
      missing_header: `Missing ${SIGNATURE_HEADER} header.`,
      malformed_header: `Malformed ${SIGNATURE_HEADER} header: expected "sha256=" followed by 64 hex characters.`,
      mismatch: `${SIGNATURE_HEADER} does not match the raw body. Check the callback secret and that the body was not parsed.`,
    } as const;
    throw new CoolPaySignatureError(result.reason, messages[result.reason]);
  }
  const text = typeof rawBody === 'string' ? rawBody : new TextDecoder().decode(bodyBytes(rawBody));
  let event: unknown;
  try {
    event = JSON.parse(text);
  } catch (err) {
    throw new CoolPayError('The callback body is not valid JSON.', { cause: err });
  }
  if (!event || typeof event !== 'object' || typeof (event as { event?: unknown }).event !== 'string') {
    throw new CoolPayError('The callback body is not a CoolPay event.');
  }
  return event as CoolPayEvent;
}

/**
 * Builds a signature header the way CoolPay does. For tests of your own callback handler only.
 */
export function generateTestHeader(rawBody: RawBody, secret: string): string {
  return `sha256=${toHex(hmacSha256(secretBytes(secret), bodyBytes(rawBody)))}`;
}

/** Callback helpers, also available as `CoolPay.webhooks`. */
export const webhooks = {
  verifySignature,
  constructEvent,
  generateTestHeader,
  SIGNATURE_HEADER,
  EVENT_HEADER,
} as const;
