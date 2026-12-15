# Changelog

Semua perubahan penting pada paket ini dicatat di sini. Format mengikuti [Keep a Changelog](https://keepachangelog.com/id-ID/1.1.0/)
dan versi mengikuti [Semantic Versioning](https://semver.org/lang/id/).

## [1.0.0] - 2026-12-16

### Ditambahkan

- Klien `CoolPay` untuk Merchant API: `checkoutSessions.create` dan `retrieve`; `transactions.create`, `list`,
  `retrieve`, dan `close`; `paymentLinks.create` dan `retrieve`; `paymentMethods.list` dan `fees`.
- Mode `sandbox` atau `live` dari awalan kunci (`cp_test_sk_`, `cp_live_sk_`); kunci lain ditolak tanpa
  menampilkan nilainya.
- `Idempotency-Key` di setiap `POST` (UUID acak bila tidak diisi), retry untuk error jaringan, timeout, `429`, dan
  `5xx` dengan backoff dan `Retry-After`, `timeoutMs` dan `AbortSignal` per panggilan.
- Kelas error per status HTTP dengan `code`, `details`, `requestId`, dan `retryAfter`.
- `CoolPay.webhooks.verifySignature`, `constructEvent`, dan `generateTestHeader` untuk callback bertanda tangan
  HMAC-SHA256, sinkron di semua runtime, dengan tipe `CoolPayEvent`.
- `buildCheckoutItems` untuk aturan jumlah item checkout.
- Tipe TypeScript untuk setiap request dan response, diuji terhadap kontrak OpenAPI Merchant API 1.0.0.
- Build ESM dan CommonJS tanpa dependensi runtime, untuk Node.js 18 atau lebih baru, Bun, Deno, dan edge runtime.
- Contoh toko Express dengan uji end-to-end Playwright.
