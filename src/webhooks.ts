// Callback (webhook) verification. CoolPay signs the exact bytes it sends:
// `X-CoolPay-Signature: sha256=<hex HMAC-SHA256 of the raw body with the callback secret>`.
// Always verify the RAW body: a body parsed and re-serialised as JSON can differ byte for byte.
//
// Sandbox and live callbacks of one merchant go to the SAME callback URL through one ordered queue, and a refused
// callback is retried for about an hour while it holds every later one, live ones included. So pass the callback
// secrets of both modes when you have them, and answer 200 (and ignore) a verified callback of the mode you are
// not using:
//
//   const secrets = [process.env.COOLPAY_CALLBACK_SECRET, process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE];
//   const event = constructEvent(rawBody, header, secrets);   // CoolPaySignatureError: answer 401
//   const mode = verify(rawBody, header, secrets);            // 'sandbox' or 'live'
//   if (mode !== coolpay.mode || eventMode(event) !== mode) { log it; answer 200; never touch an order }

import { fromHex, hmacSha256, timingSafeEqual, toHex } from './crypto.js';
import { CoolPayError, CoolPaySignatureError } from './errors.js';
import type { CoolPayEvent, Mode } from './types.js';

/** The header that carries the signature. Node lowercases header names: `req.headers['x-coolpay-signature']`. */
export const SIGNATURE_HEADER = 'X-CoolPay-Signature';
/** The header that carries the event name (`payment.succeeded`, ...). The body's `event` is the signed copy. */
export const EVENT_HEADER = 'X-CoolPay-Event';

/** The raw request body: a string (UTF-8) or bytes (`Buffer` is a `Uint8Array`). */
export type RawBody = string | Uint8Array;

/**
 * One callback secret, or a list of them (for example the sandbox and the live secret). Empty strings, `null`, and
 * `undefined` in a list are skipped, so you can pass both environment variables as they are.
 */
export type CallbackSecrets = string | readonly (string | null | undefined)[];

const SIGNATURE_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;
const SECRET_MODES: ReadonlyArray<readonly [prefix: string, mode: Mode]> = [
  ['cp_test_whsec_', 'sandbox'],
  ['cp_live_whsec_', 'live'],
];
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

// Whitespace or a control character left inside a secret after trimming: it was copied wrongly.
const BROKEN_SECRET = /[\s\x00-\x1f\x7f]/u;

/**
 * The callback secret without surrounding whitespace (`''` for an empty, blank, `null`, or `undefined` one). This is
 * the one place that cleans a secret: `generateTestHeader()`, `verifySignature()`, `verify()`, `secretMode()`, and
 * `constructEvent()` all use it, so whitespace around a pasted secret (a trailing newline from an env file or from
 * `echo ... | vercel env add`) never changes the result.
 *
 * @throws {TypeError} when whitespace or a control character remains inside the secret: it was copied wrongly, and
 *   no callback could verify. The message never contains the secret.
 */
export function normalizeSecret(secret: string | null | undefined): string {
  if (secret === undefined || secret === null) return '';
  if (typeof secret !== 'string') {
    throw new TypeError('CoolPay webhooks: the callback secret must be a string or a list of strings.');
  }
  const trimmed = secret.trim();
  if (BROKEN_SECRET.test(trimmed)) {
    throw new TypeError(
      'CoolPay webhooks: the callback secret contains whitespace or a line break inside; ' +
        'copy it again from the CoolPay Dashboard.',
    );
  }
  return trimmed;
}

/** The HMAC key of a secret that normalizeSecret() already cleaned. */
function secretBytes(secret: string): Uint8Array {
  if (secret === '') {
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

/** The mode of a secret that normalizeSecret() already cleaned. */
function modeOf(secret: string): Mode | null {
  for (const [prefix, mode] of SECRET_MODES) {
    if (secret.startsWith(prefix) && secret.length > prefix.length) return mode;
  }
  return null;
}

/** The non-blank secrets of a string or a list, normalised. Throws a configuration error when none is left. */
function secretList(secrets: CallbackSecrets): string[] {
  const list: readonly unknown[] = Array.isArray(secrets) ? secrets : [secrets];
  const usable: string[] = [];
  for (const secret of list) {
    const normalized = normalizeSecret(secret as string | null | undefined);
    if (normalized !== '') usable.push(normalized);
  }
  if (usable.length === 0) {
    throw new TypeError(
      'CoolPay webhooks: no callback secret is configured, so the callback cannot be verified. ' +
        'Set the callback secret from Dashboard > Integrasi.',
    );
  }
  return usable;
}

type HeaderCheck = { ok: true; signature: Uint8Array } | { ok: false; reason: 'missing_header' | 'malformed_header' };

function parseHeader(header: string | null | undefined): HeaderCheck {
  if (typeof header !== 'string' || header.trim() === '') return { ok: false, reason: 'missing_header' };
  const match = SIGNATURE_PATTERN.exec(header.trim());
  const signature = match ? fromHex(match[1]!) : null;
  return signature ? { ok: true, signature } : { ok: false, reason: 'malformed_header' };
}

/**
 * Index of the secret that signed the body, or -1. Every secret is checked in constant time, also after a match,
 * so the time taken does not tell which secret matched.
 */
function matchingSecret(body: Uint8Array, signature: Uint8Array, keys: readonly Uint8Array[]): number {
  let match = -1;
  for (let i = 0; i < keys.length; i++) {
    const ok = timingSafeEqual(hmacSha256(keys[i]!, body), signature);
    if (ok && match === -1) match = i;
  }
  return match;
}

/**
 * Whether `header` is a valid CoolPay signature of `rawBody` for one secret. Constant-time comparison.
 *
 * @param rawBody The raw request body, exactly as received.
 * @param header The `X-CoolPay-Signature` header value.
 * @param secret Your callback secret (`cp_test_whsec_...` or `cp_live_whsec_...`). Whitespace around it is ignored.
 * @throws {TypeError} when the secret is empty or blank, or has whitespace inside (configuration errors).
 */
export function verifySignature(rawBody: RawBody, header: string | null | undefined, secret: string): boolean {
  const body = bodyBytes(rawBody);
  const key = secretBytes(normalizeSecret(secret));
  const parsed = parseHeader(header);
  return parsed.ok && matchingSecret(body, parsed.signature, [key]) === 0;
}

/**
 * The mode of a callback secret: `sandbox` for `cp_test_whsec_...`, `live` for `cp_live_whsec_...`, otherwise
 * `null` (also for a secret with whitespace inside). Whitespace around the secret is ignored, as in every other
 * callback helper.
 */
export function secretMode(secret: string): Mode | null {
  if (typeof secret !== 'string') return null;
  try {
    return modeOf(normalizeSecret(secret));
  } catch {
    return null;
  }
}

/**
 * The mode a decoded callback says it belongs to: `sandbox` when its `sandbox` field is `true`, `live` when it is
 * `false`, `null` when the field is missing or not a boolean. Compare it with the mode from `verify()`: a callback
 * whose flag disagrees with the secret that signed it must be ignored.
 */
export function eventMode(event: { readonly sandbox?: unknown } | null | undefined): Mode | null {
  const flag = event !== null && typeof event === 'object' ? event.sandbox : undefined;
  if (flag === true) return 'sandbox';
  return flag === false ? 'live' : null;
}

/**
 * The mode of the callback secret that signed `rawBody` (`sandbox` or `live`, from the secret's prefix), or `null`
 * when no secret verifies or the header is missing or malformed. Every secret is checked in constant time, and
 * all of them are always checked.
 *
 * @param secrets One callback secret or a list; empty and blank entries are skipped, whitespace around a secret is
 *   ignored.
 * @throws {TypeError} when no secret is configured, a secret has whitespace inside, or a secret does not start with
 *   `cp_test_whsec_` or `cp_live_whsec_` (its mode cannot be told). Configuration errors: answer 5xx, not 401.
 */
export function verify(rawBody: RawBody, header: string | null | undefined, secrets: CallbackSecrets): Mode | null {
  const body = bodyBytes(rawBody);
  const list = secretList(secrets);
  const modes = list.map((secret) => {
    const mode = modeOf(secret);
    if (mode === null) {
      throw new TypeError(
        'CoolPay webhooks: a callback secret starts with cp_test_whsec_ (sandbox) or cp_live_whsec_ (live); ' +
          'one of the configured secrets does not.',
      );
    }
    return mode;
  });
  const keys = list.map(secretBytes);
  const parsed = parseHeader(header);
  if (!parsed.ok) return null;
  const index = matchingSecret(body, parsed.signature, keys);
  return index === -1 ? null : modes[index]!;
}

/**
 * Verifies the signature, then parses the callback body. The result always has string `event`, `reference`, and
 * `status`; narrow on `event`.
 *
 * @param secrets One callback secret or a list (for example the sandbox and the live secret). The body is accepted
 *   when any of them verifies; empty and blank entries in a list are skipped, whitespace around a secret is ignored.
 *   Use `verify()` to learn which mode signed it.
 * @throws {CoolPaySignatureError} when the signature is missing, malformed, or matches no secret. Answer 401.
 * @throws {TypeError} when no callback secret is configured or a secret has whitespace inside. A configuration
 *   error: answer 5xx, not 401.
 * @throws {CoolPayError} when the verified body is not a CoolPay callback.
 */
export function constructEvent(
  rawBody: RawBody,
  header: string | null | undefined,
  secrets: CallbackSecrets,
): CoolPayEvent {
  const body = bodyBytes(rawBody);
  const keys = secretList(secrets).map(secretBytes);
  const parsed = parseHeader(header);
  if (!parsed.ok) {
    throw new CoolPaySignatureError(
      parsed.reason,
      parsed.reason === 'missing_header'
        ? `Missing ${SIGNATURE_HEADER} header.`
        : `Malformed ${SIGNATURE_HEADER} header: expected "sha256=" followed by 64 hex characters.`,
    );
  }
  if (matchingSecret(body, parsed.signature, keys) === -1) {
    throw new CoolPaySignatureError(
      'mismatch',
      `${SIGNATURE_HEADER} does not match the raw body and ` +
        (keys.length === 1 ? 'the callback secret' : `any of the ${keys.length} callback secrets`) +
        '. Check the callback secret and that the body was not parsed.',
    );
  }
  const text = typeof rawBody === 'string' ? rawBody : new TextDecoder().decode(body);
  let event: unknown;
  try {
    event = JSON.parse(text);
  } catch (err) {
    throw new CoolPayError('The callback body is not valid JSON.', { cause: err });
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new CoolPayError('The callback body is not a CoolPay event.');
  }
  for (const field of ['event', 'reference', 'status'] as const) {
    const value = (event as Record<string, unknown>)[field];
    if (typeof value !== 'string' || value === '') {
      throw new CoolPayError(`The callback body is not a CoolPay event: it has no "${field}".`);
    }
  }
  return event as CoolPayEvent;
}

/**
 * Builds a signature header the way CoolPay does. For tests of your own callback handler only. Whitespace around the
 * secret is ignored.
 */
export function generateTestHeader(rawBody: RawBody, secret: string): string {
  return `sha256=${toHex(hmacSha256(secretBytes(normalizeSecret(secret)), bodyBytes(rawBody)))}`;
}

/** Callback helpers, also available as `CoolPay.webhooks`. */
export const webhooks = {
  verifySignature,
  constructEvent,
  verify,
  secretMode,
  eventMode,
  normalizeSecret,
  generateTestHeader,
  SIGNATURE_HEADER,
  EVENT_HEADER,
} as const;
