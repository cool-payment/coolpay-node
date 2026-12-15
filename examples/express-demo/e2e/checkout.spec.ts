// Pays a demo order through the real popup and the dashboard payment simulator of a CoolPay dev or sandbox stack.
//
// Env: COOLPAY_ENV_FILE (KEY=VALUE file with COOLPAY_SECRET_KEY, COOLPAY_CALLBACK_SECRET, COOLPAY_API_BASE,
// COOLPAY_DEV_API, COOLPAY_DEV_ORIGIN, COOLPAY_DASHBOARD_EMAIL, COOLPAY_DASHBOARD_PASSWORD) and optionally
// SCREENSHOT_DIR. The test never prints a secret.

import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoolPay, generateTestHeader } from '@coolpay-id/node';

function loadEnv(): Record<string, string> {
  const file = process.env.COOLPAY_ENV_FILE;
  if (!file) throw new Error('Set COOLPAY_ENV_FILE to the merchant env file of the dev stack.');
  const env: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  for (const name of ['COOLPAY_SECRET_KEY', 'COOLPAY_DEV_API', 'COOLPAY_DEV_ORIGIN', 'COOLPAY_DASHBOARD_EMAIL', 'COOLPAY_DASHBOARD_PASSWORD']) {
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
}
interface CallbackLogEntry {
  verified: boolean;
  httpStatus: number;
  reason?: string;
  event?: string;
  reference?: string;
  merchantRef?: string | null;
  status?: string;
}

const callbackLog = async (request: APIRequestContext) =>
  (await (await request.get('/api/callback-log')).json()) as CallbackLogEntry[];

test('pays a demo order with BCA Virtual Account through the popup and the dashboard simulator', async ({ page, browser, request }) => {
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

  // The signed callback arrived and was verified on the raw body.
  await expect
    .poll(async () => (await callbackLog(request)).find((entry) => entry.merchantRef === orderRef && entry.verified), {
      timeout: 60_000,
    })
    .toMatchObject({ verified: true, httpStatus: 200, event: 'payment.succeeded', reference: bill.reference, status: 'PAID' });

  const orderId = await page.locator('#order-ref').getAttribute('data-order-id');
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
  const after = (await callbackLog(request)).slice(before);
  expect(after.map((entry) => [entry.verified, entry.httpStatus])).toEqual(attempts.map(() => [false, 401]));
  expect(after.map((entry) => entry.reason)).toEqual(['mismatch', 'mismatch', 'malformed_header', 'missing_header', 'mismatch']);

  const unchanged = (await (await request.get(`/api/orders/${order.id}`)).json()) as DemoOrder;
  expect(unchanged).toMatchObject({ status: 'pending', reference: null, method: null, confirmed_by: null });
});
