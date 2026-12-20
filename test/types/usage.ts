// Type tests of the built ESM declarations (dist/index.d.ts), resolved by the package name like a user would.
import {
  CheckoutSessions,
  CoolPay,
  CoolPayApiError,
  CoolPayRateLimitError,
  CoolPayServerError,
  CoolPayValidationError,
  buildCheckoutItems,
  type CheckoutSession,
  type CoolPayEvent,
  type KnownCheckoutSession,
  type Mode,
  type OrderCheckoutSession,
  type StoredCheckoutSession,
  type Transaction,
} from '@cool-payment/node';

const coolpay = new CoolPay('cp_test_sk_x', { baseUrl: 'http://127.0.0.1:3043', timeoutMs: 5000, maxRetries: 1 });
const mode: Mode = coolpay.mode;
void mode;

export async function typed(): Promise<void> {
  const session: CheckoutSession = await coolpay.checkoutSessions.create(
    { merchant_ref: 'A-1', amount: 10000, items: buildCheckoutItems([], 10000, 0, 'Pesanan A-1') },
    { idempotencyKey: 'A-1-10000', signal: AbortSignal.timeout(5000) },
  );
  const token: string = session.token;
  void token;

  // @ts-expect-error items is required
  await coolpay.checkoutSessions.create({ merchant_ref: 'A-1', amount: 10000 });
  // @ts-expect-error amount is a number of rupiah, not a string
  await coolpay.checkoutSessions.create({ merchant_ref: 'A-1', amount: '10000', items: [] });
  // @ts-expect-error unknown fields are refused by the API, and by the types
  await coolpay.checkoutSessions.create({ merchant_ref: 'A-1', amount: 10000, items: [], fee: 1 });
  // @ts-expect-error GET calls take no idempotency key
  await coolpay.checkoutSessions.retrieve('id', { idempotencyKey: 'x' });

  const details = await coolpay.checkoutSessions.retrieve(session.id);
  const payment: Transaction | null = details.payment;
  if (payment?.instructions) {
    const code: string | null = payment.instructions.pay_code;
    void code;
  }

  const page = await coolpay.transactions.list({ status: 'PAID', limit: 100 });
  const cursor: string | null = page.next_cursor;
  void cursor;
  // @ts-expect-error status values are upper case
  await coolpay.transactions.list({ status: 'paid' });

  const methods = await coolpay.paymentMethods.list({ include_unavailable: true, group: 'va' });
  const fee: number = methods.items[0]!.fee.flat;
  void fee;
  const fees = await coolpay.paymentMethods.fees({ amount: 50000, method: 'qris' });
  void fees.items[0]!.net_amount;

  const link = await coolpay.paymentLinks.create({ title: 'Donasi', amount: 25000, reusable: true, max_uses: null });
  void link.url;
  const closed = await coolpay.transactions.close('TEST-0001', { idempotencyKey: 'close-TEST-0001' });
  void closed.paid_count;
}

export function handle(rawBody: string, header: string | undefined, secret: string): string {
  const event: CoolPayEvent = CoolPay.webhooks.constructEvent(rawBody, header, secret);
  switch (event.event) {
    case 'payment.succeeded': {
      const paidAt: string = event.paid_at;
      return `${event.merchant_ref} paid at ${paidAt} by ${event.method}`;
    }
    case 'payment.failed':
    case 'payment.expired': {
      // @ts-expect-error paid_at may be null for failed and expired payments
      const paidAt: string = event.paid_at;
      return `${event.status} ${paidAt}`;
    }
    case 'withdrawal.completed': {
      // @ts-expect-error a withdrawal has no merchant_ref
      void event.merchant_ref;
      const transferred: number = event.transfer_amount;
      return `${event.reference} #${event.payment_number}: ${transferred}`;
    }
    default:
      // An event this SDK version does not know yet: answer 200 and ignore it.
      return 'ignored';
  }
}

export function handleBoth(rawBody: string, header: string | null, sandbox: string, live: string | undefined): string {
  const secrets = [sandbox, live];
  const event = CoolPay.webhooks.constructEvent(rawBody, header, secrets);
  const mode: Mode | null = CoolPay.webhooks.verify(rawBody, header, secrets);
  const flag: Mode | null = CoolPay.webhooks.eventMode(event);
  const secretMode: Mode | null = CoolPay.webhooks.secretMode(sandbox);
  const cleaned: string = CoolPay.webhooks.normalizeSecret(live);
  // @ts-expect-error secrets are strings, not numbers
  CoolPay.webhooks.constructEvent(rawBody, header, [1]);
  return `${mode} ${flag} ${secretMode} ${cleaned.length}`;
}

export async function forOrder(stored: unknown): Promise<StoredCheckoutSession> {
  const session: OrderCheckoutSession = await coolpay.checkoutSessions.forOrder(
    'A-1',
    { merchant_ref: 'A-1', amount: 10000, items: buildCheckoutItems([], 10000, 0, 'Pesanan A-1') },
    stored,
    { keyPrefix: 'toko', timeoutMs: 5000 },
  );
  const reused: boolean = session.reused;
  const attempt: number = session.attempt;
  const sessions: KnownCheckoutSession[] = session.sessions;
  const sessionMode: Mode | '' = sessions[0]!.mode;
  // Older stored data may lack the list.
  const storedList: KnownCheckoutSession[] | undefined = (session as StoredCheckoutSession).sessions;
  const ended: boolean = coolpay.checkoutSessions.allEnded(stored);
  const endedAt: boolean = coolpay.checkoutSessions.allEnded(session, new Date()) || coolpay.checkoutSessions.allEnded(null, 0);
  const max: number = CheckoutSessions.MAX_SESSIONS;
  // @ts-expect-error allEnded takes a Date or milliseconds
  coolpay.checkoutSessions.allEnded(session, '2026-12-17');
  void reused;
  void attempt;
  void sessionMode;
  void storedList;
  void ended;
  void endedAt;
  void max;
  // @ts-expect-error forOrder builds the idempotency key itself
  await coolpay.checkoutSessions.forOrder('A-1', { merchant_ref: 'A-1', amount: 10000, items: [] }, null, { idempotencyKey: 'x' });
  const min: number = CheckoutSessions.MIN_REMAINING_SECONDS;
  void min;
  return session;
}

export function errors(err: unknown): number | null {
  if (err instanceof CoolPayRateLimitError) return err.retryAfter;
  if (err instanceof CoolPayServerError) return err.retryAfter;
  if (err instanceof CoolPayValidationError) {
    const reused: boolean = err.isIdempotencyKeyReused();
    return reused ? 0 : err.status;
  }
  if (err instanceof CoolPayApiError) {
    const code: string = err.code;
    const requestId: string | null = err.requestId;
    void code;
    void requestId;
    return err.status;
  }
  return null;
}

// @ts-expect-error the constructor needs the secret key
new CoolPay();
