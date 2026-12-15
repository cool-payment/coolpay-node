// Server side of a checkout: create a session, send the token to the browser, read the status as a fallback.
import { CoolPay, CoolPayApiError, buildCheckoutItems, type CheckoutSessionDetails } from '@coolpay-id/node';

const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY ?? '', {
  // Leave baseUrl out in production; set it to a test server in your own tests.
  baseUrl: process.env.COOLPAY_API_BASE,
  appInfo: { name: 'toko-contoh', version: '1.0.0', url: 'https://toko-contoh.example' },
});

interface Order {
  id: string;
  total: number;
  shippingFee: number;
  lines: Array<{ name: string; qty: number; price: number }>;
}

/** Called when the customer presses "Bayar": returns the token for CoolPay.pay(token) in the browser. */
export async function startCheckout(order: Order): Promise<{ token: string; sessionId: string }> {
  const session = await coolpay.checkoutSessions.create(
    {
      merchant_ref: order.id,
      amount: order.total,
      shipping_fee: order.shippingFee,
      items: buildCheckoutItems(order.lines, order.total, order.shippingFee, `Pesanan #${order.id}`),
      customer: { name: 'Rina', email: 'rina@example.com' },
    },
    // Stable per order and amount: a double click or a retry returns the same session.
    { idempotencyKey: `order-${order.id}-${order.total}` },
  );
  return { token: session.token, sessionId: session.id };
}

/** Fallback when the callback is late: is the session paid? */
export async function isPaid(sessionId: string): Promise<boolean> {
  try {
    const session: CheckoutSessionDetails = await coolpay.checkoutSessions.retrieve(sessionId);
    return session.status === 'completed' && session.payment?.status === 'PAID';
  } catch (err) {
    if (err instanceof CoolPayApiError && err.status === 404) return false;
    throw err;
  }
}
