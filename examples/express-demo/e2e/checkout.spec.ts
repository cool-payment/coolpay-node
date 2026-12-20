// Pays a demo order through the real popup and the dashboard payment simulator of a CoolPay dev or sandbox stack.
//
// Env: COOLPAY_ENV_FILE (KEY=VALUE file with COOLPAY_SECRET_KEY, COOLPAY_CALLBACK_SECRET, COOLPAY_API_BASE,
// COOLPAY_DEV_API, COOLPAY_DEV_ORIGIN, COOLPAY_DASHBOARD_EMAIL, COOLPAY_DASHBOARD_PASSWORD, and optionally
// COOLPAY_MERCHANT_CODE and COOLPAY_CALLBACK_SECRET_OTHER_MODE) and optionally SCREENSHOT_DIR. The test never
// prints a secret.

import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CoolPay, generateTestHeader } from '@cool-payment/node';
import { otherModeSecret, readEnvFile } from './env.ts';

function loadEnv(): Record<string, string> {
  if (!process.env.COOLPAY_ENV_FILE) throw new Error('Set COOLPAY_ENV_FILE to the merchant env file of the dev stack.');
  const env = readEnvFile();
  for (const name of [
    'COOLPAY_SECRET_KEY',
    'COOLPAY_CALLBACK_SECRET',
    'COOLPAY_DEV_API',
    'COOLPAY_DEV_ORIGIN',
    'COOLPAY_DASHBOARD_EMAIL',
    'COOLPAY_DASHBOARD_PASSWORD',
  ]) {
    if (!env[name]) throw new Error(`${name} missing in COOLPAY_ENV_FILE`);
  }
  // Refuse anything but a local or sandbox stack: this test pays bills.
  if (!/^cp_test_sk_/.test(env.COOLPAY_SECRET_KEY!)) throw new Error('The e2e test only runs with a sandbox key.');
  return env;
}

const env = loadEnv();
const screenshotDir = process.env.SCREENSHOT_DIR ?? join('test-results', 'screenshots');
mkdirSync(screenshotDir, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: join(screenshotDir, name), animations: 'disabled' });

interface DemoOrder {
  id: string;
  merchant_ref: string;
  status: 'pending' | 'paid';
  reference: string | null;
  method: string | null;
  confirmed_by: string | null;
  notes: string[];
  session_count: number;
  ended: boolean;
}
interface CallbackLogEntry {
  verified: boolean;
  httpStatus: number;
  reason?: string;
  ignored?: string;
  warning?: string;
  mode?: string;
  event?: string;
  reference?: string;
  merchantRef?: string | null;
  status?: string;
}

const callbackLog = async (request: APIRequestContext) =>
  (await (await request.get('/api/callback-log')).json()) as CallbackLogEntry[];

/** A payment callback body for a demo order, as CoolPay sends it (sandbox, the env file's merchant code). */
const paymentBody = (merchantRef: string, reference: string, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    event: 'payment.succeeded',
    reference,
    merchant_code: env.COOLPAY_MERCHANT_CODE ?? 'MRC-0000000',
    merchant_ref: merchantRef,
    amount: 50000,
    fee: 4000,
    total_paid: 50000,
    method: 'VA_BCA',
    status: 'PAID',
    paid_at: new Date().toISOString(),
    sandbox: true,
    ...overrides,
  });

/** A new demo order with a checkout session (one sandbox action), so callbacks for it can be applied. */
async function orderWithSession(request: APIRequestContext): Promise<DemoOrder> {
  const order = (await (await request.post('/api/orders')).json()) as DemoOrder;
  const checkout = await request.post(`/api/orders/${order.id}/checkout`);
  expect(checkout.status()).toBe(200);
  expect(await checkout.json()).toMatchObject({ attempt: 1, reused: false });
  return order;
}

/** Posts a callback signed with `secret`, the way CoolPay does. */
const sendCallback = (request: APIRequestContext, body: string, secret: string) =>
  request.post('/coolpay/callback', {
    headers: { 'content-type': 'application/json', 'X-CoolPay-Signature': generateTestHeader(body, secret) },
    data: body,
  });

test('pays a demo order with BCA Virtual Account through the popup and the dashboard simulator', async ({ page, browser, request }) => {
  test.setTimeout(360_000);
  const coolpay = new CoolPay(env.COOLPAY_SECRET_KEY!, { baseUrl: env.COOLPAY_API_BASE ?? env.COOLPAY_DEV_API });

  // 1. The shop page with a fresh order.
  await page.goto('/');
  await expect(page.locator('#pay')).toBeEnabled();
  const orderRef = (await page.locator('#order-ref').textContent())!.trim();
  expect(orderRef).toMatch(/^NODE-/);
  await expect(page.locator('#order-status')).toHaveText('Belum dibayar');
  await shot(page, '01-demo-shop.png');

  // 2. Bayar: the server creates the session, the page opens the popup with the token.
  await page.locator('#pay').click();
  const popup = page.frameLocator('iframe[title="Pembayaran CoolPay"]');
  await expect(popup.getByText('Bayar pakai apa?')).toBeVisible({ timeout: 90_000 });
  await expect(popup.getByText(orderRef)).toBeVisible();
  await expect(page.locator('#order-status')).toHaveText('Menunggu pembayaran');
  await shot(page, '02-popup-methods.png');

  // Bayar again (a double click, a second tab): the order's stored session comes back while 20 minutes or more
  // remain, without a new session or a replayed Idempotency-Key.
  const orderId = await page.locator('#order-ref').getAttribute('data-order-id');
  const again = await request.post(`/api/orders/${orderId}/checkout`);
  expect(again.status()).toBe(200);
  expect(await again.json()).toMatchObject({ attempt: 1, reused: true });

  // 3. Choose BCA Virtual Account and read the VA number.
  await popup.getByRole('button', { name: /BCA Virtual Account/ }).click();
  await expect(popup.getByText('Nomor virtual account BCA')).toBeVisible();
  const vaText = (await popup.getByText(/^\d{4}( \d{1,4})+$/).first().textContent())!.trim();
  const va = vaText.replace(/\s+/g, '');
  expect(va).toMatch(/^\d{10,20}$/);
  await shot(page, '03-popup-va.png');

  // The same bill through the SDK: one pending BCA VA bill for this order, with the same pay code.
  const list = await coolpay.transactions.list({ merchant_ref: orderRef });
  expect(list.data).toHaveLength(1);
  const bill = await coolpay.transactions.retrieve(list.data[0]!.reference);
  expect(bill).toMatchObject({ merchant_ref: orderRef, method: 'VA_BCA', method_code: 'va_bca', status: 'PENDING', amount: 50000 });
  expect(bill.instructions?.pay_code?.replace(/\s+/g, '')).toBe(va);

  // 4. A second page signed in to the dashboard as this merchant pays the VA in "Simulator pembayaran".
  const dashboard = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const signIn = await dashboard.request.post(`${env.COOLPAY_DEV_API}/api/auth/sign-in/email`, {
      headers: { origin: env.COOLPAY_DEV_ORIGIN! },
      data: { email: env.COOLPAY_DASHBOARD_EMAIL, password: env.COOLPAY_DASHBOARD_PASSWORD },
    });
    expect(signIn.status()).toBe(200);
    expect((await dashboard.cookies(env.COOLPAY_DEV_API)).length).toBeGreaterThan(0);

    const admin = await dashboard.newPage();
    await admin.goto(`${env.COOLPAY_DEV_ORIGIN}/dashboard/integration/sandbox`);
    const simulator = admin.getByRole('region', { name: 'Simulator pembayaran' });
    await expect(simulator).toBeVisible({ timeout: 60_000 });
    await simulator.getByPlaceholder('Nomor VA, isi QR, atau kode e-wallet').fill(va);
    await simulator.getByRole('button', { name: 'Cari' }).click();
    await expect(simulator.getByText(bill.reference)).toBeVisible();
    await expect(simulator.getByText('Rp 50.000')).toBeVisible();
    await simulator.scrollIntoViewIfNeeded();
    await shot(admin, '04-dashboard-simulator.png');
    await simulator.getByRole('button', { name: 'Bayar', exact: true }).click();
    await expect(admin.getByText(`${bill.reference} berhasil dibayar`)).toBeVisible();
  } finally {
    await dashboard.close();
  }

  // 5. The popup picks up the paid status by itself.
  await page.bringToFront();
  await expect(popup.getByText('Terima kasih, pembayaran Anda berhasil.')).toBeVisible({ timeout: 60_000 });
  await expect(popup.getByText(bill.reference)).toBeVisible();
  await shot(page, '05-popup-paid.png');

  // 6. Back to the shop: "Lunas" comes from the server (signed callback or session status), not from onSuccess.
  await popup.getByRole('button', { name: /^Kembali ke / }).click();
  await expect(page.locator('iframe[title="Pembayaran CoolPay"]')).toHaveCount(0);
  await expect(page.locator('#order-status')).toHaveText('Lunas', { timeout: 60_000 });
  await expect(page.locator('#paid-detail')).toContainText(bill.reference);
  await shot(page, '06-demo-paid.png');

  // The signed callback arrived and was verified on the raw body. The outbox of a busy shared dev stack can take
  // more than a minute to send it (72 s for the first attempt was seen on 17 Dec), so allow three.
  await expect
    .poll(async () => (await callbackLog(request)).find((entry) => entry.merchantRef === orderRef && entry.verified), {
      timeout: 180_000,
    })
    .toMatchObject({ verified: true, httpStatus: 200, event: 'payment.succeeded', reference: bill.reference, status: 'PAID' });

  const order = (await (await request.get(`/api/orders/${orderId}`)).json()) as DemoOrder;
  expect(order).toMatchObject({ merchant_ref: orderRef, status: 'paid', reference: bill.reference, method: 'VA_BCA' });
  expect(['callback', 'status_check']).toContain(order.confirmed_by);
  expect((await coolpay.transactions.retrieve(bill.reference)).status).toBe('PAID');
});

test('a callback with a bad signature gets 401 and does not change the order', async ({ request }) => {
  const order = (await (await request.post('/api/orders')).json()) as DemoOrder;
  expect(order.status).toBe('pending');
  const body = JSON.stringify({
    event: 'payment.succeeded',
    reference: 'TEST-FORGED',
    merchant_code: 'MRC-0000000',
    merchant_ref: order.merchant_ref,
    amount: 50000,
    fee: 4000,
    total_paid: 50000,
    method: 'VA_BCA',
    status: 'PAID',
    paid_at: new Date().toISOString(),
    sandbox: true,
  });
  const attempts: Array<[string, Record<string, string>, string]> = [
    ['wrong secret', { 'X-CoolPay-Signature': generateTestHeader(body, 'cp_test_whsec_not-the-merchant-secret') }, body],
    ['zero signature', { 'X-CoolPay-Signature': `sha256=${'0'.repeat(64)}` }, body],
    ['malformed', { 'X-CoolPay-Signature': 'sha256=abc' }, body],
    ['missing', {}, body],
    ['tampered body', { 'X-CoolPay-Signature': generateTestHeader(body, 'cp_test_whsec_x') }, body.replace('50000', '5000')],
  ];
  const before = (await callbackLog(request)).length;
  for (const [label, headers, payload] of attempts) {
    const res = await request.post('/coolpay/callback', {
      headers: { 'content-type': 'application/json', ...headers },
      data: payload,
    });
    expect(res.status(), label).toBe(401);
    expect(await res.json(), label).toEqual({ error: 'invalid_signature' });
  }
  // A late real callback of an earlier test may land in between: keep the refused attempts and anything that
  // verified for this order.
  const after = (await callbackLog(request))
    .slice(before)
    .filter((entry) => !entry.verified || entry.merchantRef === order.merchant_ref);
  expect(after.map((entry) => [entry.verified, entry.httpStatus])).toEqual(attempts.map(() => [false, 401]));
  expect(after.map((entry) => entry.reason)).toEqual(['mismatch', 'mismatch', 'malformed_header', 'missing_header', 'mismatch']);

  const unchanged = (await (await request.get(`/api/orders/${order.id}`)).json()) as DemoOrder;
  expect(unchanged).toMatchObject({ status: 'pending', reference: null, method: null, confirmed_by: null });
});

test('verified callbacks that must not touch an order get 200 ignored, and the order stays unpaid', async ({ request }) => {
  const order = (await (await request.post('/api/orders')).json()) as DemoOrder;
  expect(order.status).toBe('pending');
  const sandboxSecret = env.COOLPAY_CALLBACK_SECRET!;
  const liveSecret = otherModeSecret(env);
  const run = Date.now().toString(36).toUpperCase();
  const payment = (reference: string, overrides: Record<string, unknown> = {}) =>
    paymentBody(order.merchant_ref, reference, overrides);
  const withdrawal = JSON.stringify({
    event: 'withdrawal.completed',
    reference: `WD-${run}`,
    merchant_code: env.COOLPAY_MERCHANT_CODE ?? 'MRC-0000000',
    amount: 363144,
    fee: 2000,
    fee_bearer: 'merchant',
    transfer_amount: 361144,
    bank_code: 'BCA',
    account_last4: '4821',
    status: 'COMPLETED',
    transfer_date: '2026-12-16',
    paid_at: new Date().toISOString(),
    payment_number: 1,
    sandbox: false,
  });

  const cases: Array<[label: string, body: string, secret: string, ignored: string, mode: string]> = [
    // A correctly signed sandbox callback whose body says live: it must never mark an order paid.
    ['sandbox secret, sandbox: false', payment(`TEST-${run}-1`, { sandbox: false }), sandboxSecret, 'mode_mismatch', 'sandbox'],
    // Live callbacks reach the same URL while this shop runs with a sandbox key: 200, not 401.
    ['live secret, sandbox: false', payment(`LIVE-${run}-2`, { sandbox: false }), liveSecret, 'other_mode', 'live'],
    ['live secret, sandbox: true', payment(`LIVE-${run}-3`), liveSecret, 'other_mode', 'live'],
    ['withdrawal.completed, live secret', withdrawal, liveSecret, 'other_mode', 'live'],
    ['unknown order', payment(`TEST-${run}-4`, { merchant_ref: `NODE-UNKNOWN-${run}` }), sandboxSecret, 'unknown_order', 'sandbox'],
    // merchant_ref is matched exactly: another case is another order.
    ['merchant_ref in lower case', payment(`TEST-${run}-5`, { merchant_ref: order.merchant_ref.toLowerCase() }), sandboxSecret, 'unknown_order', 'sandbox'],
    // The same callback URL receives payment links and open payment codes of the account: never applied here.
    ['a payment link', payment(`TEST-${run}-6`, { payment_link_id: 'lnk_e2e', payment_link_code: 'E2E123' }), sandboxSecret, 'payment_link', 'sandbox'],
    ['an open payment code', payment(`TEST-${run}-7`, { payment_type: 'open', parent_reference: `TEST-${run}-OPEN` }), sandboxSecret, 'open_payment_code', 'sandbox'],
    // This order never got a checkout session, so no bill of it can be paid: held for staff, not applied.
    ['an order without a session', payment(`TEST-${run}-8`), sandboxSecret, 'no_session', 'sandbox'],
  ];

  const before = (await callbackLog(request)).length;
  for (const [label, body, secret, ignored] of cases) {
    const res = await sendCallback(request, body, secret);
    expect(res.status(), `${label} (a server started without the e2e other-mode secret answers 401)`).toBe(200);
    expect(await res.json(), label).toEqual({ received: true, ignored });
  }
  // Only the entries of these cases: a late real callback of an earlier test may land in between.
  const references = new Set(cases.map(([, body]) => (JSON.parse(body) as { reference: string }).reference));
  const after = (await callbackLog(request)).slice(before).filter((entry) => references.has(entry.reference ?? ''));
  expect(after.map((entry) => [entry.verified, entry.httpStatus, entry.ignored, entry.mode])).toEqual(
    cases.map(([, , , ignored, mode]) => [true, 200, ignored, mode]),
  );

  const unchanged = (await (await request.get(`/api/orders/${order.id}`)).json()) as DemoOrder;
  expect(unchanged).toMatchObject({ status: 'pending', reference: null, method: null, confirmed_by: null, session_count: 0, ended: false });
  expect(unchanged.notes).toEqual([expect.stringContaining(`payment TEST-${run}-8 of Rp 50000 not applied`)]);
});

test('a verified callback with another merchant code is still applied, with a configuration warning', async ({ request }) => {
  // The signature proves the callback is for this merchant's secret; a wrong COOLPAY_MERCHANT_CODE must never drop
  // a payment.
  const order = await orderWithSession(request);
  const reference = `TEST-${Date.now().toString(36).toUpperCase()}-MC`;
  const body = paymentBody(order.merchant_ref, reference, { merchant_code: 'MRC-0000000' });
  const before = (await callbackLog(request)).length;
  const res = await sendCallback(request, body, env.COOLPAY_CALLBACK_SECRET!);
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ received: true });

  const entry = (await callbackLog(request)).slice(before).find((logged) => logged.reference === reference);
  const expectWarning = Boolean(env.COOLPAY_MERCHANT_CODE) && env.COOLPAY_MERCHANT_CODE !== 'MRC-0000000';
  expect(entry).toMatchObject({ verified: true, httpStatus: 200, event: 'payment.succeeded', reference, mode: 'sandbox' });
  expect(entry!.ignored).toBeUndefined();
  expect(entry!.warning).toBe(expectWarning ? 'merchant_code_mismatch' : undefined);

  const paid = (await (await request.get(`/api/orders/${order.id}`)).json()) as DemoOrder;
  expect(paid).toMatchObject({ status: 'paid', reference, method: 'VA_BCA', confirmed_by: 'callback' });
});

test('a failed or expired bill is a note only: the order stays payable and another bill can still pay it', async ({ request }) => {
  // payment.failed and payment.expired are per bill: the customer can pick another method in the same session.
  const order = await orderWithSession(request);
  const run = Date.now().toString(36).toUpperCase();
  const secret = env.COOLPAY_CALLBACK_SECRET!;
  const ended: Array<[event: string, status: string, reference: string]> = [
    ['payment.failed', 'FAILED', `TEST-${run}-F`],
    ['payment.expired', 'EXPIRED', `TEST-${run}-E`],
  ];
  for (const [event, status, reference] of ended) {
    const res = await sendCallback(request, paymentBody(order.merchant_ref, reference, { event, status, paid_at: null }), secret);
    expect(res.status(), event).toBe(200);
    expect(await res.json(), event).toEqual({ received: true });
  }
  const stillPayable = (await (await request.get(`/api/orders/${order.id}`)).json()) as DemoOrder;
  expect(stillPayable).toMatchObject({ status: 'pending', reference: null, confirmed_by: null, session_count: 1, ended: false });
  expect(stillPayable.notes).toHaveLength(2);
  expect(stillPayable.notes[0]).toContain(`payment.failed for bill ${ended[0]![2]}`);
  expect(stillPayable.notes[1]).toContain(`payment.expired for bill ${ended[1]![2]}`);
  expect(stillPayable.notes.join(' ')).toContain('stays payable');

  // Another bill of the same order (another method) pays it.
  const paidBy = `TEST-${run}-P`;
  expect((await sendCallback(request, paymentBody(order.merchant_ref, paidBy, { method: 'QRIS' }), secret)).status()).toBe(200);
  const paid = (await (await request.get(`/api/orders/${order.id}`)).json()) as DemoOrder;
  expect(paid).toMatchObject({ status: 'paid', reference: paidBy, method: 'QRIS', confirmed_by: 'callback' });
});
