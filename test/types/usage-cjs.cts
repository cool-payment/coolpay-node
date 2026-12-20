// Type tests of the built CommonJS declarations (dist/index.d.cts).
import cp = require('@cool-payment/node');

const coolpay = new cp.CoolPay('cp_test_sk_x');
export const mode: cp.Mode = coolpay.mode;
export const verified: boolean = cp.CoolPay.webhooks.verifySignature('{}', 'sha256=00', 'cp_test_whsec_x');
export const items: cp.CheckoutItem[] = cp.buildCheckoutItems([], 10000, 0, 'Pesanan #1');
// @ts-expect-error the raw body must be a string or bytes, not a parsed object
cp.verifySignature({ event: 'payment.succeeded' }, 'sha256=00', 'cp_test_whsec_x');
