// The built ESM entry resolves through package.json "exports" and exposes the public API.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CoolPay, CoolPayApiError, CoolPayError, buildCheckoutItems, verifySignature, webhooks, VERSION } from '@cool-payment/node';

assert.equal(typeof CoolPay, 'function');
assert.equal(new CoolPay('cp_test_sk_smoke0123456789').mode, 'sandbox');
assert.equal(CoolPay.webhooks, webhooks);
assert.equal(typeof verifySignature, 'function');
assert.ok(new CoolPayApiError({ status: 400, code: 'x', message: 'm', requestId: null }) instanceof CoolPayError);
assert.deepEqual(buildCheckoutItems([], 10000, 0, 'Pesanan #1'), [{ name: 'Pesanan #1', qty: 1, price: 10000 }]);
// Edge runtimes have no Node.js built-ins: the bundles must not import or require any statically.
for (const file of ['index.js', 'index.cjs']) {
  const code = readFileSync(new URL(`../../dist/${file}`, import.meta.url), 'utf8');
  assert.doesNotMatch(code, /\bfrom\s*["']node:|\brequire\(\s*["']|\bimport\(\s*["']/, `${file} has a static module reference`);
}
console.log(`esm ok: @cool-payment/node ${VERSION} on Node.js ${process.versions.node}`);
