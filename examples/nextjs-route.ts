// Next.js App Router callback route, for example app/api/coolpay/callback/route.ts.
// `await req.text()` gives the raw body: verify it before any JSON parsing.
import { CoolPay, CoolPaySignatureError, type CoolPayEvent } from '@coolpay-id/node';

export const runtime = 'nodejs';

async function markOrderPaid(event: CoolPayEvent): Promise<void> {
  // Look the order up by event.merchant_ref; process once per (reference, status).
  void event;
}

export async function POST(req: Request): Promise<Response> {
  const rawBody = await req.text();
  let event: CoolPayEvent;
  try {
    event = CoolPay.webhooks.constructEvent(
      rawBody,
      req.headers.get('x-coolpay-signature'),
      process.env.COOLPAY_CALLBACK_SECRET ?? '',
    );
  } catch (err) {
    if (err instanceof CoolPaySignatureError) return Response.json({ error: 'invalid_signature' }, { status: 401 });
    throw err;
  }
  if (event.event === 'payment.succeeded') await markOrderPaid(event);
  return Response.json({ received: true });
}
