// Next.js App Router callback route, for example app/api/coolpay/callback/route.ts.
// Read the raw body (capped in size) and verify it before any JSON parsing.
import { CoolPay, CoolPaySignatureError, type CoolPayEvent, type PaymentEvent } from '@cool-payment/node';

export const runtime = 'nodejs';

const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY ?? '');
// The callback secret of the key's mode and, optionally, the other mode's. Sandbox and live callbacks share one URL
// and one ordered queue: without the other secret, a callback of the other mode is refused 401 and holds every
// later callback for about an hour. Empty values are skipped.
const CALLBACK_SECRETS = [process.env.COOLPAY_CALLBACK_SECRET, process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE];

/** CoolPay callbacks are a few hundred bytes; refuse anything far larger before reading it. */
const MAX_BODY_BYTES = 64 * 1024;

/** The raw body, or `null` when it is larger than `limit` bytes. Never reads more than `limit` plus one chunk. */
async function readBody(req: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > limit) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function applyPayment(event: PaymentEvent): Promise<void> {
  // Look the order up by event.merchant_ref, matched exactly (case-sensitive; BINARY in MySQL), and check it has a
  // checkout session you stored for it in this mode; process once per (reference, status); compare event.amount
  // with the order total before marking it paid. A session's bills, also of a replaced session, stay payable until
  // its own expires_at, so apply a late payment.succeeded too. Unknown order: log it, still answer 200. A PAID bill
  // you do not apply (amount differs, no session): leave a note for staff, never cancel that order automatically.
  void event;
}

async function noteEndedBill(event: PaymentEvent): Promise<void> {
  // payment.failed and payment.expired are per bill, not per order: the customer can pick another method in the same
  // session. Add a note to the order and keep it payable; never cancel the order or restock from one failed or
  // expired bill, and never unpay an order that is already paid. Cancel only from a scheduled job, when
  // coolpay.checkoutSessions.allEnded(order.coolpaySession) is true and no session is known to be paid.
  void event;
}

export async function POST(req: Request): Promise<Response> {
  const rawBody = await readBody(req, MAX_BODY_BYTES);
  if (rawBody === null) return Response.json({ error: 'payload_too_large' }, { status: 413 });

  const signature = req.headers.get('x-coolpay-signature');
  let event: CoolPayEvent;
  try {
    event = CoolPay.webhooks.constructEvent(rawBody, signature, CALLBACK_SECRETS);
  } catch (err) {
    // No secret verifies: the only case answered 401. A missing secret (TypeError) becomes a 500, retried by CoolPay.
    if (err instanceof CoolPaySignatureError) return Response.json({ error: 'invalid_signature' }, { status: 401 });
    throw err;
  }

  // Verified, but of the mode this app does not use, or the body's sandbox flag disagrees with the secret that
  // signed it: log it and answer 200 without touching an order.
  const mode = CoolPay.webhooks.verify(rawBody, signature, CALLBACK_SECRETS);
  if (mode !== coolpay.mode || CoolPay.webhooks.eventMode(event) !== mode) {
    console.info(`CoolPay callback ${event.reference} (${mode} secret) ignored: this app runs in ${coolpay.mode}.`);
    return Response.json({ received: true, ignored: 'other_mode' });
  }

  // One callback URL receives every payment of the account. An app that only creates checkout sessions logs the
  // payments of a payment link or an open payment code and answers 200 without applying them.
  if (event.event !== 'withdrawal.completed' && (event.payment_link_id != null || event.payment_type === 'open')) {
    console.info(`CoolPay callback ${event.reference} ignored: a payment link or open payment code payment.`);
    return Response.json({ received: true, ignored: 'not_checkout' });
  }

  switch (event.event) {
    case 'payment.succeeded':
      await applyPayment(event);
      break;
    case 'payment.failed':
    case 'payment.expired':
      await noteEndedBill(event);
      break;
    case 'withdrawal.completed':
      // A withdrawal reached your bank account (live only). Record it once per (reference, payment_number).
      break;
    default:
      // An event this SDK version does not know yet: answer 200 so it does not hold the queue.
      break;
  }
  return Response.json({ received: true });
}
