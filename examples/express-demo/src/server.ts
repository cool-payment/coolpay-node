// Toko Uji Node: a one-page shop paid with the CoolPay popup.
//
//   1. The browser asks this server for a checkout session (POST /api/orders/:id/checkout).
//   2. The server reuses the order's stored session while at least 20 minutes remain, otherwise creates a new one
//      (checkoutSessions.forOrder, with the next attempt number in the Idempotency-Key), and returns the token.
//   3. The browser opens the popup with CoolPay.pay(token).
//   4. CoolPay calls POST /coolpay/callback; the server verifies the signature on the RAW body against the callback
//      secrets of both modes, ignores (200) callbacks that must not touch an order (other mode, payment links and
//      open payment codes of the same account), and marks the order paid. When no callback arrived yet,
//      GET /api/orders/:id falls back to checkoutSessions.retrieve for every session of the order still open.
//   5. The page polls GET /api/orders/:id and shows "Lunas" only from that server status.
//
// Orders live in memory: restart the server and they are gone. Run with Node.js 22.18 or later (type stripping).

import express, { type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import {
  CheckoutSessions,
  CoolPay,
  CoolPayApiError,
  CoolPaySignatureError,
  buildCheckoutItems,
  isLoopbackHost,
  type CoolPayEvent,
  type KnownCheckoutSession,
  type Mode,
  type OrderCheckoutSession,
  type PaymentEvent,
} from '@cool-payment/node';
import { renderPage } from './page.ts';

/** Loads KEY=VALUE lines into process.env (values already in the environment win). Secrets stay off the command line. */
function loadEnvFile(path: string | undefined): void {
  if (!path) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && process.env[match[1]!] === undefined) {
      process.env[match[1]!] = match[2]!.replace(/^(['"])(.*)\1$/, '$2');
    }
  }
}

loadEnvFile(process.env.COOLPAY_ENV_FILE);

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (or COOLPAY_ENV_FILE pointing at a file that has it).`);
  return value;
}

const PORT = Number(process.env.PORT ?? 8085);

const coolpay = new CoolPay(required('COOLPAY_SECRET_KEY'), {
  // Local testing: point the SDK at the dev API. Production leaves baseUrl out (https://api.coolpay.id).
  ...(process.env.COOLPAY_API_BASE ? { baseUrl: process.env.COOLPAY_API_BASE } : {}),
  appInfo: { name: 'Toko-Uji-Node', version: '1.0.0' },
});

// Callback secrets: the one of the key's mode, and optionally the other mode's. Sandbox and live callbacks share one
// callback URL and one ordered queue, so without the other secret a callback of the other mode is refused 401 and
// holds every later callback for about an hour.
const CALLBACK_SECRETS = [required('COOLPAY_CALLBACK_SECRET'), process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE ?? ''];
for (const [name, secret] of [
  ['COOLPAY_CALLBACK_SECRET', CALLBACK_SECRETS[0]!],
  ['COOLPAY_CALLBACK_SECRET_OTHER_MODE', CALLBACK_SECRETS[1]!],
] as const) {
  // The SDK ignores whitespace around a secret (a trailing newline from an env file) and refuses whitespace inside.
  let cleaned: string;
  try {
    cleaned = CoolPay.webhooks.normalizeSecret(secret);
  } catch {
    throw new Error(`${name} has whitespace or a line break inside; copy it again from the CoolPay Dashboard.`);
  }
  if (cleaned === '') {
    if (name === 'COOLPAY_CALLBACK_SECRET') throw new Error(`Set ${name}: it is blank.`);
    continue;
  }
  const mode = CoolPay.webhooks.secretMode(cleaned);
  if (mode === null) throw new Error(`${name} must start with cp_test_whsec_ or cp_live_whsec_.`);
  const expected = name === 'COOLPAY_CALLBACK_SECRET' ? coolpay.mode : coolpay.mode === 'live' ? 'sandbox' : 'live';
  if (mode !== expected) console.warn(`[config] ${name} is a ${mode} secret; expected the ${expected} one.`);
}
if (CALLBACK_SECRETS[1]!.trim() === '') {
  console.warn('[config] COOLPAY_CALLBACK_SECRET_OTHER_MODE is not set: callbacks of the other mode get 401.');
}
/**
 * Optional: the merchant code this shop expects. A verified callback with another code is a configuration warning
 * (logged), never a reason to drop a payment: the signature already proves the callback is for this merchant.
 */
const MERCHANT_CODE = process.env.COOLPAY_MERCHANT_CODE ?? '';

// The popup script carries the checkout; load it over https only (plain http only from this machine).
const JS_BASE = process.env.COOLPAY_JS_BASE ?? 'https://coolpay.id';
const POPUP_SCRIPT = JS_BASE.endsWith('.js') ? JS_BASE : `${JS_BASE.replace(/\/+$/, '')}/v1/coolpay.js`;
{
  const url = new URL(POPUP_SCRIPT);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new Error('COOLPAY_JS_BASE must use https (plain http only for localhost, 127.0.0.1, and ::1).');
  }
}

const PRODUCT = { id: 'kopi-gayo-250', name: 'Kopi Arabika Gayo 250 g', price: 50_000 };
const STATUS_CHECK_INTERVAL_MS = 10_000;

interface Order {
  id: string;
  merchantRef: string;
  amount: number;
  status: 'pending' | 'paid';
  createdAt: string;
  /**
   * The checkout session kept with the order (what forOrder returned), reused while it can still be paid. Its
   * `sessions` lists every session of the order: a replaced one stays payable until its own expires_at.
   */
  coolpaySession: OrderCheckoutSession | null;
  lastStatusCheck: number;
  paidReference: string | null;
  paidMethod: string | null;
  paidAt: string | null;
  confirmedBy: 'callback' | 'status_check' | null;
  /** Extra PAID references on an already paid order: a duplicate payment to refund by hand. */
  duplicatePayments: string[];
  lastEvent: string | null;
  /** Staff notes, for example a failed or expired bill. A note never changes whether the order can be paid. */
  notes: string[];
  /** PAID bills that were received but not applied (amount differs, no session): staff decide, never auto-cancel. */
  heldPayments: string[];
}

interface CallbackLogEntry {
  at: string;
  verified: boolean;
  httpStatus: number;
  reason?: string;
  /** Why a verified callback did not touch an order. */
  ignored?: string;
  /** A configuration problem seen in a verified callback that was still applied. */
  warning?: string;
  mode?: Mode;
  event?: string;
  reference?: string;
  merchantRef?: string | null;
  status?: string;
}

const orders = new Map<string, Order>();
const ordersByRef = new Map<string, Order>();
const processed = new Set<string>();
const callbackLog: CallbackLogEntry[] = [];
let sequence = 0;

function logCallback(entry: Omit<CallbackLogEntry, 'at'>): void {
  callbackLog.push({ at: new Date().toISOString(), ...entry });
  if (callbackLog.length > 200) callbackLog.shift();
  console.log(`[callback] ${JSON.stringify(entry)}`);
}

function markPaid(
  order: Order,
  payment: { reference: string; method: string; paidAt: string | null },
  by: 'callback' | 'status_check',
): void {
  if (order.status === 'paid') {
    // One session can have several bills; a second PAID reference is a duplicate payment, not a new order.
    if (payment.reference !== order.paidReference && !order.duplicatePayments.includes(payment.reference)) {
      order.duplicatePayments.push(payment.reference);
      console.warn(`[order ${order.merchantRef}] duplicate payment ${payment.reference}: refund it manually`);
    }
    return;
  }
  order.status = 'paid';
  order.paidReference = payment.reference;
  order.paidMethod = payment.method;
  order.paidAt = payment.paidAt;
  order.confirmedBy = by;
  console.log(`[order ${order.merchantRef}] paid by ${payment.reference} (${payment.method}), confirmed by ${by}`);
}

/**
 * Whether the order has ended unpaid: every known session has passed its expires_at (allEnded) and no session is
 * known to be paid. Only then may a shop cancel it; a late payment.succeeded must still be applied.
 */
function endedUnpaid(order: Order): boolean {
  return (
    order.status === 'pending' &&
    order.heldPayments.length === 0 &&
    coolpay.checkoutSessions.allEnded(order.coolpaySession)
  );
}

/** The latest expires_at of the order's sessions: until then some bill of the order can still be paid. */
function payableUntil(order: Order): string | null {
  const ends = (order.coolpaySession?.sessions ?? []).map((known) => known.expires_at).sort();
  return ends.at(-1) ?? null;
}

/** Records a PAID bill that was not applied, once per reference, as a staff note. */
function holdPayment(order: Order, payment: { reference: string; amount: number | null }, why: string): void {
  if (order.heldPayments.includes(payment.reference)) return;
  order.heldPayments.push(payment.reference);
  const note = `payment ${payment.reference} of Rp ${payment.amount} not applied (${why}): check it by hand`;
  order.notes.push(note);
  console.warn(`[order ${order.merchantRef}] ${note}`);
}

/** The union of session lists by id, the newest last, at most CheckoutSessions.MAX_SESSIONS. */
function mergeSessions(...lists: KnownCheckoutSession[][]): KnownCheckoutSession[] {
  const known = new Map<string, KnownCheckoutSession>();
  for (const list of lists) for (const session of list) known.set(session.id, session);
  return [...known.values()].slice(-CheckoutSessions.MAX_SESSIONS);
}

function publicOrder(order: Order) {
  return {
    id: order.id,
    merchant_ref: order.merchantRef,
    product: PRODUCT.name,
    amount: order.amount,
    status: order.status,
    reference: order.paidReference,
    method: order.paidMethod,
    paid_at: order.paidAt,
    confirmed_by: order.confirmedBy,
    duplicate_payments: order.duplicatePayments,
    last_event: order.lastEvent,
    notes: order.notes,
    session_count: order.coolpaySession?.sessions.length ?? 0,
    ended: endedUnpaid(order),
  };
}

/** Applies a verified payment callback of the active mode. Returns why it changed nothing, if it did not. */
function handlePaymentEvent(event: PaymentEvent): string | undefined {
  // Process once per (reference, status): CoolPay may deliver the same callback again.
  const key = `${event.reference}:${event.status}`;
  if (processed.has(key)) return 'duplicate';
  processed.add(key);

  // merchant_ref is matched exactly (case-sensitive): a Map lookup, like a BINARY comparison in SQL.
  const order = event.merchant_ref ? ordersByRef.get(event.merchant_ref) : undefined;
  if (!order) {
    console.warn(`[callback] unknown merchant_ref ${event.merchant_ref}: logged and answered 200`);
    return 'unknown_order';
  }
  // This shop pays orders only through its own checkout sessions: an order without one cannot have this bill.
  if (!order.coolpaySession?.sessions.some((known) => known.mode === coolpay.mode)) {
    if (event.event === 'payment.succeeded') holdPayment(order, event, 'the order has no CoolPay session');
    return 'no_session';
  }
  if (event.event === 'payment.succeeded') {
    if (event.amount !== order.amount) {
      // Never mark an order paid for a different amount; check it by hand.
      order.lastEvent = 'amount_mismatch';
      holdPayment(order, event, `amount differs from the order total Rp ${order.amount}`);
      return 'amount_mismatch';
    }
    markPaid(order, { reference: event.reference, method: event.method, paidAt: event.paid_at }, 'callback');
  } else {
    // payment.failed and payment.expired are per bill, not per order: the customer can pick another method in the
    // same session, and bills of a replaced session stay payable until its own expires_at. So this is a note only:
    // one failed or expired bill never cancels the order (endedUnpaid() decides when it has ended). A late failed
    // or expired bill after payment.succeeded never unpays it.
    const until = payableUntil(order);
    const note =
      `${event.event} for bill ${event.reference}` +
      (order.status === 'paid' ? ' after the order was paid' : `; the order stays payable${until ? ` until ${until}` : ''}`);
    order.notes.push(note);
    console.log(`[order ${order.merchantRef}] note: ${note}`);
    if (order.status !== 'paid') order.lastEvent = event.event;
  }
  return undefined;
}

const app = express();
app.disable('x-powered-by');

// The callback route takes the RAW body: verify the bytes CoolPay signed, never a re-serialised JSON.
app.post('/coolpay/callback', express.raw({ type: 'application/json', limit: '64kb' }), (req: Request, res: Response) => {
  if (!Buffer.isBuffer(req.body)) {
    logCallback({ verified: false, httpStatus: 400, reason: 'not_json' });
    res.status(400).json({ error: 'expected_json' });
    return;
  }
  const signature = req.get('X-CoolPay-Signature');
  let event: CoolPayEvent;
  try {
    event = CoolPay.webhooks.constructEvent(req.body, signature, CALLBACK_SECRETS);
  } catch (err) {
    if (err instanceof CoolPaySignatureError) {
      // No configured secret verifies: the only case answered 401.
      logCallback({ verified: false, httpStatus: 401, reason: err.reason });
      res.status(401).json({ error: 'invalid_signature' });
      return;
    }
    logCallback({ verified: false, httpStatus: 400, reason: 'invalid_body' });
    res.status(400).json({ error: 'invalid_body' });
    return;
  }

  const mode = CoolPay.webhooks.verify(req.body, signature, CALLBACK_SECRETS)!;
  const merchantRef = event.event === 'withdrawal.completed' ? null : event.merchant_ref;
  const entry = { verified: true, httpStatus: 200, mode, event: event.event, reference: event.reference, merchantRef, status: event.status };
  // Verified but must not touch an order: log it and answer 200, so the merchant's queue keeps moving.
  const ignore = (reason: string) => {
    logCallback({ ...entry, ignored: reason });
    res.status(200).json({ received: true, ignored: reason });
  };
  if (mode !== coolpay.mode) {
    ignore('other_mode'); // for example a live callback while this shop runs with a sandbox key
    return;
  }
  if (CoolPay.webhooks.eventMode(event) !== mode) {
    ignore('mode_mismatch'); // the body's sandbox flag disagrees with the secret that signed it
    return;
  }
  let warning: string | undefined;
  if (MERCHANT_CODE !== '' && event.merchant_code !== MERCHANT_CODE) {
    // The signature already proves this callback belongs to this merchant's secret, so the configured code is wrong
    // (a typo, another account's code). Warn and still apply the event: ignoring it would drop every payment.
    console.warn(
      `[config] callback ${event.reference} carries merchant_code ${event.merchant_code}, but COOLPAY_MERCHANT_CODE is ` +
        `${MERCHANT_CODE}. Fix the setting; the event is still applied.`,
    );
    warning = 'merchant_code_mismatch';
  }

  let ignored: string | undefined;
  switch (event.event) {
    case 'payment.succeeded':
    case 'payment.failed':
    case 'payment.expired':
      // One callback URL receives every payment of the account. This shop only creates checkout sessions, so
      // payments of a payment link or an open payment code of the same account are logged and never applied.
      if (event.payment_link_id != null) ignored = 'payment_link';
      else if (event.payment_type === 'open') ignored = 'open_payment_code';
      else ignored = handlePaymentEvent(event);
      break;
    case 'withdrawal.completed':
      // A withdrawal reached the bank account: nothing to do in this shop (process once per reference and
      // payment_number in yours).
      ignored = 'withdrawal';
      break;
    default:
      // An event this version does not know yet: answer 200 so it does not hold the queue.
      ignored = 'unknown_event';
  }
  logCallback({ ...entry, ...(ignored ? { ignored } : {}), ...(warning ? { warning } : {}) });
  // Answer fast: callbacks of one merchant are delivered in order, a slow endpoint holds the others.
  res.status(200).json(ignored ? { received: true, ignored } : { received: true });
});

app.use(express.json({ limit: '10kb' }));

app.get('/', (_req, res) => {
  res.type('html').send(renderPage({ product: PRODUCT, popupScript: POPUP_SCRIPT, sandbox: coolpay.mode === 'sandbox' }));
});

app.post('/api/orders', (_req, res) => {
  sequence += 1;
  const id = randomUUID();
  const merchantRef = `NODE-${Date.now().toString(36).toUpperCase()}-${sequence}`;
  const order: Order = {
    id,
    merchantRef,
    amount: PRODUCT.price,
    status: 'pending',
    createdAt: new Date().toISOString(),
    coolpaySession: null,
    lastStatusCheck: 0,
    paidReference: null,
    paidMethod: null,
    paidAt: null,
    confirmedBy: null,
    duplicatePayments: [],
    lastEvent: null,
    notes: [],
    heldPayments: [],
  };
  orders.set(id, order);
  ordersByRef.set(merchantRef, order);
  res.status(201).json(publicOrder(order));
});

app.post('/api/orders/:id/checkout', async (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) {
    res.status(404).json({ error: 'order_not_found' });
    return;
  }
  if (order.status === 'paid') {
    res.status(409).json({ error: 'order_paid' });
    return;
  }
  try {
    // The stored session while at least 20 minutes remain; otherwise a new one with the key
    // toko-uji-node-<order>-<amount>-<attempt n+1>, never a replay of an expired session.
    const session = await coolpay.checkoutSessions.forOrder(
      order.merchantRef,
      {
        merchant_ref: order.merchantRef,
        amount: order.amount,
        items: buildCheckoutItems(
          [{ name: PRODUCT.name, qty: 1, price: PRODUCT.price }],
          order.amount,
          0,
          `Pesanan ${order.merchantRef}`,
        ),
        expires_in: 3600,
      },
      order.coolpaySession,
      { keyPrefix: 'toko-uji-node' },
    );
    // Store the session under the order's lock; the CoolPay call above ran outside it. With a database this is one
    // transaction: load the order row FOR UPDATE, merge the session lists (another request may have stored a
    // session meanwhile), save, and re-check that the order still awaits payment. Here the synchronous block after
    // the await does the same, because nothing else runs in between.
    const fresh = orders.get(order.id)!;
    fresh.coolpaySession = { ...session, sessions: mergeSessions(fresh.coolpaySession?.sessions ?? [], session.sessions) };
    if (fresh.status !== 'pending') {
      // Paid meanwhile: the session stays recorded, but no token is handed out.
      res.status(409).json({ error: 'order_paid' });
      return;
    }
    res.json({ token: session.token, expires_at: session.expires_at, attempt: session.attempt, reused: session.reused });
  } catch (err) {
    if (err instanceof CoolPayApiError) {
      console.error(`[checkout] ${err.name} ${err.status} ${err.code} request ${err.requestId}`);
      res.status(502).json({ error: 'checkout_failed', code: err.code });
      return;
    }
    console.error('[checkout]', err);
    res.status(502).json({ error: 'checkout_failed' });
  }
});

app.get('/api/orders/:id', async (req, res) => {
  const order = orders.get(req.params.id);
  if (!order) {
    res.status(404).json({ error: 'order_not_found' });
    return;
  }
  // Fallback when the callback is late: read every session of the order that has not passed its expires_at (a
  // replaced session's bills stay payable), at most once per 10 seconds per order. A read inside the customer's
  // request: no retries and a short timeout.
  const open = (order.coolpaySession?.sessions ?? []).filter(
    (known) => known.mode === coolpay.mode && Date.parse(known.expires_at) > Date.now(),
  );
  if (order.status === 'pending' && open.length > 0 && Date.now() - order.lastStatusCheck >= STATUS_CHECK_INTERVAL_MS) {
    order.lastStatusCheck = Date.now();
    for (const known of open) {
      try {
        const session = await coolpay.checkoutSessions.retrieve(known.id, { maxRetries: 0, timeoutMs: 5000 });
        const payment = session.status === 'completed' && session.payment?.status === 'PAID' ? session.payment : null;
        if (!payment) continue;
        if (payment.amount !== order.amount) {
          holdPayment(order, payment, `amount differs from the order total Rp ${order.amount}`);
          continue;
        }
        markPaid(order, { reference: payment.reference, method: payment.method, paidAt: payment.paid_at }, 'status_check');
        break;
      } catch (err) {
        console.error('[status check]', err instanceof Error ? err.message : err);
      }
    }
  }
  res.set('Cache-Control', 'no-store').json(publicOrder(order));
});

// For the demo's own tests: the latest callback attempts (no secrets, no signatures).
app.get('/api/callback-log', (_req, res) => {
  res.set('Cache-Control', 'no-store').json(callbackLog);
});

// Loopback only, on both IPv4 and IPv6: `localhost` in the callback URL may resolve to either.
for (const host of ['127.0.0.1', '::1']) {
  createServer(app)
    .on('error', (err) => console.warn(`[listen] ${host}:${PORT} not available: ${err.message}`))
    .listen(PORT, host);
}
console.log(
  `Toko Uji Node on http://localhost:${PORT} (${coolpay.mode}, API ${coolpay.baseUrl}, popup ${POPUP_SCRIPT}, ` +
    `callback secrets: ${CALLBACK_SECRETS.filter((secret) => secret.trim() !== '').length})`,
);
