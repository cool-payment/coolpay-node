// Toko Uji Node: a one-page shop paid with the CoolPay popup.
//
//   1. The browser asks this server for a checkout session (POST /api/orders/:id/checkout).
//   2. The server creates it with the secret key and a stable Idempotency-Key per order, and returns the token.
//   3. The browser opens the popup with CoolPay.pay(token).
//   4. CoolPay calls POST /coolpay/callback; the server verifies the signature on the RAW body and marks the
//      order paid. When no callback arrived yet, GET /api/orders/:id falls back to checkoutSessions.retrieve.
//   5. The page polls GET /api/orders/:id and shows "Lunas" only from that server status.
//
// Orders live in memory: restart the server and they are gone. Run with Node.js 22.18 or later (type stripping).

import express, { type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import {
  CoolPay,
  CoolPayApiError,
  CoolPaySignatureError,
  buildCheckoutItems,
  type CoolPayEvent,
  type PaymentEvent,
} from '@coolpay-id/node';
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
const CALLBACK_SECRET = required('COOLPAY_CALLBACK_SECRET');
const JS_BASE = process.env.COOLPAY_JS_BASE ?? 'https://coolpay.id';
const POPUP_SCRIPT = JS_BASE.endsWith('.js') ? JS_BASE : `${JS_BASE.replace(/\/+$/, '')}/v1/coolpay.js`;

const coolpay = new CoolPay(required('COOLPAY_SECRET_KEY'), {
  // Local testing: point the SDK at the dev API. Production leaves baseUrl out (https://api.coolpay.id).
  ...(process.env.COOLPAY_API_BASE ? { baseUrl: process.env.COOLPAY_API_BASE } : {}),
  appInfo: { name: 'Toko-Uji-Node', version: '1.0.0' },
});

const PRODUCT = { id: 'kopi-gayo-250', name: 'Kopi Arabika Gayo 250 g', price: 50_000 };
const STATUS_CHECK_INTERVAL_MS = 10_000;

interface Order {
  id: string;
  merchantRef: string;
  amount: number;
  status: 'pending' | 'paid';
  createdAt: string;
  sessionId: string | null;
  token: string | null;
  lastStatusCheck: number;
  paidReference: string | null;
  paidMethod: string | null;
  paidAt: string | null;
  confirmedBy: 'callback' | 'status_check' | null;
  /** Extra PAID references on an already paid order: a duplicate payment to refund by hand. */
  duplicatePayments: string[];
  lastEvent: string | null;
}

interface CallbackLogEntry {
  at: string;
  verified: boolean;
  httpStatus: number;
  reason?: string;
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
  };
}

function handleEvent(event: PaymentEvent): void {
  // Process once per (reference, status): CoolPay may deliver the same callback again.
  const key = `${event.reference}:${event.status}`;
  if (processed.has(key)) return;
  processed.add(key);

  const order = event.merchant_ref ? ordersByRef.get(event.merchant_ref) : undefined;
  if (!order) {
    console.warn(`[callback] unknown merchant_ref ${event.merchant_ref}: logged and answered 200`);
    return;
  }
  if (event.event === 'payment.succeeded') {
    if (event.amount !== order.amount) {
      // Never mark an order paid for a different amount; check it by hand.
      console.warn(`[callback] ${event.reference} paid ${event.amount} for ${order.merchantRef} of ${order.amount}`);
      order.lastEvent = 'amount_mismatch';
      return;
    }
    markPaid(order, { reference: event.reference, method: event.method, paidAt: event.paid_at }, 'callback');
  } else if (order.status !== 'paid') {
    // payment.failed / payment.expired: the order stays unpaid; the customer can pick another method. A late
    // payment.failed after payment.succeeded never unpays an order.
    order.lastEvent = event.event;
  }
}

const app = express();
app.disable('x-powered-by');

// The callback route takes the RAW body: verify the bytes CoolPay signed, never a re-serialised JSON.
app.post('/coolpay/callback', express.raw({ type: 'application/json', limit: '100kb' }), (req: Request, res: Response) => {
  if (!Buffer.isBuffer(req.body)) {
    logCallback({ verified: false, httpStatus: 400, reason: 'not_json' });
    res.status(400).json({ error: 'expected_json' });
    return;
  }
  let event: CoolPayEvent;
  try {
    event = CoolPay.webhooks.constructEvent(req.body, req.get('X-CoolPay-Signature'), CALLBACK_SECRET);
  } catch (err) {
    if (err instanceof CoolPaySignatureError) {
      logCallback({ verified: false, httpStatus: 401, reason: err.reason });
      res.status(401).json({ error: 'invalid_signature' });
      return;
    }
    logCallback({ verified: false, httpStatus: 400, reason: 'invalid_body' });
    res.status(400).json({ error: 'invalid_body' });
    return;
  }
  // A withdrawal (live money only) has no order to update here.
  if (event.event !== 'withdrawal.completed') handleEvent(event);
  logCallback({
    verified: true,
    httpStatus: 200,
    event: event.event,
    reference: event.reference,
    merchantRef: event.event === 'withdrawal.completed' ? null : event.merchant_ref,
    status: event.status,
  });
  // Answer fast: callbacks of one merchant are delivered in order, a slow endpoint holds the others.
  res.status(200).json({ received: true });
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
    sessionId: null,
    token: null,
    lastStatusCheck: 0,
    paidReference: null,
    paidMethod: null,
    paidAt: null,
    confirmedBy: null,
    duplicatePayments: [],
    lastEvent: null,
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
    const session = await coolpay.checkoutSessions.create(
      {
        merchant_ref: order.merchantRef,
        amount: order.amount,
        items: buildCheckoutItems(
          [{ name: PRODUCT.name, qty: 1, price: PRODUCT.price }],
          order.amount,
          0,
          `Pesanan ${order.merchantRef}`,
        ),
      },
      // Stable per order and amount: a double click or a retry returns the same session and token.
      { idempotencyKey: `toko-uji-node-${order.merchantRef}-${order.amount}` },
    );
    order.sessionId = session.id;
    order.token = session.token;
    res.json({ token: session.token, expires_at: session.expires_at });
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
  // Fallback when the callback is late: read the session, at most once per 10 seconds per order.
  if (order.status === 'pending' && order.sessionId && Date.now() - order.lastStatusCheck >= STATUS_CHECK_INTERVAL_MS) {
    order.lastStatusCheck = Date.now();
    try {
      const session = await coolpay.checkoutSessions.retrieve(order.sessionId);
      if (session.status === 'completed' && session.payment?.status === 'PAID' && session.payment.amount === order.amount) {
        markPaid(
          order,
          { reference: session.payment.reference, method: session.payment.method, paidAt: session.payment.paid_at },
          'status_check',
        );
      }
    } catch (err) {
      console.error('[status check]', err instanceof Error ? err.message : err);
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
console.log(`Toko Uji Node on http://localhost:${PORT} (${coolpay.mode}, API ${coolpay.baseUrl}, popup ${POPUP_SCRIPT})`);
