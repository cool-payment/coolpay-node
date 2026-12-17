# @coolpay-id/node

SDK resmi CoolPay untuk Node.js dan TypeScript. Dengan SDK ini server Anda bisa membuat sesi checkout untuk popup
pembayaran, membaca status pembayaran, membuat tagihan dan link pembayaran, melihat metode pembayaran beserta
biayanya, serta memverifikasi callback dari CoolPay.

- Tanpa dependensi runtime. Memakai `fetch` bawaan runtime.
- Node.js 18 atau lebih baru, Bun, Deno, dan edge runtime yang punya `fetch`.
- Paket ESM dan CommonJS, lengkap dengan tipe TypeScript untuk setiap request dan response.
- Retry otomatis yang aman (selalu dengan `Idempotency-Key`), timeout, dan `AbortSignal` per panggilan.
- Satu sesi checkout per pesanan yang dipakai lagi selama masih bisa dibayar (`checkoutSessions.forOrder`).
- Verifikasi signature callback untuk sandbox dan live sekaligus, dengan perbandingan waktu konstan.

> Kunci rahasia (`cp_test_sk_...` atau `cp_live_sk_...`) hanya boleh ada di server. Jangan pernah mengirimnya ke
> browser atau aplikasi seluler. Browser hanya menerima `token` sesi checkout.

## Instalasi

```bash
npm install @coolpay-id/node
```

Simpan kunci di variabel lingkungan server, misalnya:

```bash
COOLPAY_SECRET_KEY=cp_test_sk_...                    # Dashboard > Integrasi > Sandbox
COOLPAY_CALLBACK_SECRET=cp_test_whsec_...             # callback secret untuk mode kunci di atas
COOLPAY_CALLBACK_SECRET_OTHER_MODE=cp_live_whsec_...  # opsional: callback secret mode yang lain
```

Isi `COOLPAY_CALLBACK_SECRET_OTHER_MODE` bila Anda punya callback secret mode yang lain (live saat memakai kunci
sandbox, sandbox saat memakai kunci live). Alasannya ada di bagian [Callback](#callback).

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

  // Sesi yang tersimpan di pesanan dipakai lagi selama nominal dan mode sama dan sisa waktunya minimal 20 menit.
  // Selain itu dibuat sesi baru dengan key order-<nomor pesanan>-<nominal>-<percobaan berikutnya>.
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
  );                                         // panggilan HTTP ke CoolPay: di luar kunci dan transaksi

  // Simpan di bawah kunci pesanan: baca ulang pesanan, gabungkan daftar sesinya (permintaan lain mungkin menyimpan
  // sesi lain sementara itu), simpan, lalu periksa apakah pesanan masih menunggu pembayaran.
  const stillPending = await db.transaction(async (tx) => {
    const fresh = await tx.findOrderForUpdate(order.id); // misalnya SELECT ... FOR UPDATE
    const known = new Map([...(fresh.coolpaySession?.sessions ?? []), ...session.sessions].map((s) => [s.id, s]));
    await tx.saveCoolpaySession(fresh.id, { ...session, sessions: [...known.values()].slice(-20) }); // sebagai JSON
    return fresh.status === 'pending';
  });
  // Sudah dibayar atau dibatalkan sementara itu: sesi tetap tercatat, tetapi jangan berikan token.
  if (!stillPending) return res.status(409).json({ error: 'order_not_pending' });
  res.json({ token: session.token });        // hanya token yang dikirim ke browser
});
```

`expires_in` minimal 600 detik, tetapi virtual account butuh sisa waktu sesi minimal 10 menit dan QRIS 15 menit saat
pelanggan memilih metode. Pakai nilai yang longgar, misalnya 3600. Penjelasan `forOrder` ada di bagian
[Idempotensi dan retry](#idempotensi-dan-retry).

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
`X-CoolPay-Signature: sha256=<hex>` (HMAC-SHA256 dari body mentah dengan callback secret `cp_test_whsec_...` atau
`cp_live_whsec_...`) dan `X-CoolPay-Event`.

**Verifikasi selalu dari body mentah (raw body)**, persis byte yang dikirim CoolPay. Body yang sudah di-parse lalu
diubah lagi menjadi JSON bisa berbeda satu byte saja dan signature-nya tidak cocok.

Sandbox dan live memakai **satu** URL callback dan **satu** antrean berurutan per merchant. Callback yang Anda tolak
diulang sampai sekitar satu jam dan menahan semua callback sesudahnya, termasuk callback live. Karena itu periksa
tanda tangan dengan callback secret kedua mode, lalu abaikan (jawab `200`) callback dari mode yang tidak sedang Anda
pakai.

**Satu URL callback untuk semua pembayaran akun.** Selain pembayaran sesi checkout, URL callback akun Anda juga
menerima pembayaran lewat link pembayaran (ada `payment_link_id` dan `payment_link_code`), pembayaran ke kode bayar
terbuka (`payment_type` bernilai `open`, dengan `parent_reference`), dan transaksi langsung lewat API. Aplikasi yang
hanya membuat sesi checkout menjawab `200` untuk dua jenis pertama, mencatatnya, dan tidak menerapkannya. Pembayaran
lainnya dicocokkan dengan `merchant_ref` (persis sama, huruf besar dan kecil dibedakan), `amount`, dan sesi yang Anda
simpan untuk pesanan itu.

### Express

Pakai `express.raw()` khusus di route callback, bukan `express.json()`:

```ts
import express from 'express';
import { CoolPay, CoolPaySignatureError } from '@coolpay-id/node';

const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!);
// Callback secret kedua mode. Nilai kosong atau undefined dilewati, jadi yang belum diisi boleh kosong.
const secrets = [process.env.COOLPAY_CALLBACK_SECRET, process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE];

app.post('/coolpay/callback', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
  const signature = req.get('X-CoolPay-Signature');
  let event;
  try {
    event = CoolPay.webhooks.constructEvent(req.body, signature, secrets); // req.body: Buffer dari express.raw
  } catch (err) {
    if (err instanceof CoolPaySignatureError) return res.status(401).json({ error: 'invalid_signature' });
    throw err; // misalnya TypeError karena callback secret belum diisi: jawaban 500, diulang CoolPay
  }

  // Mode callback = mode secret yang cocok ('sandbox' atau 'live'). Callback mode lain, atau yang field sandbox-nya
  // tidak sesuai dengan secret itu, dicatat lalu dijawab 200 tanpa menyentuh pesanan.
  const mode = CoolPay.webhooks.verify(req.body, signature, secrets);
  if (mode !== coolpay.mode || CoolPay.webhooks.eventMode(event) !== mode) {
    console.info(`CoolPay: callback ${event.reference} dari mode lain diabaikan.`);
    return res.status(200).json({ received: true, ignored: 'other_mode' });
  }
  // Link pembayaran dan kode bayar terbuka akun yang sama: bukan pesanan dari checkout ini.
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
      // Per tagihan, bukan per pesanan: cukup catat. Pesanan tetap bisa dibayar sampai expires_at sesinya.
      await noteEndedBill(event.merchant_ref, event.reference);
      break;
    case 'withdrawal.completed': // penarikan saldo sudah ditransfer (hanya live)
      await noteWithdrawal(event.reference, event.payment_number, event.transfer_amount);
      break;
    default:
      // Event yang belum dikenal versi SDK ini: catat, lalu jawab 200 supaya antrean tidak tertahan.
      break;
  }
  res.status(200).json({ received: true });
});
```

Daftarkan route callback sebelum `app.use(express.json())`, atau pastikan `express.json()` tidak berlaku untuk path
callback.

### Next.js (App Router)

`req.text()` membaca body sebesar apa pun. Batasi ukurannya dulu: callback CoolPay hanya beberapa ratus byte.

```ts
// app/api/coolpay/callback/route.ts
import { CoolPay, CoolPaySignatureError, type CoolPayEvent } from '@coolpay-id/node';

export const runtime = 'nodejs';
const coolpay = new CoolPay(process.env.COOLPAY_SECRET_KEY!);
const secrets = [process.env.COOLPAY_CALLBACK_SECRET, process.env.COOLPAY_CALLBACK_SECRET_OTHER_MODE];
const MAX_BODY_BYTES = 64 * 1024;

/** Body mentah, atau null bila lebih dari limit byte. Tidak pernah membaca lebih dari limit ditambah satu potong. */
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
  if (event.event === 'payment.succeeded') await markOrderPaid(event);
  return Response.json({ received: true });
}
```

Contoh lengkap dengan semua event ada di `examples/nextjs-route.ts`.

### Fungsi verifikasi

- `constructEvent(rawBody, header, secrets)` menerima satu secret (string) atau daftar secret. Nilai kosong, `null`,
  dan `undefined` di daftar dilewati. Bila tidak ada secret yang tersisa, dilempar `TypeError` (kesalahan
  konfigurasi, jawab `5xx`, bukan `401`). Signature yang hilang, salah format, atau tidak cocok dengan secret mana
  pun menghasilkan `CoolPaySignatureError` (`reason`: `missing_header`, `malformed_header`, `mismatch`). Body yang
  sah wajib punya `event`, `reference`, dan `status` berupa string.
- `verify(rawBody, header, secrets)` mengembalikan mode secret yang cocok (`'sandbox'` atau `'live'`), atau `null`.
  Setiap secret harus diawali `cp_test_whsec_` atau `cp_live_whsec_`, selain itu `TypeError`.
- `secretMode(secret)` dan `eventMode(event)` memberi mode sebuah secret dan sebuah callback (`eventMode` membaca
  field `sandbox`: `true` berarti `'sandbox'`, `false` berarti `'live'`, selain itu `null`).
- Spasi dan baris baru di awal atau akhir secret (misalnya terbawa dari file `.env` atau dari
  `echo ... | vercel env add`) diabaikan oleh semua fungsi ini, lewat `normalizeSecret(secret)`. Secret yang kosong
  atau hanya berisi spasi dianggap tidak ada. Secret yang masih berisi spasi, tab, atau baris baru di tengahnya
  dianggap salah salin: `TypeError` (isi secret tidak ditampilkan), dan `secretMode()` memberi `null`. Itu kesalahan
  pengaturan, jadi jawab `5xx` supaya CoolPay mengirim ulang setelah diperbaiki.
- Semua secret selalu diperiksa, masing-masing dengan perbandingan waktu konstan, juga setelah ada yang cocok.
- Hanya perlu jawaban `true` atau `false` untuk satu secret? Pakai `verifySignature(rawBody, header, secret)`.

Semua fungsi ini juga tersedia sebagai `CoolPay.webhooks.*`. HMAC dihitung dengan `node:crypto` bila runtime
menyediakannya secara sinkron (Node.js 20.16+ dan 22.3+, Bun, Deno), dan dengan implementasi JavaScript murni di
runtime lain (Node.js 18, edge runtime). Hasilnya sama persis dan semua fungsi tetap sinkron.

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

`event` bernilai `payment.succeeded` (`PAID`), `payment.failed` (`FAILED`), `payment.expired` (`EXPIRED`), atau
`withdrawal.completed` (`COMPLETED`). Pembayaran dari link pembayaran menambahkan `payment_link_id` dan
`payment_link_code`; pembayaran ke kode pembayaran terbuka menambahkan `payment_type: "open"` dan `parent_reference`.

`payment.failed` dan `payment.expired` berlaku untuk satu **tagihan** (`reference`), bukan untuk pesanan. Dalam satu
sesi checkout pelanggan bisa memilih metode lain setelah tagihan pertama gagal atau kedaluwarsa (misalnya QRIS yang
habis waktunya sebelum sesinya), dan pembayaran berikutnya datang sebagai `payment.succeeded` dengan `reference` lain
dan `merchant_ref` yang sama. Jadi catat event itu saja: pesanan tetap bisa dibayar sampai `expires_at` sesinya.
Jangan batalkan pesanan atau kembalikan stok karena satu tagihan gagal atau kedaluwarsa. Batalkan hanya bila
`checkoutSessions.allEnded()` bernilai `true` dan tidak ada sesi yang diketahui sudah dibayar (lihat
[Idempotensi dan retry](#idempotensi-dan-retry)).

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

Penarikan hanya ada untuk uang sungguhan, jadi callback ini selalu ditandatangani dengan callback secret **live**
(`sandbox` selalu `false`) dan dikirim ke URL callback yang sama. Isinya tidak punya `merchant_ref`, `method`, dan
`total_paid`. Proses sekali per pasangan (`reference`, `payment_number`): `payment_number` naik satu bila penarikan
yang sama dibayar lagi setelah koreksi.

Tipe `CoolPayEvent` menyempit sesuai `event`: `PaymentEvent` untuk tiga event pembayaran dan
`WithdrawalCompletedEvent` untuk penarikan. Beri `switch` Anda cabang `default` yang menjawab `200`, karena CoolPay
bisa menambah event baru.

### Aturan memproses callback

- Tidak ada callback secret yang cocok: jawab `401` dan jangan ubah apa pun. Pasang callback secret kedua mode supaya
  callback sandbox tidak ditolak `401` saat toko berjalan live (dan sebaliknya).
- Callback yang sah tetapi tidak bisa diterapkan: catat, lalu jawab `200`. Termasuk callback mode lain, callback yang
  field `sandbox`-nya tidak sesuai dengan secret yang cocok, `merchant_ref` yang tidak dikenal, pesanan yang tidak
  menunggu pembayaran, dan event yang belum dikenal. Jawab `5xx` hanya untuk gangguan sementara di server Anda yang
  memang ingin diulang CoolPay.
- Jangan pernah mengabaikan callback karena `merchant_code`. Signature yang cocok sudah membuktikan callback itu untuk
  akun Anda. Bila `merchant_code` berbeda dari kode yang Anda simpan, itu kesalahan pengaturan (misalnya salah ketik):
  catat sebagai peringatan, lalu tetap proses event-nya. Mengabaikannya berarti setiap pembayaran hilang tanpa
  terlihat. Bila Anda perlu menyimpan kode merchant, ambil dari callback yang sudah terverifikasi, jangan minta
  diketik.
- Callback dari link pembayaran (`payment_link_id`) atau kode bayar terbuka (`payment_type` `open`) bukan pesanan
  dari sesi checkout Anda: catat, jawab `200`, jangan terapkan (kecuali aplikasi Anda memang membuatnya).
- Cocokkan `merchant_ref` persis (huruf besar dan kecil dibedakan; di MySQL pakai `BINARY`), `amount` (bukan
  `total_paid`), dan sesi yang Anda simpan untuk pesanan itu sebelum menandai lunas. `PAID` yang tidak bisa Anda
  terapkan (nominal berbeda, pesanan tanpa sesi) dicatat untuk staf, dan pesanan itu tidak dibatalkan otomatis.
- Proses sekali per pasangan (`reference`, `status`). Callback yang sama bisa datang lebih dari sekali.
- `payment.failed` dan `payment.expired` hanya menjadi catatan pada pesanan, karena berlaku per tagihan: pesanan tetap
  bisa dibayar dengan metode lain sampai `expires_at` sesinya, dan tidak pernah dibatalkan karena satu tagihan.
- Setelah `payment.succeeded` untuk satu pesanan, abaikan `payment.failed` atau `payment.expired` yang datang
  kemudian. Pembayaran yang terlambat tetap menang, dan callback lama bisa tiba setelah yang baru.
- Satu sesi checkout bisa punya beberapa tagihan (pelanggan ganti metode), masing-masing dengan `reference` sendiri.
  `PAID` kedua untuk pesanan yang sudah lunas adalah pembayaran ganda: tandai untuk dikembalikan secara manual.
- Jawab `2xx` secepatnya. Callback satu merchant dikirim berurutan, jadi endpoint yang lambat atau gagal menahan
  callback Anda yang lain sampai sekitar satu jam.

## Cek status (cadangan saat callback terlambat)

```ts
// Setiap sesi pesanan yang belum lewat expires_at-nya: tagihan sesi yang sudah diganti tetap bisa dibayar.
for (const known of order.coolpaySession.sessions) {
  if (Date.parse(known.expires_at) <= Date.now()) continue;
  // Di dalam permintaan pelanggan: tanpa retry dan dengan batas waktu pendek.
  const session = await coolpay.checkoutSessions.retrieve(known.id, { maxRetries: 0, timeoutMs: 5000 });
  if (session.status === 'completed' && session.payment?.status === 'PAID') {
    await markOrderPaid(session.merchant_ref, session.payment.reference, session.payment.amount);
    break;
  }
}
```

`status` sesi: `open` (belum dibayar), `completed` (ada tagihan lunas), `expired` (waktu habis, belum final:
pembayaran terlambat tetap tercatat dan sesi menjadi `completed`). Jangan cek lebih sering dari sekali per 10 detik
per sesi.

## Idempotensi dan retry

Setiap `POST` mengirim header `Idempotency-Key`. CoolPay menyimpan jawaban untuk sebuah key selama **24 jam** dan
memutarnya ulang untuk permintaan berikutnya dengan key yang sama. Karena itu:

- Simpan `id`, `token`, `amount`, `mode`, `expires_at`, dan nomor percobaan sesi di pesanan. Pakai lagi sesi itu
  selama nominal dan mode sama dan sisa waktunya minimal 20 menit (QRIS butuh 15 menit).
- Bila tidak bisa dipakai lagi, buat sesi baru dengan key baru berisi nomor percobaan:
  `<awalan>-<ID pesanan>-<nominal>-<percobaan>`, misalnya `order-123-254500-2`, lalu simpan nomor percobaannya.
- Jangan membentuk key hanya dari pesanan dan nominal (`order-123-254500`): setelah sesi pertama kedaluwarsa, key itu
  tetap mengembalikan sesi lama yang sudah kedaluwarsa sampai 24 jam.

`checkoutSessions.forOrder(orderId, params, stored, options)` menjalankan aturan ini untuk Anda:

```ts
const session = await coolpay.checkoutSessions.forOrder(order.number, params, order.coolpaySession, {
  keyPrefix: 'toko-saya', // bawaan 'order'
});
// { id, token, amount, mode, expires_at, attempt, reused, sessions }
order.coolpaySession = session; // simpan seluruh objek sebagai JSON, berikan lagi sebagai stored lain kali
```

- `stored` adalah hasil `forOrder` sebelumnya untuk pesanan itu, atau `null`. `amount` dan `attempt` boleh kembali
  sebagai teks angka (misalnya dari tabel key-value, hash Redis, atau kolom BIGINT). Data yang tidak lengkap atau
  salah bentuk dianggap tidak ada sesi, tetapi nomor percobaan tersimpan tetap dipakai bila berupa bilangan bulat
  positif: mulai lagi dari 1 akan memutar ulang sesi pertama yang mungkin sudah kedaluwarsa.
- Sesi dipakai lagi (`reused: true`, tanpa memanggil CoolPay) bila nominal dan mode sama dan sisa waktunya minimal
  `CheckoutSessions.MIN_REMAINING_SECONDS` (1200 detik). Selain itu dibuat sesi baru dengan key
  `<keyPrefix>-<orderId>-<amount>-<attempt>`, `attempt` satu lebih tinggi dari yang tersimpan.
- `orderId` dan `keyPrefix` berupa ASCII yang bisa dicetak tanpa spasi (1 sampai 120 dan 1 sampai 60 karakter), dan
  `params.amount` bilangan bulat positif; selain itu `TypeError` sebelum ada permintaan.
- `forOrder` juga menaikkan nomor percobaan sendiri, paling banyak lima key per panggilan
  (`CheckoutSessions.MAX_TRIES`), bila CoolPay menolak key karena sudah dipakai dengan isi lain
  (`isIdempotencyKeyReused()`, misalnya sesi sebelumnya dibuat tetapi tidak sempat disimpan lalu isi pesanan berubah
  dengan nominal sama) atau mengembalikan sesi lama yang sudah kedaluwarsa. Setelah lima penolakan, error itu
  dilempar. Error lain, termasuk `422` lain, langsung dilempar tanpa mencoba key berikutnya.
- Sesi yang diganti belum mati: tagihannya tetap bisa dibayar sampai `expires_at` sesi itu, dan pembayaran terlambat
  tetap bisa menyelesaikannya. Karena itu `sessions` menyimpan semua sesi pesanan (`id`, `mode`, `expires_at`, paling
  banyak 20 yang terbaru, `CheckoutSessions.MAX_SESSIONS`, yang terbaru di akhir). Daftar ini ikut tersimpan bila
  Anda menyimpan seluruh objek hasil `forOrder`, dan dibawa ke hasil berikutnya. Data lama tanpa `sessions` tetap
  diterima: sesi yang tersimpan dianggap satu-satunya sesi. `payment.succeeded` untuk sesi mana pun dari pesanan itu
  harus tetap diterapkan (callback membawa `merchant_ref` dan `amount`, bukan id sesi).
- `checkoutSessions.allEnded(stored, now?)` bernilai `true` hanya bila semua sesi yang tercatat sudah melewati
  `expires_at`-nya (`now` boleh `Date` atau milidetik, bawaan saat ini). Bila belum ada sesi tercatat atau sebuah
  tanggal tidak bisa dibaca, hasilnya `false`.
- Simpan hasil `forOrder` di dalam transaksi database atau kunci yang sama dengan tempat Anda memeriksa ulang bahwa
  pesanan masih menunggu pembayaran, seperti contoh di [Mulai cepat](#1-server-membuat-sesi-checkout). Panggilan ke
  CoolPay sendiri jangan dilakukan di dalam kunci itu. Gabungkan daftar `sessions` yang tersimpan dengan yang baru,
  karena permintaan lain bisa menyimpan sesi lain sementara itu. Bila pesanan sudah tidak menunggu pembayaran, sesi
  tetap disimpan tetapi token jangan diberikan.
- Batalkan pesanan hanya bila `allEnded()` bernilai `true` **dan** tidak ada sesinya yang diketahui sudah dibayar:
  misalnya `retrieve()` mengembalikan status `completed`, atau ada `payment.succeeded` yang diterima tetapi belum
  diterapkan (nominal berbeda, pesanan terkunci). Tandai sebuah sesi sebagai selesai hanya setelah pembayarannya
  tercatat. Sebelum membatalkan, baca setiap sesi dengan `retrieve()` dari tugas terjadwal, bukan dari callback, dan
  tetap terapkan `payment.succeeded` yang datang terlambat.
- Uang sungguhan tidak pernah dibatalkan berdasarkan dugaan. Kunci uji tidak bisa membaca sesi live, jadi selama
  aplikasi Anda berjalan dengan kunci uji, pesanan yang punya sesi live tidak dianggap berakhir (`allEnded()` bernilai
  `false`) dan tidak dibatalkan. Pesanan itu diselesaikan setelah aplikasi kembali memakai kunci live dan sesinya bisa
  dibaca. Sesi sandbox saat aplikasi memakai kunci live tetap berakhir menurut waktunya.
- Sesi yang terbaca `expired` lewat `retrieve()` baru boleh ditindaklanjuti setelah `expires_at` sesi itu ditambah
  sekitar dua menit, karena CoolPay mengubah sesi yang kedaluwarsa menjadi `completed` bila pembayaran masuk
  terlambat. Sebelum itu, anggap hasilnya belum pasti dan periksa lagi nanti.
- `checkoutSessions.reusable(stored, amount)` menjawab pertanyaan yang sama tanpa permintaan.

Untuk `POST` lain, pakai pola yang sama: key berisi nomor percobaan yang Anda naikkan untuk tagihan baru.

- Tanpa key, SDK membuat UUID acak. UUID itu hanya melindungi retry otomatis SDK untuk satu panggilan tersebut, bukan
  klik ganda pelanggan.
- Key yang sama dengan body yang sama mengembalikan jawaban pertama (sesi yang sama, token yang sama) selama 24 jam,
  walaupun sesi itu sudah kedaluwarsa.
- Key yang sama dengan body berbeda ditolak `422 validation` tanpa daftar field, dan
  `err.isIdempotencyKeyReused()` bernilai `true`. Key itu tidak akan pernah berhasil lagi selama 24 jam: kirim ulang
  dengan key baru, misalnya nomor percobaan berikutnya (`forOrder` melakukannya sendiri). Bila nominal pesanan
  berubah, pakai key baru (`forOrder` memasukkan nominal ke key).
- Jika Anda menerima `CoolPayConflictError` (`409`) karena key yang sama masih diproses, ulangi panggilan yang sama
  dengan key yang **sama** setelah `retryAfter` detik. Anda akan menerima hasil permintaan pertama, bukan sesi kedua.
- Key: 1 sampai 255 karakter ASCII yang bisa dicetak, tanpa spasi di awal atau akhir.

Retry otomatis (bawaan 2 kali, atur dengan `maxRetries`) hanya terjadi untuk:

- error jaringan dan timeout,
- `429` dan `5xx`: SDK menunggu sesuai `Retry-After` bila paling lama 10 detik (`MAX_RETRY_AFTER_SECONDS`); bila lebih
  lama, SDK tidak menunggu dan error langsung dilempar dengan `retryAfter`,

dan hanya untuk `GET` atau `POST` yang membawa `Idempotency-Key`. Selain itu tidak pernah di-retry.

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
| `CoolPayValidationError` | `422`: `validation`, `amount_mismatch`, `payment_method_unavailable`, dan sejenisnya. `isIdempotencyKeyReused()` bernilai `true` bila key sudah dipakai dengan body lain |
| `CoolPayRateLimitError` | `429`, dengan `retryAfter` (detik) |
| `CoolPayServerError` | `5xx`, dengan `retryAfter` bila ada |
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

Kesalahan pemakaian di kode Anda dilempar sebagai `TypeError` sebelum ada permintaan: kunci yang salah format, opsi
yang tidak valid, dan ID atau referensi yang kosong, berisi `/`, `\`, atau karakter kontrol, lebih dari 200
karakter, atau hanya `.` atau `..` (supaya tidak memanggil rute lain).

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
  { idempotencyKey: 'INV-1-50000-1' }, // naikkan angka terakhir untuk tagihan baru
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

Konstruktor menolak kunci yang bukan `cp_test_sk_` atau `cp_live_sk_`, termasuk rahasia callback yang tertukar.

`baseUrl` wajib `https`, karena kunci rahasia ikut di setiap permintaan. `http` hanya diterima untuk `localhost`,
`127.0.0.1`, dan `::1` (server CoolPay di mesin yang sama). Pakai aturan yang sama untuk alamat skrip popup bila Anda
mengubahnya; `isLoopbackHost(host)` dari paket ini membantu memeriksanya.

## Pengujian di sandbox

- Pakai kunci sandbox `cp_test_sk_...`. Sandbox dan live memakai base URL yang sama; mode ditentukan oleh kunci.
- Tagihan uji tidak bisa dibayar dari aplikasi bank. Bayar lewat Dashboard > Integrasi > Sandbox >
  **Simulator pembayaran**: masukkan nomor VA (atau isi QR), tekan Cari, lalu Bayar. Callback dikirim ke server Anda
  seperti pembayaran sungguhan.
- Mode uji punya batas 20 aksi per menit per usaha (membuat sesi, transaksi, dan link, memilih metode di popup,
  simulasi bayar).
- Untuk tes otomatis tanpa jaringan, arahkan `baseUrl` ke server uji Anda atau berikan `fetch` tiruan. Untuk menguji
  handler callback Anda sendiri, buat header yang sah dengan
  `generateTestHeader(rawBody, secret)` dari paket ini.
- Kunci live (`cp_live_sk_`) saat ini dijawab `403 live_mode_unavailable`. SDK sudah mendukungnya, jadi Anda tidak
  perlu mengubah kode saat mode live dibuka.

### Contoh toko dan uji end-to-end

`examples/express-demo` adalah toko satu halaman "Toko Uji Node" (satu produk Rp 50.000) yang memakai SDK ini dari
awal sampai akhir: tombol Bayar, sesi yang dipakai lagi per pesanan (`forOrder`), popup, callback dengan verifikasi
raw body untuk kedua mode, dan status pesanan yang hanya berubah menjadi Lunas dari server. Uji Playwright di folder
yang sama membayar pesanan itu lewat popup dan Simulator pembayaran di dashboard, lalu memeriksa bahwa callback palsu
dijawab `401` dan callback sah yang tidak boleh menyentuh pesanan (mode lain, field `sandbox` yang tidak sesuai,
pesanan tidak dikenal, `merchant_ref` dengan huruf berbeda, link pembayaran, kode bayar terbuka, pesanan tanpa sesi)
dijawab `200` tanpa mengubah pesanan. Uji yang sama memastikan callback dengan `merchant_code` lain tetap diproses
dengan peringatan, dan tagihan yang gagal atau kedaluwarsa hanya menjadi catatan sehingga pesanan masih bisa dibayar
dengan tagihan lain. Contoh ini menyimpan daftar `sessions` setiap pesanan, membaca setiap sesi yang masih berlaku
saat callback terlambat, dan baru menganggap pesanan berakhir (`ended` di `GET /api/orders/:id`) bila `allEnded()`
bernilai `true` dan tidak ada pembayaran yang tertahan.

```bash
npm run build                      # di root repo, karena contoh memakai paket ini dari folder lokal
cd examples/express-demo
npm install
COOLPAY_ENV_FILE=/path/ke/merchant.env npm start         # http://localhost:8085
COOLPAY_ENV_FILE=/path/ke/merchant.env npm run test:e2e  # Playwright, Chromium headless
```

`COOLPAY_ENV_FILE` berisi baris `KEY=VALUE`:

- `COOLPAY_SECRET_KEY`, `COOLPAY_CALLBACK_SECRET` (callback secret mode kunci itu), `COOLPAY_API_BASE` (opsional),
  dan `COOLPAY_JS_BASE` (wajib `https`, kecuali `localhost`, `127.0.0.1`, dan `::1`).
- Opsional `COOLPAY_CALLBACK_SECRET_OTHER_MODE` (callback secret mode yang lain) dan `COOLPAY_MERCHANT_CODE` (bila
  callback membawa kode merchant lain, server mencatat peringatan pengaturan dan event tetap diproses).
- Untuk uji end-to-end: `COOLPAY_DEV_API`, `COOLPAY_DEV_ORIGIN`, `COOLPAY_DASHBOARD_EMAIL`, dan
  `COOLPAY_DASHBOARD_PASSWORD`. Bila `COOLPAY_CALLBACK_SECRET_OTHER_MODE` tidak diisi, server yang dijalankan
  Playwright memakai secret live buatan khusus uji (`e2e/env.ts`). Server yang Anda jalankan sendiri harus memakai
  nilai yang sama, atau uji mode lain gagal.

URL callback akun harus `http://localhost:8085/coolpay/callback`.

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
