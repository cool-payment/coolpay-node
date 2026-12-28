# @cool-payment/node

SDK resmi CoolPay untuk Node.js dan TypeScript. Dengan SDK ini server Anda bisa:

- membuat sesi checkout untuk popup pembayaran,
- membaca status pembayaran,
- membuat tagihan dan link pembayaran,
- melihat daftar metode pembayaran beserta biayanya,
- memeriksa keaslian callback dari CoolPay.

Fitur SDK:

- Tanpa dependensi runtime. Memakai `fetch` bawaan runtime.
- Jalan di Node.js 18 atau lebih baru, Bun, Deno, dan edge runtime yang punya `fetch`.
- Tersedia sebagai paket ESM dan CommonJS, lengkap dengan tipe TypeScript untuk setiap request dan response.
- Retry otomatis yang aman (selalu dengan `Idempotency-Key`), timeout, dan `AbortSignal` per panggilan.
- Satu sesi checkout per pesanan, dipakai lagi selama masih bisa dibayar (`checkoutSessions.forOrder`).
- Pemeriksaan tanda tangan callback untuk sandbox dan live sekaligus, dengan perbandingan waktu konstan.

> Kunci rahasia (`cp_test_sk_...` atau `cp_live_sk_...`) hanya boleh ada di server. Jangan pernah mengirimnya ke browser atau aplikasi seluler. Browser hanya menerima `token` sesi checkout.

## Instalasi

```bash
npm install @cool-payment/node
```

Simpan kunci di variabel lingkungan server, misalnya:

```bash
COOLPAY_SECRET_KEY=cp_test_sk_...                    # Dashboard > Integrasi > Sandbox
COOLPAY_CALLBACK_SECRET=cp_test_whsec_...             # callback secret untuk mode kunci di atas
COOLPAY_CALLBACK_SECRET_OTHER_MODE=cp_live_whsec_...  # opsional: callback secret mode yang lain
```

Isi `COOLPAY_CALLBACK_SECRET_OTHER_MODE` jika Anda punya callback secret untuk mode yang lain (live jika memakai kunci sandbox, sandbox jika memakai kunci live). Alasannya ada di bagian [Callback](#callback).

## Mulai cepat

Alurnya tiga langkah:

1. Server Anda membuat sesi checkout.
2. Browser membuka popup CoolPay dengan `token` sesi itu.
3. Saat tagihan lunas, CoolPay mengirim callback yang bertanda tangan ke server Anda.

### 1. Server membuat sesi checkout

```ts
import express from 'express';
import { CoolPay, buildCheckoutItems } from '@cool-payment/node';

const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!);
const app = express();

app.post('/api/orders/:id/checkout', express.json(), async (req, res) => {
  const order = await findOrder(req.params.id); // pesanan dari database Anda

  // Pakai lagi sesi yang tersimpan di pesanan jika nominal dan modenya sama dan sisa waktunya minimal 20 menit.
  // Jika tidak, buat sesi baru dengan kunci order-<nomor pesanan>-<nominal>-<percobaan berikutnya>.
  const session = await coolpay.checkoutSessions.forOrder(
    order.number,
    {
      merchant_ref: order.number,            // nomor pesanan Anda, 1 sampai 64 karakter
      amount: order.total,                   // rupiah bulat, termasuk ongkos kirim
      shipping_fee: order.shippingFee,
      items: buildCheckoutItems(order.lines, order.total, order.shippingFee, `Pesanan #${order.number}`),
      customer: { name: order.customerName, email: order.customerEmail },
      expires_in: 3600,
    },
    order.coolpaySession,                    // hasil forOrder sebelumnya untuk pesanan ini, atau null
  );                                         // panggilan HTTP ke CoolPay dilakukan di luar kunci dan transaksi

  // Simpan sambil mengunci pesanan: baca ulang pesanan, gabungkan daftar sesinya, simpan,
  // lalu cek apakah pesanan masih menunggu pembayaran. Permintaan lain mungkin menyimpan sesi lain sementara itu.
  const stillPending = await db.transaction(async (tx) => {
    const fresh = await tx.findOrderForUpdate(order.id); // misalnya SELECT ... FOR UPDATE
    const known = new Map([...(fresh.coolpaySession?.sessions ?? []), ...session.sessions].map((s) => [s.id, s]));
    await tx.saveCoolpaySession(fresh.id, { ...session, sessions: [...known.values()].slice(-20) }); // sebagai JSON
    return fresh.status === 'pending';
  });
  // Jika pesanan sudah dibayar atau dibatalkan sementara itu, sesi tetap tercatat, tetapi jangan berikan token.
  if (!stillPending) return res.status(409).json({ error: 'order_not_pending' });
  res.json({ token: session.token });        // hanya token yang dikirim ke browser
});
```

`expires_in` minimal 600 detik. Namun saat pelanggan memilih metode, sisa waktu sesi harus minimal 10 menit untuk virtual account dan 15 menit untuk QRIS. Jadi pakai nilai yang longgar, misalnya 3600. Penjelasan `forOrder` ada di bagian [Idempotensi dan percobaan ulang](#idempotensi-dan-percobaan-ulang).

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

`onSuccess` di browser **bukan** bukti pembayaran. Tandai pesanan lunas hanya dari callback yang tanda tangannya valid, atau dari `checkoutSessions.retrieve` di server.

### 3. Server menerima callback

Lihat bagian [Callback](#callback) di bawah.

## Callback

CoolPay mengirim `POST` berisi JSON ke URL callback akun Anda, dengan dua header:

- `X-CoolPay-Signature: sha256=<hex>`: HMAC-SHA256 dari body mentah, dibuat dengan callback secret (`cp_test_whsec_...` atau `cp_live_whsec_...`).
- `X-CoolPay-Event`: jenis event.

Sebelum menulis kode, pahami tiga hal ini:

- Periksa tanda tangan dari **body mentah** (raw body), persis byte yang dikirim CoolPay. Body yang di-parse lalu diubah lagi menjadi JSON bisa berbeda satu byte saja, dan tanda tangannya jadi tidak cocok.
- Sandbox dan live memakai **satu** URL callback dan **satu** antrean berurutan per merchant. Callback yang Anda tolak dikirim ulang sampai sekitar satu jam dan menahan semua callback sesudahnya, termasuk callback live. Karena itu, periksa tanda tangan dengan callback secret kedua mode, lalu abaikan (balas `200`) callback dari mode yang sedang tidak Anda pakai.
- Satu URL callback menerima **semua** pembayaran di akun Anda. Selain dari sesi checkout, ada juga pembayaran dari:
  - link pembayaran (ada `payment_link_id` dan `payment_link_code`),
  - kode bayar terbuka (`payment_type` bernilai `open`, ada `parent_reference`),
  - transaksi langsung lewat API.

  Jika aplikasi Anda hanya membuat sesi checkout, dua jenis pertama dicatat dan dibalas `200`, tetapi tidak diproses. Cocokkan pembayaran lainnya dengan `merchant_ref` (harus persis sama, huruf besar dan kecil dibedakan), `amount`, dan sesi yang Anda simpan untuk pesanan itu.

### Express

Di route callback, pakai `express.raw()`, bukan `express.json()`:

```ts
import express from 'express';
import { CoolPay, CoolPaySignatureError } from '@cool-payment/node';

const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!);
// Callback secret kedua mode. Nilai kosong atau undefined dilewati, jadi secret yang belum diisi tidak jadi masalah.
const secrets = [process.env.COOLPAY_CALLBACK_SECRET, process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE];

app.post('/coolpay/callback', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
  const signature = req.get('X-CoolPay-Signature');
  let event;
  try {
    event = CoolPay.webhooks.constructEvent(req.body, signature, secrets); // req.body: Buffer dari express.raw
  } catch (err) {
    if (err instanceof CoolPaySignatureError) return res.status(401).json({ error: 'invalid_signature' });
    throw err; // misalnya TypeError karena callback secret belum diisi: dibalas 500, lalu CoolPay mengirim ulang
  }

  // Mode callback mengikuti secret yang cocok ('sandbox' atau 'live'). Callback dari mode lain, atau yang field
  // sandbox-nya tidak sesuai dengan secret itu, dicatat lalu dibalas 200 tanpa mengubah pesanan.
  const mode = CoolPay.webhooks.verify(req.body, signature, secrets);
  if (mode !== coolpay.mode || CoolPay.webhooks.eventMode(event) !== mode) {
    console.info(`CoolPay: callback ${event.reference} dari mode lain diabaikan.`);
    return res.status(200).json({ received: true, ignored: 'other_mode' });
  }
  // Link pembayaran dan kode bayar terbuka dari akun yang sama: bukan pesanan dari checkout ini.
  if (event.event !== 'withdrawal.completed' && (event.payment_link_id != null || event.payment_type === 'open')) {
    console.info(`CoolPay: callback ${event.reference} dari link pembayaran atau kode bayar terbuka diabaikan.`);
    return res.status(200).json({ received: true, ignored: 'not_checkout' });
  }

  switch (event.event) {
    case 'payment.succeeded': // status PAID
      await markOrderPaid(event.merchant_ref, event.reference, event.amount); // pesanan tidak dikenal: catat saja
      break;
    case 'payment.failed':    // status FAILED
    case 'payment.expired':   // status EXPIRED
      // Berlaku per tagihan, bukan per pesanan: cukup catat. Pesanan tetap bisa dibayar sampai expires_at sesinya.
      await noteEndedBill(event.merchant_ref, event.reference);
      break;
    case 'withdrawal.completed': // penarikan saldo sudah ditransfer (hanya live)
      await noteWithdrawal(event.reference, event.payment_number, event.transfer_amount);
      break;
    default:
      // Event yang belum dikenal versi SDK ini: catat, lalu balas 200 supaya antrean tidak tertahan.
      break;
  }
  res.status(200).json({ received: true });
});
```

Daftarkan route callback sebelum `app.use(express.json())`, atau pastikan `express.json()` tidak berlaku untuk path callback.

### Next.js (App Router)

`req.text()` membaca body sebesar apa pun, jadi batasi ukurannya dulu. Callback CoolPay hanya beberapa ratus byte.

```ts
// app/api/coolpay/callback/route.ts
import { CoolPay, CoolPaySignatureError, type CoolPayEvent } from '@cool-payment/node';

export const runtime = 'nodejs';
const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!);
const secrets = [process.env.COOLPAY_CALLBACK_SECRET, process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE];
const MAX_BODY_BYTES = 64 * 1024;

/** Body mentah, atau null jika lebih dari limit byte. Tidak pernah membaca lebih dari limit ditambah satu chunk. */
async function readBody(req: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > limit) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function POST(req: Request) {
  const rawBody = await readBody(req, MAX_BODY_BYTES);
  if (rawBody === null) return Response.json({ error: 'payload_too_large' }, { status: 413 });

  const signature = req.headers.get('x-coolpay-signature');
  let event: CoolPayEvent;
  try {
    event = CoolPay.webhooks.constructEvent(rawBody, signature, secrets);
  } catch (err) {
    if (err instanceof CoolPaySignatureError) return Response.json({ error: 'invalid_signature' }, { status: 401 });
    throw err;
  }
  const mode = CoolPay.webhooks.verify(rawBody, signature, secrets);
  if (mode !== coolpay.mode || CoolPay.webhooks.eventMode(event) !== mode) {
    return Response.json({ received: true, ignored: 'other_mode' }); // catat, jangan sentuh pesanan
  }
  // Link pembayaran dan kode bayar terbuka dari akun yang sama: bukan pesanan dari checkout ini.
  if (event.event !== 'withdrawal.completed' && (event.payment_link_id != null || event.payment_type === 'open')) {
    return Response.json({ received: true, ignored: 'not_checkout' });
  }
  if (event.event === 'payment.succeeded') await markOrderPaid(event);
  return Response.json({ received: true });
}
```

Contoh lengkap dengan semua event ada di `examples/nextjs-route.ts`.

### Fungsi verifikasi

- `constructEvent(rawBody, header, secrets)` menerima satu secret (string) atau daftar secret.
  - Nilai kosong, `null`, dan `undefined` di daftar dilewati. Jika tidak ada secret yang tersisa, muncul `TypeError`. Ini kesalahan konfigurasi, jadi balas `5xx`, bukan `401`.
  - Tanda tangan yang hilang, salah format, atau tidak cocok dengan secret mana pun menghasilkan `CoolPaySignatureError` (`reason`: `missing_header`, `malformed_header`, `mismatch`).
  - Body yang sah wajib punya `event`, `reference`, dan `status` berupa string.
- `verify(rawBody, header, secrets)` mengembalikan mode secret yang cocok (`'sandbox'` atau `'live'`), atau `null`. Setiap secret harus diawali `cp_test_whsec_` atau `cp_live_whsec_`. Jika tidak, muncul `TypeError`.
- `secretMode(secret)` dan `eventMode(event)` memberi tahu mode sebuah secret dan sebuah callback. `eventMode` membaca field `sandbox`: `true` berarti `'sandbox'`, `false` berarti `'live'`, selain itu `null`.
- Semua fungsi ini mengabaikan spasi dan baris baru di awal atau akhir secret (misalnya terbawa dari file `.env` atau dari `echo ... | vercel env add`), lewat `normalizeSecret(secret)`.
  - Secret yang kosong atau hanya berisi spasi dianggap tidak ada.
  - Jika masih ada spasi, tab, atau baris baru di tengah secret, secret dianggap salah salin: muncul `TypeError` (isi secret tidak ditampilkan), dan `secretMode()` mengembalikan `null`.
  - Ini kesalahan pengaturan, jadi balas `5xx` supaya CoolPay mengirim ulang setelah pengaturannya diperbaiki.
- Semua secret selalu diperiksa, masing-masing dengan perbandingan waktu konstan, juga setelah ada yang cocok.
- Jika Anda hanya perlu `true` atau `false` untuk satu secret, pakai `verifySignature(rawBody, header, secret)`.

Semua fungsi ini juga tersedia sebagai `CoolPay.webhooks.*`. HMAC dihitung dengan `node:crypto` jika runtime menyediakannya secara sinkron (Node.js 20.16+ dan 22.3+, Bun, Deno). Di runtime lain (Node.js 18, edge runtime), HMAC dihitung dengan implementasi JavaScript murni. Hasilnya sama persis dan semua fungsi tetap sinkron.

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

`event` bernilai `payment.succeeded` (`PAID`), `payment.failed` (`FAILED`), `payment.expired` (`EXPIRED`), atau `withdrawal.completed` (`COMPLETED`).

- Pembayaran dari link pembayaran punya tambahan `payment_link_id` dan `payment_link_code`.
- Pembayaran ke kode bayar terbuka punya tambahan `payment_type: "open"` dan `parent_reference`.

`payment.failed` dan `payment.expired` berlaku untuk satu **tagihan** (`reference`), bukan untuk seluruh pesanan.

- Dalam satu sesi checkout, pelanggan bisa memilih metode lain setelah tagihan pertama gagal atau kedaluwarsa (misalnya QRIS yang habis waktunya sebelum sesinya).
- Pembayaran berikutnya datang sebagai `payment.succeeded` dengan `reference` lain dan `merchant_ref` yang sama.
- Jadi cukup catat event itu. Pesanan tetap bisa dibayar sampai `expires_at` sesinya.
- Jangan batalkan pesanan atau kembalikan stok karena satu tagihan gagal atau kedaluwarsa.
- Batalkan pesanan hanya jika `checkoutSessions.allEnded()` bernilai `true` dan tidak ada sesi yang diketahui sudah dibayar (lihat [Idempotensi dan percobaan ulang](#idempotensi-dan-percobaan-ulang)).

`withdrawal.completed` dikirim saat penarikan saldo Anda sudah ditransfer ke rekening:

```json
{
  "event": "withdrawal.completed",
  "reference": "WD-20261121-AB12CD",
  "merchant_code": "MRC-1041277",
  "amount": 363144,
  "fee": 2000,
  "fee_bearer": "merchant",
  "transfer_amount": 361144,
  "bank_code": "BCA",
  "account_last4": "4821",
  "status": "COMPLETED",
  "transfer_date": "2026-11-21",
  "paid_at": "2026-11-21T08:12:00.000Z",
  "payment_number": 1,
  "sandbox": false
}
```

- Penarikan hanya ada untuk uang sungguhan. Karena itu callback ini selalu ditandatangani dengan callback secret **live** (`sandbox` selalu `false`) dan dikirim ke URL callback yang sama.
- Isinya tidak punya `merchant_ref`, `method`, dan `total_paid`.
- Proses sekali per pasangan (`reference`, `payment_number`). `payment_number` naik satu jika penarikan yang sama dibayar lagi setelah koreksi.

Tipe `CoolPayEvent` menyempit sesuai `event`: `PaymentEvent` untuk tiga event pembayaran dan `WithdrawalCompletedEvent` untuk penarikan. Beri `switch` Anda cabang `default` yang membalas `200`, karena CoolPay bisa menambah event baru.

### Aturan memproses callback

- Jika tidak ada callback secret yang cocok, balas `401` dan jangan ubah apa pun. Pasang callback secret kedua mode supaya callback sandbox tidak ditolak `401` saat toko sudah live (dan sebaliknya).
- Callback yang sah tetapi tidak bisa diproses: catat, lalu balas `200`. Ini termasuk:
  - callback dari mode lain,
  - callback yang field `sandbox`-nya tidak sesuai dengan secret yang cocok,
  - `merchant_ref` yang tidak dikenal,
  - pesanan yang tidak sedang menunggu pembayaran,
  - event yang belum dikenal.
- Balas `5xx` hanya untuk gangguan sementara di server Anda yang memang perlu dikirim ulang CoolPay.
- Jangan abaikan callback hanya karena `merchant_code`. Tanda tangan yang cocok sudah membuktikan callback itu milik akun Anda.
  - Jika `merchant_code` berbeda dari kode yang Anda simpan, itu kesalahan pengaturan (misalnya salah ketik). Catat sebagai peringatan, lalu tetap proses event-nya.
  - Jika callback seperti itu diabaikan, pembayarannya bisa hilang tanpa ada yang tahu.
  - Jika Anda perlu menyimpan kode merchant, ambil dari callback yang sudah terverifikasi, jangan minta diketik.
- Sebelum menandai lunas, cocokkan:
  - `merchant_ref` persis (huruf besar dan kecil dibedakan; di MySQL pakai `BINARY`),
  - `amount` (bukan `total_paid`),
  - sesi yang Anda simpan untuk pesanan itu.

  `PAID` yang tidak bisa Anda proses (nominal berbeda, pesanan tanpa sesi) dicatat untuk staf. Pesanan itu tidak dibatalkan otomatis.
- Proses sekali per pasangan (`reference`, `status`). Callback yang sama bisa datang lebih dari sekali.
- Setelah `payment.succeeded` untuk satu pesanan, abaikan `payment.failed` atau `payment.expired` yang datang sesudahnya. Pesanan yang sudah lunas tetap lunas, dan callback lama bisa tiba setelah yang baru.
- Satu sesi checkout bisa punya beberapa tagihan (pelanggan ganti metode), masing-masing dengan `reference` sendiri. `PAID` kedua untuk pesanan yang sudah lunas adalah pembayaran ganda: tandai untuk dikembalikan secara manual.
- Balas `2xx` secepatnya. Callback satu merchant dikirim berurutan, jadi endpoint yang lambat atau gagal menahan callback Anda yang lain sampai sekitar satu jam.

## Cek status (cadangan saat callback terlambat)

```ts
// Setiap sesi pesanan yang belum lewat expires_at-nya: tagihan sesi yang sudah diganti tetap bisa dibayar.
for (const known of order.coolpaySession.sessions) {
  if (Date.parse(known.expires_at) <= Date.now()) continue;
  // Di dalam permintaan pelanggan: tanpa retry dan dengan timeout pendek.
  const session = await coolpay.checkoutSessions.retrieve(known.id, { maxRetries: 0, timeoutMs: 5000 });
  if (session.status === 'completed' && session.payment?.status === 'PAID') {
    await markOrderPaid(session.merchant_ref, session.payment.reference, session.payment.amount);
    break;
  }
}
```

`status` sesi bisa:

- `open`: belum dibayar.
- `completed`: ada tagihan yang lunas.
- `expired`: waktu habis, tetapi belum final. Pembayaran terlambat tetap dicatat dan sesinya menjadi `completed`.

Jangan cek lebih sering dari sekali per 10 detik untuk satu sesi.

## Idempotensi dan percobaan ulang

Setiap `POST` mengirim header `Idempotency-Key`. CoolPay menyimpan hasil setiap kunci selama **24 jam**, dan permintaan berikutnya dengan kunci yang sama menerima hasil yang sama. Karena itu:

- Simpan `id`, `token`, `amount`, `mode`, `expires_at`, dan nomor percobaan sesi di pesanan. Pakai lagi sesi itu selama nominal dan mode sama dan sisa waktunya minimal 20 menit (QRIS butuh 15 menit).
- Jika sesi tidak bisa dipakai lagi, buat sesi baru dengan kunci baru yang memuat nomor percobaan: `<awalan>-<ID pesanan>-<nominal>-<percobaan>`, misalnya `order-123-254500-2`. Simpan nomor percobaannya.
- Jangan membuat kunci hanya dari pesanan dan nominal (`order-123-254500`). Setelah sesi pertama kedaluwarsa, kunci itu tetap mengembalikan sesi lama yang sudah kedaluwarsa sampai 24 jam.

`checkoutSessions.forOrder(orderId, params, stored, options)` menjalankan aturan ini untuk Anda:

```ts
const session = await coolpay.checkoutSessions.forOrder(order.number, params, order.coolpaySession, {
  keyPrefix: 'toko-saya', // bawaan 'order'
});
// { id, token, amount, mode, expires_at, attempt, reused, sessions }
order.coolpaySession = session; // simpan seluruh objek sebagai JSON, lalu berikan lagi sebagai stored pada panggilan berikutnya
```

- `stored` adalah hasil `forOrder` sebelumnya untuk pesanan itu, atau `null`.
  - `amount` dan `attempt` boleh berupa teks angka (misalnya dari tabel key-value, hash Redis, atau kolom BIGINT).
  - Data yang tidak lengkap atau salah bentuk dianggap tidak ada sesi.
  - Meski begitu, nomor percobaan yang tersimpan tetap dipakai jika berupa bilangan bulat positif. Jika mulai lagi dari 1, sesi pertama yang mungkin sudah kedaluwarsa akan dikembalikan lagi.
- Sesi dipakai lagi (`reused: true`, tanpa memanggil CoolPay) jika nominal dan mode sama dan sisa waktunya minimal `CheckoutSessions.MIN_REMAINING_SECONDS` (1200 detik). Jika tidak, dibuat sesi baru dengan kunci `<keyPrefix>-<orderId>-<amount>-<attempt>`. `attempt` satu lebih tinggi dari yang tersimpan.
- `orderId` dan `keyPrefix` berupa ASCII yang bisa dicetak tanpa spasi (masing-masing 1 sampai 120 dan 1 sampai 60 karakter). `params.amount` harus bilangan bulat positif. Jika tidak, muncul `TypeError` sebelum ada permintaan.
- `forOrder` juga menaikkan nomor percobaan sendiri, paling banyak lima kunci per panggilan (`CheckoutSessions.MAX_TRIES`), jika:
  - CoolPay menolak kunci karena sudah dipakai dengan isi lain (`isIdempotencyKeyReused()`, misalnya sesi sebelumnya dibuat tetapi tidak sempat disimpan, lalu isi pesanan berubah dengan nominal sama). Setelah lima penolakan, error itu dilempar.
  - CoolPay mengembalikan sesi lama yang sudah kedaluwarsa. Setelah lima kali, sesi itu dikembalikan apa adanya.
- Error lain, termasuk `422` lain, langsung dilempar tanpa mencoba kunci berikutnya.
- Sesi yang diganti masih berlaku: tagihannya tetap bisa dibayar sampai `expires_at` sesi itu, dan sesinya masih bisa menjadi `completed` jika ada pembayaran terlambat. Karena itu `sessions` menyimpan semua sesi pesanan:
  - isinya `id`, `mode`, dan `expires_at`,
  - paling banyak 20 yang terbaru (`CheckoutSessions.MAX_SESSIONS`), yang terbaru di akhir,
  - ikut tersimpan jika Anda menyimpan seluruh objek hasil `forOrder`, dan dibawa ke hasil berikutnya.
- Data lama tanpa `sessions` tetap diterima: sesi yang tersimpan dianggap satu-satunya sesi.
- `payment.succeeded` untuk sesi mana pun dari pesanan itu tetap harus diproses (callback membawa `merchant_ref` dan `amount`, bukan id sesi).
- `checkoutSessions.allEnded(stored, now?)` bernilai `true` hanya jika semua sesi yang tercatat sudah melewati `expires_at`-nya. `now` boleh `Date` atau milidetik (bawaannya saat ini). Jika belum ada sesi tercatat atau ada tanggal yang tidak bisa dibaca, hasilnya `false`.
- Simpan hasil `forOrder` di dalam transaksi database atau kunci yang sama dengan tempat Anda memeriksa ulang bahwa pesanan masih menunggu pembayaran, seperti contoh di [Mulai cepat](#1-server-membuat-sesi-checkout).
  - Jangan panggil CoolPay di dalam kunci itu.
  - Gabungkan daftar `sessions` yang tersimpan dengan yang baru, karena permintaan lain bisa menyimpan sesi lain sementara itu.
  - Jika pesanan sudah tidak menunggu pembayaran, sesi tetap disimpan tetapi token jangan diberikan.
- Batalkan pesanan hanya jika `allEnded()` bernilai `true` **dan** tidak ada sesinya yang diketahui sudah dibayar. Contohnya `retrieve()` mengembalikan status `completed`, atau ada `payment.succeeded` yang sudah diterima tetapi belum diproses (nominal berbeda, pesanan terkunci).
  - Tandai sebuah sesi sebagai selesai hanya setelah pembayarannya tercatat.
  - Sebelum membatalkan, baca setiap sesi dengan `retrieve()` dari tugas terjadwal, bukan dari callback.
  - Tetap proses `payment.succeeded` yang datang terlambat.
- Pesanan live tidak pernah dibatalkan hanya berdasarkan tebakan. Kunci sandbox tidak bisa membaca sesi live, jadi:
  - selama aplikasi Anda memakai kunci sandbox, pesanan yang punya sesi live tidak dianggap berakhir (`allEnded()` bernilai `false`) dan tidak dibatalkan,
  - pesanan itu diselesaikan setelah aplikasi kembali memakai kunci live dan sesinya bisa dibaca,
  - sesi sandbox saat aplikasi memakai kunci live tetap berakhir menurut waktunya.
- Sesi yang terbaca `expired` lewat `retrieve()` baru boleh ditindaklanjuti setelah `expires_at` sesi itu ditambah sekitar dua menit. Alasannya, CoolPay mengubah sesi yang kedaluwarsa menjadi `completed` jika ada pembayaran terlambat. Sebelum itu, anggap hasilnya belum pasti dan periksa lagi nanti.
- `checkoutSessions.reusable(stored, amount)` menjawab pertanyaan yang sama (apakah sesi bisa dipakai lagi) tanpa membuat permintaan.

Untuk `POST` lain, pakai pola yang sama: kunci berisi nomor percobaan yang Anda naikkan untuk tagihan baru.

- Tanpa kunci, SDK membuat UUID acak. UUID itu hanya melindungi retry otomatis SDK untuk satu panggilan itu, bukan klik ganda pelanggan.
- Kunci sama dan body sama: hasil pertama dikembalikan lagi (sesi dan token yang sama) selama 24 jam, walaupun sesinya sudah kedaluwarsa.
- Kunci sama tetapi body berbeda: ditolak `422 validation` tanpa daftar field, dan `err.isIdempotencyKeyReused()` bernilai `true`.
  - Kunci itu tidak akan berhasil lagi selama 24 jam. Kirim ulang dengan kunci baru, misalnya nomor percobaan berikutnya (`forOrder` melakukannya sendiri).
  - Jika nominal pesanan berubah, pakai kunci baru (`forOrder` memasukkan nominal ke kunci).
- Jika Anda menerima `CoolPayConflictError` (`409`) karena kunci yang sama masih diproses, ulangi panggilan yang sama dengan kunci yang **sama** setelah `retryAfter` detik. Anda akan menerima hasil permintaan pertama, bukan sesi kedua.
- Panjang kunci 1 sampai 255 karakter ASCII yang bisa dicetak, tanpa spasi di awal atau akhir.

Retry otomatis (bawaan 2 kali, atur dengan `maxRetries`) hanya terjadi untuk:

- error jaringan dan timeout,
- `429` dan `5xx`. SDK menunggu sesuai `Retry-After` jika paling lama 10 detik (`MAX_RETRY_AFTER_SECONDS`). Jika lebih lama, SDK tidak menunggu dan error langsung dilempar dengan `retryAfter`.

Retry hanya dilakukan untuk `GET` atau `POST` yang membawa `Idempotency-Key`. Permintaan lain tidak pernah diulang.

## Menangani error

Semua error dari panggilan API adalah turunan `CoolPayError`.

| Kelas | Kapan |
|---|---|
| `CoolPayApiError` | API membalas selain `2xx`. Punya `status`, `code` (`errorCode` dari API), `details`, `requestId` |
| `CoolPayAuthenticationError` | `401`: kunci salah, sudah diganti, atau bukan kunci rahasia |
| `CoolPayPermissionError` | `403`: misalnya `live_mode_unavailable` atau IP di luar allowlist |
| `CoolPayNotFoundError` | `404` |
| `CoolPayConflictError` | `409`, dengan `retryAfter` jika ada |
| `CoolPayGoneError` | `410`, misalnya `checkout_session_closed` |
| `CoolPayValidationError` | `422`: `validation`, `amount_mismatch`, `payment_method_unavailable`, dan sejenisnya. `isIdempotencyKeyReused()` bernilai `true` jika kunci sudah dipakai dengan body lain |
| `CoolPayRateLimitError` | `429`, dengan `retryAfter` (detik) |
| `CoolPayServerError` | `5xx`, dengan `retryAfter` jika ada |
| `CoolPayConnectionError` | Tidak ada balasan HTTP (DNS, koneksi putus) |
| `CoolPayTimeoutError` | Turunan `CoolPayConnectionError`: tidak ada balasan dalam `timeoutMs` |
| `CoolPayAbortError` | Panggilan dibatalkan lewat `signal` Anda |
| `CoolPaySignatureError` | Tanda tangan callback hilang, salah format, atau tidak cocok (`reason`) |

```ts
import { CoolPayApiError, CoolPayValidationError } from '@cool-payment/node';

try {
  await coolpay.checkoutSessions.create(params, { idempotencyKey });
} catch (err) {
  if (err instanceof CoolPayValidationError && err.code === 'amount_mismatch') {
    console.error(err.details); // { amount, items_total, shipping_fee }
  } else if (err instanceof CoolPayApiError) {
    console.error(err.status, err.code, err.requestId); // sertakan requestId saat menghubungi CoolPay
  }
  throw err;
}
```

Pakai `code` untuk logika program, bukan `message`. Kunci rahasia tidak pernah muncul di pesan error, `toString`, `JSON.stringify`, maupun `util.inspect`.

Kesalahan pemakaian di kode Anda dilempar sebagai `TypeError` sebelum ada permintaan. Contohnya:

- kunci yang formatnya salah,
- opsi yang tidak valid,
- ID atau referensi yang kosong, berisi `/`, `\`, atau karakter kontrol, lebih dari 200 karakter, atau hanya `.` atau `..` (supaya tidak memanggil rute lain).

## Aturan item pesanan

CoolPay mewajibkan jumlah `qty x price` semua item ditambah `shipping_fee` sama dengan `amount`. CoolPay tidak punya baris khusus untuk diskon, pajak, atau biaya. `buildCheckoutItems(lines, amount, shippingFee, fallbackName)` mengurus aturan ini:

- Jika baris pesanan valid dan jumlahnya cocok, baris dikirim apa adanya. Nama dirapikan dan dipotong sampai 120 karakter. `image_url` hanya dikirim jika berupa HTTPS.
- Jika tidak cocok (ada kupon, pajak, biaya tambahan, harga pecahan, atau lebih dari 100 baris), dikirim **satu baris** `{ name: fallbackName, qty: 1, price: amount - shippingFee }`.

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
  { idempotencyKey: 'INV-1-50000-1' }, // naikkan angka terakhir untuk tagihan baru
);
trx.instructions?.pay_code; // nomor virtual account

const page = await coolpay.transactions.list({ status: 'PAID', limit: 50 });
if (page.has_more) await coolpay.transactions.list({ status: 'PAID', cursor: page.next_cursor! });
await coolpay.transactions.retrieve('TEST-0001');
await coolpay.transactions.close('TEST-0002'); // menutup kode bayar terbuka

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
  baseUrl: 'https://api.coolpay.id', // bawaan; wajib https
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

Konstruktor menolak kunci yang bukan `cp_test_sk_` atau `cp_live_sk_`, termasuk callback secret yang tertukar.

`baseUrl` wajib `https`, karena kunci rahasia ikut di setiap permintaan. `http` hanya diterima untuk `localhost`, `127.0.0.1`, dan `::1` (server CoolPay di mesin yang sama). Aturan yang sama berlaku untuk alamat skrip popup jika Anda mengubahnya. `isLoopbackHost(host)` dari paket ini membantu memeriksanya.

## Pengujian di sandbox

- Pakai kunci sandbox `cp_test_sk_...`. Sandbox dan live memakai base URL yang sama. Modenya ditentukan oleh kunci.
- Tagihan sandbox tidak bisa dibayar dari aplikasi bank. Bayar lewat Dashboard CoolPay, menu **Integrasi** > **Sandbox** > **Simulator pembayaran**: masukkan nomor VA (atau isi QR), tekan **Cari**, lalu **Bayar**. Callback dikirim ke server Anda seperti pembayaran sungguhan.
- Sandbox dibatasi 20 aksi per menit per usaha (membuat sesi, transaksi, dan link, memilih metode di popup, dan simulasi bayar).
- Untuk tes otomatis tanpa jaringan, arahkan `baseUrl` ke server tes Anda atau berikan `fetch` tiruan. Untuk menguji handler callback Anda sendiri, buat header yang sah dengan `generateTestHeader(rawBody, secret)` dari paket ini.
- Kunci live (`cp_live_sk_`) saat ini ditolak dengan `403 live_mode_unavailable`. SDK sudah mendukungnya, jadi Anda tidak perlu mengubah kode saat mode live dibuka.

### Contoh toko dan uji end-to-end

`examples/express-demo` adalah toko satu halaman "Toko Uji Node" (satu produk Rp 50.000) yang memakai SDK ini dari awal sampai akhir. Isinya:

- tombol Bayar,
- sesi yang dipakai lagi per pesanan (`forOrder`),
- popup,
- callback dengan pemeriksaan body mentah untuk kedua mode,
- status pesanan yang hanya berubah menjadi Lunas dari server.

Uji Playwright di folder yang sama membayar pesanan itu lewat popup dan Simulator pembayaran di Dashboard. Uji ini lalu memeriksa bahwa:

- callback palsu dibalas `401`,
- callback sah yang tidak boleh menyentuh pesanan dibalas `200` tanpa mengubah pesanan. Contohnya: mode lain, field `sandbox` yang tidak sesuai, pesanan tidak dikenal, `merchant_ref` dengan huruf berbeda, link pembayaran, kode bayar terbuka, dan pesanan tanpa sesi,
- callback dengan `merchant_code` lain tetap diproses dengan peringatan,
- tagihan yang gagal atau kedaluwarsa hanya menjadi catatan, sehingga pesanan masih bisa dibayar dengan tagihan lain.

Contoh ini juga:

- menyimpan daftar `sessions` setiap pesanan,
- membaca setiap sesi yang masih berlaku saat callback terlambat,
- baru menganggap pesanan berakhir (`ended` di `GET /api/orders/:id`) jika `allEnded()` bernilai `true` dan tidak ada pembayaran yang tertahan.

```bash
npm run build                      # di root repo, karena contoh memakai paket ini dari folder lokal
cd examples/express-demo
npm install
COOLPAY_ENV_FILE=/path/ke/merchant.env npm start         # http://localhost:8085
COOLPAY_ENV_FILE=/path/ke/merchant.env npm run test:e2e  # Playwright, Chromium headless
```

`COOLPAY_ENV_FILE` berisi baris `KEY=VALUE`:

- `COOLPAY_SECRET_KEY`, `COOLPAY_CALLBACK_SECRET` (callback secret untuk mode kunci itu), `COOLPAY_API_BASE` (opsional), dan `COOLPAY_JS_BASE` (wajib `https`, kecuali `localhost`, `127.0.0.1`, dan `::1`).
- Opsional: `COOLPAY_CALLBACK_SECRET_OTHER_MODE` (callback secret untuk mode yang lain) dan `COOLPAY_MERCHANT_CODE` (jika callback membawa kode merchant lain, server mencatat peringatan pengaturan dan event tetap diproses).
- Untuk uji end-to-end: `COOLPAY_DEV_API`, `COOLPAY_DEV_ORIGIN`, `COOLPAY_DASHBOARD_EMAIL`, dan `COOLPAY_DASHBOARD_PASSWORD`.
  - Jika `COOLPAY_CALLBACK_SECRET_OTHER_MODE` tidak diisi, server yang dijalankan Playwright memakai secret live buatan khusus uji (`e2e/env.ts`).
  - Server yang Anda jalankan sendiri harus memakai nilai yang sama, atau uji mode lain gagal.

URL callback akun harus `http://localhost:8085/coolpay/callback`.

## Pakai AI?

Coding dengan asisten AI seperti Claude Code, Codex, Cursor, Gemini CLI, atau GitHub Copilot? Pasang skill CoolPay di folder proyek Anda. Skill ini menuntun AI memasang library ini dengan benar: API key tetap di server, callback diperiksa, dan hasilnya diuji di sandbox.

```bash
npx skills add cool-payment/skills
```

Panduan lengkap: [coolpay.id/docs/ai-coding](https://coolpay.id/docs/ai-coding).

## Pengembangan

```bash
npm install
npm run check          # typecheck, unit test, build, uji tipe, smoke test ESM dan CJS
COOLPAY_ENV_FILE=/path/ke/merchant.env npm run test:live   # uji terhadap API sandbox atau dev sungguhan
npm run openapi:check -- --file ../coolpay-be/docs/api/merchant-api.json   # atau --url <base>/v1/openapi.json
```

Tipe di `src/types.ts` diuji terhadap tipe yang dibuat dari kontrak OpenAPI (`openapi/merchant-api.json`, `npm run openapi:generate`). Uji gagal jika kontrak berubah dan SDK belum menyesuaikan.

## Lisensi

MIT. Hak cipta PT Hobicode Teknologi Indonesia. Lihat [LICENSE](LICENSE).
