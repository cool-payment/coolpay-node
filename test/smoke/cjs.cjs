// The built CommonJS entry resolves through package.json "exports" and exposes the public API.
const assert = require('node:assert/strict');
const { CoolPay, CoolPayApiError, CoolPayError, buildCheckoutItems, verifySignature, webhooks, VERSION } = require('@cool-payment/node');

assert.equal(typeof CoolPay, 'function');
assert.equal(new CoolPay('cp_live_sk_smoke0123456789').mode, 'live');
assert.equal(CoolPay.webhooks, webhooks);
assert.equal(typeof verifySignature, 'function');
assert.ok(new CoolPayApiError({ status: 400, code: 'x', message: 'm', requestId: null }) instanceof CoolPayError);
assert.equal(buildCheckoutItems([{ name: 'A', qty: 2, price: 5000 }], 10000, 0, 'X').length, 1);
assert.equal(require.resolve('@cool-payment/node').endsWith('dist/index.cjs'), true);
console.log(`cjs ok: @cool-payment/node ${VERSION} on Node.js ${process.versions.node}`);
