// Server side of a checkout: get the order's session, send the token to the browser, read the status as a fallback.
import {
  CoolPay,
  CoolPayApiError,
  buildCheckoutItems,
  type CheckoutSessionDetails,
  type StoredCheckoutSession,
} from '@cool-payment/node';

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
  /** The checkout session kept with the order, for example in a JSON column. */
  coolpaySession: StoredCheckoutSession | null;
}

/** Called when the customer presses "Bayar": returns the token for CoolPay.pay(token) in the browser. */
export async function startCheckout(order: Order, save: (order: Order) => Promise<void>): Promise<{ token: string }> {
  // The stored session while its amount and mode are the same and at least 20 minutes remain; otherwise a new one
  // with the key order-<id>-<amount>-<attempt n+1>. A key of order and amount alone would replay an expired
  // session for 24 hours.
  const session = await coolpay.checkoutSessions.forOrder(
    order.id,
    {
      merchant_ref: order.id,
      amount: order.total,
      shipping_fee: order.shippingFee,
      items: buildCheckoutItems(order.lines, order.total, order.shippingFee, `Pesanan #${order.id}`),
      customer: { name: 'Rina', email: 'rina@example.com' },
      expires_in: 3600,
    },
    order.coolpaySession,
  );
  if (!session.reused) await save({ ...order, coolpaySession: session });
  return { token: session.token };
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
