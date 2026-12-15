# @coolpay-id/node

SDK resmi CoolPay untuk Node.js dan TypeScript. Dengan SDK ini server Anda bisa membuat sesi checkout untuk popup
pembayaran, membaca status pembayaran, membuat tagihan dan link pembayaran, melihat metode pembayaran beserta
biayanya, serta memverifikasi callback dari CoolPay.

- Tanpa dependensi runtime. Memakai `fetch` bawaan runtime.
- Node.js 18 atau lebih baru, Bun, Deno, dan edge runtime yang punya `fetch`.
- Paket ESM dan CommonJS, lengkap dengan tipe TypeScript untuk setiap request dan response.
- Retry otomatis yang aman (selalu dengan `Idempotency-Key`), timeout, dan `AbortSignal` per panggilan.
- Verifikasi signature callback dengan perbandingan waktu konstan.

> Kunci rahasia (`cp_test_sk_...` atau `cp_live_sk_...`) hanya boleh ada di server. Jangan pernah mengirimnya ke
> browser atau aplikasi seluler. Browser hanya menerima `token` sesi checkout.

## Instalasi

```bash
npm install @coolpay-id/node
```

Simpan kunci di variabel lingkungan server, misalnya:

```bash
COOLPAY_SECRET_KEY=cp_test_sk_...       # Dashboard > Integrasi > Sandbox
COOLPAY_CALLBACK_SECRET=cp_test_whsec_... # rahasia callback, untuk verifikasi signature
```

## Mulai cepat

Alurnya ada tiga langkah: server Anda membuat sesi checkout, browser membuka popup CoolPay dengan `token` sesi itu,
lalu CoolPay mengirim callback bertanda tangan ke server Anda saat tagihan lunas.

### 1. Server membuat sesi checkout

```ts
import express from 'express';
import { CoolPay, buildCheckoutItems } from '@coolpay-id/node';

const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!);
const app = express();

app.post('/api/orders/:id/checkout', express.json(), async (req, res) => {
  const order = await findOrder(req.params.id); // pesanan dari database Anda

  const session = await coolpay.checkoutSessions.create(
    {
      merchant_ref: order.number,            // nomor pesanan Anda, 1 sampai 64 karakter
      amount: order.total,                   // rupiah bulat, termasuk ongkos kirim
      shipping_fee: order.shippingFee,
      items: buildCheckoutItems(order.lines, order.total, order.shippingFee, `Pesanan #${order.number}`),
      customer: { name: order.customerName, email: order.customerEmail },
    },
    { idempotencyKey: `order-${order.number}-${order.total}` },
  );

  await saveSessionId(order, session.id);    // simpan untuk cek status nanti
  res.json({ token: session.token });        // hanya token yang dikirim ke browser
});
```

### 2. Browser membuka popup

```html
<script src="https://coolpay.id/v1/coolpay.js"></script>
<button id="bayar">Bayar</button>
<script>
  document.getElementById('bayar').addEventListener('click', async () => {
    const res = await fetch('/api/orders/123/checkout', { method: 'POST' });
    const { token } = await res.json();
    CoolPay.pay(token, {
      onSuccess: () => cekStatusKeServer(), // bukan bukti bayar: tanyakan ke server Anda
      onError: (e) => console.log(e.code),
      onClose: () => cekStatusKeServer(),
    });
  });
</script>
```

`onSuccess` di browser bukan bukti pembayaran. Tandai pesanan lunas hanya dari callback yang signature-nya valid,
atau dari `checkoutSessions.retrieve` di server.

### 3. Server menerima callback

Lihat bagian [Callback](#callback) di bawah.

## Callback

CoolPay mengirim `POST` JSON ke URL callback akun Anda dengan header
`X-CoolPay-Signature: sha256=<hex HMAC-SHA256 body mentah dengan rahasia callback>`.

**Verifikasi selalu dari body mentah (raw body)**, persis byte yang dikirim CoolPay. Body yang sudah di-parse lalu
diubah lagi menjadi JSON bisa berbeda satu byte saja dan signature-nya tidak cocok.

### Express

Pakai `express.raw()` khusus di route callback, bukan `express.json()`:

```ts
import express from 'express';
import { CoolPay, CoolPaySignatureError } from '@coolpay-id/node';

app.post('/coolpay/callback', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = CoolPay.webhooks.constructEvent(
      req.body,                              // Buffer dari express.raw
      req.get('X-CoolPay-Signature'),
      process.env.COOLPAY_CALLBACK_SECRET!,
    );
  } catch (err) {
    if (err instanceof CoolPaySignatureError) return res.status(401).json({ error: 'invalid_signature' });
    throw err;
  }

  switch (event.event) {
    case 'payment.succeeded':
      await markOrderPaid(event.merchant_ref, event.reference, event.paid_at);
      break;
    case 'payment.failed':
    case 'payment.expired':
      await noteUnpaid(event.merchant_ref, event.reference); // pesanan tetap belum dibayar
      break;
  }
  res.status(200).json({ received: true });
});
```

Daftarkan route callback sebelum `app.use(express.json())`, atau pastikan `express.json()` tidak berlaku untuk path
callback.

### Next.js (App Router)

```ts
// app/api/coolpay/callback/route.ts
import { CoolPay, CoolPaySignatureError } from '@coolpay-id/node';

export async function POST(req: Request) {
  const rawBody = await req.text(); // body mentah, sebelum JSON.parse
  try {
    const event = CoolPay.webhooks.constructEvent(
      rawBody,
      req.headers.get('x-coolpay-signature'),
      process.env.COOLPAY_CALLBACK_SECRET!,
    );
    if (event.event === 'payment.succeeded') await markOrderPaid(event);
    return Response.json({ received: true });
  } catch (err) {
    if (err instanceof CoolPaySignatureError) return Response.json({ error: 'invalid_signature' }, { status: 401 });
    throw err;
  }
}
```

Hanya perlu jawaban `true` atau `false`? Pakai `CoolPay.webhooks.verifySignature(rawBody, header, secret)`.

### Isi callback

```json
{
  "event": "payment.succeeded",
  "reference": "TEST-0007",
  "merchant_code": "MRC-7606899",
  "merchant_ref": "WC-123",
  "amount": 50000,
  "fee": 4000,
  "total_paid": 50000,
  "method": "VA_BCA",
  "status": "PAID",
  "paid_at": "2026-12-16T01:02:03.000Z",
  "sandbox": true
}
```

`event` bernilai `payment.succeeded` (`PAID`), `payment.failed` (`FAILED`), atau `payment.expired` (`EXPIRED`). Tipe
`CoolPayEvent` menyempit sesuai `event`. Pembayaran dari link pembayaran menambahkan `payment_link_id` dan
`payment_link_code`; pembayaran ke kode pembayaran terbuka menambahkan `payment_type: "open"` dan `parent_reference`.

### Aturan memproses callback

- Signature tidak valid: jawab `401` dan jangan ubah apa pun.
- Cocokkan `merchant_ref` dan `amount` dengan pesanan Anda sebelum menandai lunas.
- Proses sekali per pasangan (`reference`, `status`). Callback yang sama bisa datang lebih dari sekali.
- Setelah `payment.succeeded` untuk satu pesanan, abaikan `payment.failed` atau `payment.expired` yang datang
  kemudian. Pembayaran yang terlambat tetap menang, dan callback lama bisa tiba setelah yang baru.
- Satu sesi checkout bisa punya beberapa tagihan (pelanggan ganti metode), masing-masing dengan `reference` sendiri.
  `PAID` kedua untuk pesanan yang sudah lunas adalah pembayaran ganda: tandai untuk dikembalikan secara manual.
- `merchant_ref` yang tidak dikenal: catat, lalu jawab `200`.
- Jawab `2xx` secepatnya. Callback satu merchant dikirim berurutan, jadi endpoint yang lambat atau gagal menahan
  callback Anda yang lain sampai sekitar satu jam.

## Cek status (cadangan saat callback terlambat)

```ts
const session = await coolpay.checkoutSessions.retrieve(sessionId);
if (session.status === 'completed' && session.payment?.status === 'PAID') {
  await markOrderPaid(session.merchant_ref, session.payment.reference, session.payment.paid_at);
}
```

`status` sesi: `open` (belum dibayar), `completed` (ada tagihan lunas), `expired` (waktu habis, belum final:
pembayaran terlambat tetap tercatat dan sesi menjadi `completed`). Jangan cek lebih sering dari sekali per 10 detik
per sesi.

## Idempotensi dan retry

Setiap `POST` mengirim header `Idempotency-Key`. Kirim key yang **tetap untuk satu pesanan dan satu nominal**,
misalnya `order-123-50000`:

```ts
await coolpay.checkoutSessions.create(params, { idempotencyKey: `order-${order.number}-${order.total}` });
```

Dengan begitu klik ganda, tab ganda, atau retry menghasilkan sesi dan `token` yang sama selama 24 jam. Jika Anda tidak
mengirim key, SDK membuat UUID acak. UUID itu hanya melindungi retry otomatis SDK untuk satu panggilan tersebut,
bukan klik ganda pelanggan. Key yang sama dengan body berbeda ditolak `422 validation`, jadi masukkan nominal ke dalam
key bila nominal pesanan bisa berubah.

Retry otomatis (bawaan 2 kali, atur dengan `maxRetries`) hanya terjadi untuk:

- error jaringan dan timeout,
- `429` (menunggu sesuai `Retry-After`, paling lama 60 detik; lebih dari itu error langsung dilempar),
- `5xx`,

dan hanya untuk `GET` atau `POST` yang membawa `Idempotency-Key`. Selain itu tidak pernah di-retry. Jika Anda
menerima `CoolPayConflictError` (`409`) karena key yang sama masih diproses, ulangi panggilan yang sama dengan key yang
sama setelah `retryAfter` detik.

## Error

Semua error dari panggilan API adalah turunan `CoolPayError`.

| Kelas | Kapan |
|---|---|
| `CoolPayApiError` | API menjawab selain `2xx`. Punya `status`, `code` (`errorCode` dari API), `details`, `requestId` |
| `CoolPayAuthenticationError` | `401`: kunci salah, sudah dirotasi, atau bukan kunci rahasia |
| `CoolPayPermissionError` | `403`: misalnya `live_mode_unavailable` atau IP di luar allowlist |
| `CoolPayNotFoundError` | `404` |
| `CoolPayConflictError` | `409`, dengan `retryAfter` bila ada |
| `CoolPayGoneError` | `410`, misalnya `checkout_session_closed` |
| `CoolPayValidationError` | `422`: `validation`, `amount_mismatch`, `payment_method_unavailable`, dan sejenisnya |
| `CoolPayRateLimitError` | `429`, dengan `retryAfter` (detik) |
| `CoolPayServerError` | `5xx` |
| `CoolPayConnectionError` | Tidak ada jawaban HTTP (DNS, koneksi putus) |
| `CoolPayTimeoutError` | Turunan `CoolPayConnectionError`: tidak ada jawaban dalam `timeoutMs` |
| `CoolPayAbortError` | Panggilan dibatalkan lewat `signal` Anda |
| `CoolPaySignatureError` | Signature callback hilang, salah format, atau tidak cocok (`reason`) |

```ts
import { CoolPayApiError, CoolPayValidationError } from '@coolpay-id/node';

try {
  await coolpay.checkoutSessions.create(params, { idempotencyKey });
} catch (err) {
  if (err instanceof CoolPayValidationError && err.code === 'amount_mismatch') {
    console.error(err.details); // { amount, items_total, shipping_fee }
  } else if (err instanceof CoolPayApiError) {
    console.error(err.status, err.code, err.requestId); // sebutkan requestId saat menghubungi CoolPay
  }
  throw err;
}
```

Bercabanglah berdasarkan `code`, bukan `message`. Kunci rahasia tidak pernah muncul di pesan error, `toString`,
`JSON.stringify`, maupun `util.inspect`.

## Aturan item pesanan

CoolPay mewajibkan jumlah `qty x price` semua item ditambah `shipping_fee` sama dengan `amount`, dan tidak punya baris
diskon, pajak, atau biaya. `buildCheckoutItems(lines, amount, shippingFee, fallbackName)` menerapkan aturan ini:

- Jika baris pesanan valid dan jumlahnya cocok, baris dikirim apa adanya (nama dirapikan dan dipotong sampai 120
  karakter, `image_url` hanya jika HTTPS).
- Jika tidak cocok (ada kupon, pajak, biaya tambahan, harga pecahan, atau lebih dari 100 baris), dikirim **satu baris**
  `{ name: fallbackName, qty: 1, price: amount - shippingFee }`.

```ts
buildCheckoutItems(
  [{ name: 'Kopi Gayo 250 g', qty: 2, price: 50000 }],
  90000,           // total setelah kupon Rp 10.000
  0,
  'Pesanan #123',
);
// [{ name: 'Pesanan #123', qty: 1, price: 90000 }]
```

## Resource lain

```ts
// Tagihan langsung (halaman bayar Anda sendiri menampilkan instructions)
const trx = await coolpay.transactions.create(
  { method: 'va_bca', merchant_ref: 'INV-1', amount: 50000 },
  { idempotencyKey: 'INV-1-50000' },
);
trx.instructions?.pay_code; // nomor virtual account

const page = await coolpay.transactions.list({ status: 'PAID', limit: 50 });
if (page.has_more) await coolpay.transactions.list({ status: 'PAID', cursor: page.next_cursor! });
await coolpay.transactions.retrieve('TEST-0001');
await coolpay.transactions.close('TEST-0002'); // menutup kode pembayaran terbuka

// Link pembayaran
const link = await coolpay.paymentLinks.create({ title: 'Donasi', amount: 25000 });
await coolpay.paymentLinks.retrieve(link.id);

// Metode pembayaran dan biaya
await coolpay.paymentMethods.list({ include_unavailable: true });
await coolpay.paymentMethods.fees({ amount: 50000 });
```

Semua nominal dalam rupiah bulat, nama field memakai snake_case seperti di API, dan waktu berupa string ISO 8601 UTC.

## Opsi

```ts
const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!, {
  baseUrl: 'https://api.coolpay.id', // bawaan; ganti untuk server uji Anda
  timeoutMs: 30_000,                  // per percobaan, bawaan 30 detik
  maxRetries: 2,                      // bawaan 2
  appInfo: { name: 'toko-saya', version: '1.4.0', url: 'https://toko-saya.example' }, // masuk ke User-Agent
  fetch: customFetch,                 // opsional, misalnya fetch dengan proxy
});

coolpay.mode; // 'sandbox' untuk cp_test_sk_, 'live' untuk cp_live_sk_
```

Setiap panggilan juga menerima `{ signal, timeoutMs, maxRetries }`, dan `POST` menerima `idempotencyKey`:

```ts
await coolpay.checkoutSessions.retrieve(id, { signal: AbortSignal.timeout(5_000), maxRetries: 0 });
```

Konstruktor menolak kunci yang bukan `cp_test_sk_` atau `cp_live_sk_`, termasuk rahasia callback yang tertukar.

## Pengujian di sandbox

- Pakai kunci sandbox `cp_test_sk_...`. Sandbox dan live memakai base URL yang sama; mode ditentukan oleh kunci.
- Tagihan uji tidak bisa dibayar dari aplikasi bank. Bayar lewat Dashboard > Integrasi > Sandbox >
  **Simulator pembayaran**: masukkan nomor VA (atau isi QR), tekan Cari, lalu Bayar. Callback dikirim ke server Anda
  seperti pembayaran sungguhan.
- Untuk tes otomatis tanpa jaringan, arahkan `baseUrl` ke server uji Anda atau berikan `fetch` tiruan. Untuk menguji
  handler callback Anda sendiri, buat header yang sah dengan
  `generateTestHeader(rawBody, secret)` dari paket ini.
- Kunci live (`cp_live_sk_`) saat ini dijawab `403 live_mode_unavailable`. SDK sudah mendukungnya, jadi Anda tidak
  perlu mengubah kode saat mode live dibuka.

### Contoh toko dan uji end-to-end

`examples/express-demo` adalah toko satu halaman "Toko Uji Node" (satu produk Rp 50.000) yang memakai SDK ini dari
awal sampai akhir: tombol Bayar, popup, callback dengan verifikasi raw body, dan status pesanan yang hanya berubah
menjadi Lunas dari server. Uji Playwright di folder yang sama membayar pesanan itu lewat popup dan Simulator
pembayaran di dashboard.

```bash
npm run build                      # di root repo, karena contoh memakai paket ini dari folder lokal
cd examples/express-demo
npm install
COOLPAY_ENV_FILE=/path/ke/merchant.env npm start         # http://localhost:8085
COOLPAY_ENV_FILE=/path/ke/merchant.env npm run test:e2e  # Playwright, Chromium headless
```

`COOLPAY_ENV_FILE` berisi baris `KEY=VALUE`: `COOLPAY_SECRET_KEY`, `COOLPAY_CALLBACK_SECRET`, `COOLPAY_API_BASE`
(opsional), `COOLPAY_JS_BASE`, serta untuk uji end-to-end `COOLPAY_DEV_API`, `COOLPAY_DEV_ORIGIN`,
`COOLPAY_DASHBOARD_EMAIL`, dan `COOLPAY_DASHBOARD_PASSWORD`. URL callback akun harus
`http://localhost:8085/coolpay/callback`.

## Pengembangan

```bash
npm install
npm run check          # typecheck, unit test, build, uji tipe, smoke test ESM dan CJS
COOLPAY_ENV_FILE=/path/ke/merchant.env npm run test:live   # uji terhadap API sandbox atau dev sungguhan
npm run openapi:check -- --file ../coolpay-be/docs/api/merchant-api.json   # atau --url <base>/v1/openapi.json
```

Tipe di `src/types.ts` diuji terhadap tipe yang dibuat dari kontrak OpenAPI (`openapi/merchant-api.json`,
`npm run openapi:generate`). Uji gagal bila kontrak berubah dan SDK belum menyesuaikan.

## Lisensi

MIT, hak cipta PT Hobicode Teknologi Indonesia. Lihat [LICENSE](LICENSE).
