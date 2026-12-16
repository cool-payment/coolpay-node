// Public request and response types of the CoolPay Merchant API.
//
// Written by hand for readable editor hovers and docs, and checked against the types generated from
// `openapi/merchant-api.json` (see `src/generated/openapi.ts` and `test/types/contract.ts`), so a change in
// the contract fails the type tests instead of drifting silently. Field names are snake_case, amounts are
// whole rupiah, and times are ISO 8601 UTC strings, exactly as the API sends them.

/** `sandbox` for `cp_test_sk_` keys, `live` for `cp_live_sk_` keys. */
export type Mode = 'sandbox' | 'live';

/**
 * A payment method code. The known codes are listed for autocomplete; any other string is accepted so a new
 * method CoolPay adds later does not need an SDK update.
 */
export type MethodCode =
  | 'va_bca'
  | 'va_mandiri'
  | 'va_bni'
  | 'va_bri'
  | 'va_permata'
  | 'va_cimb'
  | 'qris'
  | 'ovo'
  | (string & {});

export type MethodGroup = 'qris' | 'va' | 'ewallet';

/** `closed`: fixed amount, the pay code is used once. `open`: the customer picks the amount, reusable until closed. */
export type PaymentType = 'closed' | 'open';

/** Status of one bill (transaction). The same values as `status` in the callback. */
export type TransactionStatus = 'PENDING' | 'PAID' | 'FAILED' | 'EXPIRED' | 'CANCELED';

/**
 * Status of a checkout session. `expired` is not final: a late payment is still recorded and the session then
 * becomes `completed`.
 */
export type CheckoutSessionStatus = 'open' | 'completed' | 'expired';

export type PaymentLinkStatus = 'active' | 'completed' | 'expired' | 'disabled';

/** The error body of every CoolPay API error. Branch on `errorCode`, never on `message`. */
export interface ApiErrorBody {
  errorCode: string;
  message: string;
  details?: unknown;
}

// ---------------------------------------------------------------------------------------------------------------
// Checkout sessions
// ---------------------------------------------------------------------------------------------------------------

/** One order line. `qty x price` of all lines plus `shipping_fee` must equal `amount`. */
export interface CheckoutItem {
  /** 1 to 120 characters. */
  name: string;
  /** 1 to 10,000. */
  qty: number;
  /** Whole rupiah, 0 to 100,000,000. */
  price: number;
  /** HTTPS only, at most 2048 characters. */
  image_url?: string;
}

export interface Customer {
  name?: string;
  email?: string;
  /** An Indonesian mobile number (`08`, `628`, or `+628`). Leave it out when the number does not match. */
  phone?: string;
}

export interface CheckoutSessionCreateParams {
  /** Your order number, 1 to 64 characters. */
  merchant_ref: string;
  /** Order total in whole rupiah, 10,000 to 100,000,000. The customer pays exactly this. */
  amount: number;
  /** Whole rupiah, default 0. */
  shipping_fee?: number;
  /** 1 to 100 lines. See `buildCheckoutItems` for orders with discounts, taxes, or fees. */
  items: CheckoutItem[];
  customer?: Customer;
  /** Limit the methods offered in the popup. Empty or absent: every method active on your account. */
  methods?: MethodCode[];
  /** Session lifetime in seconds, at least 600. */
  expires_in?: number;
}

export interface CheckoutSessionItem {
  name: string;
  qty: number;
  price: number;
  image_url: string | null;
}

/** The answer of `POST /v1/checkout/sessions`. Send `token` to the browser and keep `id` on your server. */
export interface CheckoutSession {
  id: string;
  /** Opens the popup: `CoolPay.pay(token)`. Treat it like a one-off password for this order. */
  token: string;
  status: CheckoutSessionStatus;
  mode: Mode;
  merchant_ref: string;
  amount: number;
  shipping_fee: number;
  methods: string[];
  items: CheckoutSessionItem[];
  expires_at: string;
  created_at: string;
}

/** The answer of `GET /v1/checkout/sessions/{id}`: the session status and its latest bill. */
export interface CheckoutSessionDetails {
  id: string;
  status: CheckoutSessionStatus;
  mode: Mode;
  merchant_ref: string;
  amount: number;
  expires_at: string;
  created_at: string;
  /** The bill the popup shows (the first paid one once the session is `completed`), or `null`. */
  payment: Transaction | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------------------------

export interface PaymentInstructionSection {
  title: string;
  steps: string[];
}

/** Payment steps for the customer, present while the bill is `PENDING`. */
export interface PaymentInstructions {
  title: string;
  /** The virtual account number, or `null` for QRIS. */
  pay_code: string | null;
  /** The QRIS content to render as a QR code, or `null` for virtual accounts. */
  qr_string: string | null;
  sections: PaymentInstructionSection[];
}

/** A transaction as listed by `GET /v1/transactions` (without `instructions`). */
export interface TransactionSummary {
  reference: string;
  merchant_ref: string | null;
  payment_type: PaymentType;
  /** Upper case, the same as the callback (`VA_BCA`, `QRIS`). */
  method: string;
  /** Lower case method code (`va_bca`, `qris`). */
  method_code: string;
  status: TransactionStatus;
  amount: number | null;
  fee: number | null;
  total_paid: number | null;
  net_amount: number | null;
  paid_at: string | null;
  expires_at: string | null;
  created_at: string;
  sandbox: boolean;
  payment_link_id: string | null;
  payment_link_code: string | null;
  parent_reference: string | null;
  paid_count: number | null;
  paid_amount: number | null;
}

/** A transaction (bill) with its payment instructions. */
export interface Transaction extends TransactionSummary {
  instructions: PaymentInstructions | null;
}

export interface TransactionCreateParams {
  /** Default `closed`. `open` is for virtual accounts only and takes no `amount`. */
  payment_type?: PaymentType;
  method: MethodCode;
  /** Your order number, 1 to 64 characters. */
  merchant_ref: string;
  /** Required for `closed`, absent for `open`. Whole rupiah, 10,000 to 100,000,000. */
  amount?: number;
  customer?: Customer;
  description?: string;
  /** Seconds, within the method's `expires_in` range from `paymentMethods.list()`. */
  expires_in?: number;
}

export interface TransactionListParams {
  /** 1 to 100, default 20. */
  limit?: number;
  /** `next_cursor` of the previous page. */
  cursor?: string;
  status?: TransactionStatus;
  method?: MethodCode;
  merchant_ref?: string;
  /** ISO 8601 date-time with a time zone, for example `2026-12-01T00:00:00+07:00`. */
  created_from?: string;
  created_to?: string;
}

export interface TransactionList {
  data: TransactionSummary[];
  has_more: boolean;
  next_cursor: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Payment links
// ---------------------------------------------------------------------------------------------------------------

export interface PaymentLinkCreateParams {
  title: string;
  note?: string | null;
  /** Whole rupiah, 10,000 to 100,000,000. */
  amount: number;
  /** Default `false` (paid once). */
  reusable?: boolean;
  /** For reusable links: 1 to 9999, or `null` for no limit. */
  max_uses?: number | null;
}

export interface PaymentLink {
  id: string;
  code: string;
  /** The page to share with your customer. */
  url: string;
  title: string;
  note: string | null;
  amount: number;
  reusable: boolean;
  max_uses: number | null;
  paid_count: number;
  status: PaymentLinkStatus;
  expires_at: string | null;
  created_at: string;
  sandbox: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Payment methods
// ---------------------------------------------------------------------------------------------------------------

export interface PaymentMethodListParams {
  /** Also list methods that cannot be used right now, with `unavailable_reason`. */
  include_unavailable?: boolean | 'true' | 'false';
  group?: MethodGroup;
}

export interface PaymentMethodFee {
  /** Flat part in rupiah. */
  flat: number;
  /** Percentage part in basis points (70 = 0.7%). */
  percent_bps: number;
}

export interface PaymentMethod {
  code: string;
  name: string;
  group: MethodGroup;
  group_name: string;
  icon_url: string | null;
  available: boolean;
  unavailable_reason: 'disabled_by_merchant' | 'maintenance' | 'disrupted' | null;
  fee: PaymentMethodFee;
  min_amount: number;
  max_amount: number;
  payment_types: PaymentType[];
  /** Allowed `expires_in` range in seconds, or `null` for e-wallets. */
  expires_in: { min: number; max: number; default: number } | null;
}

export interface PaymentMethodList {
  sandbox: boolean;
  items: PaymentMethod[];
}

export interface PaymentMethodFeesParams {
  /** Whole rupiah, 10,000 to 100,000,000. */
  amount: number;
  /** One method only; absent for every method. */
  method?: MethodCode;
}

export interface PaymentMethodFeeQuote {
  method_code: string;
  fee: number;
  total_paid: number;
  /** What you receive: `total_paid - fee`. */
  net_amount: number;
}

export interface PaymentMethodFees {
  amount: number;
  items: PaymentMethodFeeQuote[];
}

// ---------------------------------------------------------------------------------------------------------------
// Callback events (webhooks)
// ---------------------------------------------------------------------------------------------------------------

export type CoolPayEventType = 'payment.succeeded' | 'payment.failed' | 'payment.expired' | 'withdrawal.completed';

/** Fields every payment callback carries, in the order CoolPay writes them. */
export interface PaymentEventFields {
  /** The bill reference. One checkout session can have several bills (the customer changed method). */
  reference: string;
  merchant_code: string;
  /** Your order number from `merchant_ref`. */
  merchant_ref: string | null;
  amount: number;
  fee: number;
  total_paid: number;
  /** Upper case method (`VA_BCA`, `QRIS`). */
  method: string;
  sandbox: boolean;
  /** Present only for payments made on a payment link page. */
  payment_link_id?: string;
  payment_link_code?: string;
  /** Present only for a payment into an open payment code. */
  payment_type?: 'open';
  /** The open payment code's reference, present only with `payment_type`. */
  parent_reference?: string;
}

export interface PaymentSucceededEvent extends PaymentEventFields {
  event: 'payment.succeeded';
  status: 'PAID';
  paid_at: string;
}

export interface PaymentFailedEvent extends PaymentEventFields {
  event: 'payment.failed';
  status: 'FAILED';
  paid_at: string | null;
}

export interface PaymentExpiredEvent extends PaymentEventFields {
  event: 'payment.expired';
  status: 'EXPIRED';
  paid_at: string | null;
}

/** The callback of one bill: `payment.succeeded`, `payment.failed`, or `payment.expired`. */
export type PaymentEvent = PaymentSucceededEvent | PaymentFailedEvent | PaymentExpiredEvent;

/**
 * A withdrawal of your balance was transferred to your bank account. Withdrawals move live money only, so this
 * callback is signed with the LIVE callback secret and `sandbox` is always `false`, and it reaches the same callback
 * URL as payment callbacks. It has no `merchant_ref`, `method`, or `total_paid`. Process it once per (`reference`,
 * `payment_number`).
 */
export interface WithdrawalCompletedEvent {
  event: 'withdrawal.completed';
  /** The withdrawal reference, for example `WD-20261121-AB12CD`. */
  reference: string;
  merchant_code: string;
  /** The withdrawal amount in whole rupiah. */
  amount: number;
  /** The withdrawal fee; 0 when CoolPay bears it (`fee_bearer` is `coolpay`). */
  fee: number;
  fee_bearer: 'merchant' | 'coolpay';
  /** What was transferred to the bank account. */
  transfer_amount: number;
  /** For example `BCA`. */
  bank_code: string;
  /** The last four digits of the destination account. */
  account_last4: string;
  status: 'COMPLETED';
  /** The transfer date on the bank statement (WIB), `YYYY-MM-DD`. */
  transfer_date: string | null;
  /** When CoolPay recorded the transfer. */
  paid_at: string | null;
  /**
   * 1 for the first transfer. When CoolPay corrects a transfer and pays the withdrawal again, the same `reference`
   * comes again with `payment_number` one higher.
   */
  payment_number: number;
  sandbox: false;
}

/**
 * The JSON body of a CoolPay callback. Narrow on `event`, and give your `switch` a `default` branch that answers
 * 200 for events this SDK version does not know yet.
 */
export type CoolPayEvent = PaymentEvent | WithdrawalCompletedEvent;
