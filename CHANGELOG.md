# Changelog

Semua perubahan penting pada paket ini dicatat di sini. Format mengikuti [Keep a Changelog](https://keepachangelog.com/id-ID/1.1.0/)
dan versi mengikuti [Semantic Versioning](https://semver.org/lang/id/).

## [1.0.1] - 2026-12-20

### Changed

- The npm package is now `@cool-payment/node`, after the GitHub organization. The code is the same as 1.0.0;
  only the package name and the version in the `User-Agent` changed. The old name `@coolpay-id/node` was never
  published.

## [1.0.0] - 2026-12-19

### Ditambahkan

- Klien `CoolPay` untuk Merchant API: `checkoutSessions.create` dan `retrieve`; `transactions.create`, `list`,
  `retrieve`, dan `close`; `paymentLinks.create` dan `retrieve`; `paymentMethods.list` dan `fees`.
- `checkoutSessions.forOrder` dan `checkoutSessions.reusable`: satu sesi checkout per pesanan, dipakai lagi selama
  nominal dan mode sama dan sisa waktunya minimal 20 menit, selain itu sesi baru dengan `Idempotency-Key`
  `<awalan>-<ID pesanan>-<nominal>-<percobaan berikutnya>`. `amount` dan `attempt` yang tersimpan boleh berupa teks
  angka, dan nomor percobaan tersimpan tetap dipakai walaupun bagian lain data sesi rusak. Nomor percobaan naik
  sendiri, paling banyak lima key per panggilan (`CheckoutSessions.MAX_TRIES`), bila CoolPay menolak key yang sudah
  dipakai dengan isi lain atau mengembalikan sesi yang sudah kedaluwarsa, supaya pesanan tidak macet 24 jam.
  Hasilnya membawa `sessions`: semua sesi pesanan (`id`, `mode`, `expires_at`, paling banyak 20 yang terbaru,
  `CheckoutSessions.MAX_SESSIONS`), termasuk sesi yang sudah diganti karena tagihannya tetap bisa dibayar sampai
  `expires_at`-nya. Data lama tanpa daftar itu tetap diterima.
- `checkoutSessions.allEnded(stored, now?)`: `true` hanya bila semua sesi pesanan yang tercatat sudah melewati
  `expires_at`-nya, saat paling awal pesanan boleh dibatalkan. Selama klien memakai kunci uji, pesanan yang punya sesi
  live tidak pernah dianggap berakhir, karena kunci uji tidak bisa membaca sesi itu.
- Mode `sandbox` atau `live` dari awalan kunci (`cp_test_sk_`, `cp_live_sk_`); kunci lain ditolak tanpa
  menampilkan nilainya.
- `Idempotency-Key` di setiap `POST` (UUID acak bila tidak diisi), retry untuk error jaringan, timeout, `429`, dan
  `5xx` dengan backoff, `timeoutMs` dan `AbortSignal` per panggilan. `Retry-After` ditunggu paling lama 10 detik
  (`MAX_RETRY_AFTER_SECONDS`); yang lebih lama langsung dilempar dengan `retryAfter`.
- Kelas error per status HTTP dengan `code`, `details`, `requestId`, dan `retryAfter` (`409`, `429`, `5xx`).
  `CoolPayValidationError.isIdempotencyKeyReused()` mengenali penolakan `Idempotency-Key` yang sudah dipakai dengan
  body lain.
- Verifikasi callback: `constructEvent` menerima satu callback secret atau daftar secret (sandbox dan live), `verify`
  memberi mode secret yang cocok, `secretMode` dan `eventMode` memberi mode sebuah secret dan sebuah callback, serta
  `verifySignature` dan `generateTestHeader`. Semua secret diperiksa dengan perbandingan waktu konstan. HMAC memakai
  `node:crypto` bila runtime menyediakannya dan JavaScript murni di runtime lain, sinkron di semua runtime.
- `normalizeSecret`: satu tempat yang membersihkan callback secret untuk semua fungsi callback. Spasi dan baris baru
  di awal atau akhir diabaikan, secret kosong atau hanya spasi dianggap tidak ada.
- Tipe `CoolPayEvent` untuk `payment.succeeded`, `payment.failed`, `payment.expired` (`PaymentEvent`), dan
  `withdrawal.completed` (`WithdrawalCompletedEvent`).
- `buildCheckoutItems` untuk aturan jumlah item checkout, dan `isLoopbackHost`.
- Tipe TypeScript untuk setiap request dan response, diuji terhadap kontrak OpenAPI Merchant API 1.0.0.
- Build ESM dan CommonJS tanpa dependensi runtime, untuk Node.js 18 atau lebih baru, Bun, Deno, dan edge runtime.
- Contoh toko Express dengan uji end-to-end Playwright, dan contoh route Next.js dengan batas ukuran body 64 KB.

### Keamanan

- Callback sandbox dan live memakai satu URL dan satu antrean per merchant. README dan contoh memeriksa callback
  dengan secret kedua mode (`COOLPAY_CALLBACK_SECRET` dan `COOLPAY_CALLBACK_SECRET_OTHER_MODE`), menjawab `401` hanya
  bila tidak ada secret yang cocok, dan menjawab `200` tanpa menyentuh pesanan untuk callback mode lain atau callback
  yang field `sandbox`-nya tidak sesuai dengan secret yang cocok. Pembayaran sandbox tidak bisa menandai pesanan live
  lunas.
- README dan contoh tidak pernah mengabaikan callback karena `merchant_code`: signature yang cocok sudah membuktikan
  merchant-nya, jadi kode yang berbeda dari `COOLPAY_MERCHANT_CODE` dicatat sebagai peringatan pengaturan dan event
  tetap diproses. Sebelumnya salah ketik kode merchant membuat setiap pembayaran diabaikan.
- README dan contoh memperlakukan `payment.failed` dan `payment.expired` sebagai catatan per tagihan: pesanan tetap
  bisa dibayar dengan metode lain sampai `expires_at` sesinya dan tidak dibatalkan karena satu tagihan.
- README dan contoh menyimpan hasil `forOrder` di bawah kunci pesanan (panggilan ke CoolPay di luar kunci),
  menggabungkan daftar `sessions`, dan tidak memberikan token bila pesanan sudah tidak menunggu pembayaran. Pesanan
  hanya dianggap berakhir bila `allEnded()` bernilai `true` dan tidak ada sesi yang diketahui sudah dibayar. Cek
  status cadangan membaca setiap sesi pesanan yang masih berlaku, tanpa retry dan dengan batas waktu pendek.
- README dan contoh menjelaskan bahwa satu URL callback menerima semua pembayaran akun: callback link pembayaran
  (`payment_link_id`) dan kode bayar terbuka (`payment_type` `open`) dijawab `200` dan dicatat tanpa diterapkan, dan
  `merchant_ref` dicocokkan persis bersama `amount` dan sesi yang tersimpan.
- README dan contoh tidak memakai `Idempotency-Key` dari pesanan dan nominal saja, karena key itu memutar ulang sesi
  yang sudah kedaluwarsa selama 24 jam.
- Callback secret dengan baris baru di akhir (misalnya dari `echo ... | vercel env add`) tidak lagi lolos
  pemeriksaan mode lalu membuat setiap callback dijawab `401`. Secret yang berisi spasi, tab, baris baru, atau
  karakter kontrol di tengahnya ditolak dengan `TypeError` sebagai kesalahan pengaturan, tanpa menampilkan isinya.
- `baseUrl` wajib `https`; `http` hanya diterima untuk `localhost`, `127.0.0.1`, dan `::1`.
- ID dan referensi yang kosong, hanya `.` atau `..`, berisi `/`, `\`, atau karakter kontrol, atau lebih dari 200
  karakter ditolak sebelum dikirim, supaya tidak memanggil rute lain.
