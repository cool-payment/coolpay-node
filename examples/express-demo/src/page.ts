// The shop page. The browser never sees the secret key: it only gets the session token from this server.
// "Lunas" is shown only when GET /api/orders/:id says the order is paid (callback or status check on the
// server), never from the popup's onSuccess event.

interface PageOptions {
  product: { id: string; name: string; price: number };
  popupScript: string;
  sandbox: boolean;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const rupiah = (amount: number) => `Rp ${new Intl.NumberFormat('id-ID').format(amount)}`;

export function renderPage({ product, popupScript, sandbox }: PageOptions): string {
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Toko Uji Node</title>
<style>
  :root { --ink: #1c1917; --muted: #6b625b; --line: #e7e1da; --paper: #faf7f2; --brand: #7c3f1d; --ok: #166534; --ok-bg: #dcfce7; --wait: #92400e; --wait-bg: #fef3c7; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: var(--paper); }
  header { display: flex; align-items: center; justify-content: space-between; max-width: 1040px; margin: 0 auto; padding: 28px 32px 8px; }
  .logo { font-weight: 700; font-size: 20px; letter-spacing: -0.01em; }
  .logo span { color: var(--brand); }
  .chip { font-size: 13px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line); background: #fff; color: var(--muted); }
  main { max-width: 1040px; margin: 0 auto; padding: 24px 32px 48px; display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 32px; }
  .product { background: #fff; border: 1px solid var(--line); border-radius: 20px; overflow: hidden; }
  .art { height: 300px; background: linear-gradient(135deg, #f3e3d3, #e8cfb6); display: grid; place-items: center; }
  .bag { width: 150px; height: 200px; border-radius: 18px 18px 26px 26px; background: var(--brand); position: relative; box-shadow: 0 24px 40px -20px rgba(60, 25, 5, 0.6); }
  .bag::before { content: ""; position: absolute; top: -14px; left: 18px; right: 18px; height: 28px; border-radius: 6px; background: #5e2d12; }
  .bag::after { content: "GAYO"; position: absolute; left: 20px; right: 20px; top: 70px; padding: 14px 0; text-align: center; border-radius: 10px; background: #f6ead9; color: var(--brand); font-weight: 800; letter-spacing: 0.2em; }
  .info { padding: 24px 28px 28px; }
  h1 { font-size: 26px; line-height: 1.25; margin: 0 0 8px; letter-spacing: -0.01em; }
  .desc { color: var(--muted); margin: 0 0 16px; }
  .price { font-size: 24px; font-weight: 700; }
  aside { background: #fff; border: 1px solid var(--line); border-radius: 20px; padding: 24px 28px; align-self: start; }
  h2 { font-size: 18px; margin: 0 0 16px; }
  .row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px dashed var(--line); }
  .row.total { font-weight: 700; font-size: 18px; border-bottom: 0; padding-top: 14px; }
  .muted { color: var(--muted); }
  button { width: 100%; margin-top: 18px; padding: 14px 18px; border: 0; border-radius: 12px; background: var(--brand); color: #fff; font: 600 17px/1 inherit; cursor: pointer; }
  button:disabled { opacity: 0.55; cursor: default; }
  .methods { text-align: center; font-size: 13px; color: var(--muted); margin: 10px 0 0; }
  .status { margin-top: 20px; padding: 14px 16px; border-radius: 12px; background: var(--paper); border: 1px solid var(--line); }
  .badge { display: inline-block; font-weight: 700; padding: 2px 10px; border-radius: 999px; background: #f1ece6; color: var(--muted); }
  .badge[data-status="waiting"] { background: var(--wait-bg); color: var(--wait); }
  .badge[data-status="paid"] { background: var(--ok-bg); color: var(--ok); }
  #paid-detail { margin: 8px 0 0; font-size: 14px; }
  #message { min-height: 1.5em; margin: 10px 0 0; font-size: 14px; color: var(--muted); }
  .note { font-size: 12px; color: var(--muted); margin-top: 14px; }
</style>
</head>
<body>
<header>
  <div class="logo">Toko Uji <span>Node</span></div>
  ${sandbox ? '<div class="chip">Mode uji, tanpa uang sungguhan</div>' : ''}
</header>
<main>
  <section class="product">
    <div class="art" aria-hidden="true"><div class="bag"></div></div>
    <div class="info">
      <h1>${escapeHtml(product.name)}</h1>
      <p class="desc">Biji kopi arabika dari dataran tinggi Gayo, sangrai medium. Cocok untuk seduh manual dan espresso.</p>
      <div class="price">${rupiah(product.price)}</div>
    </div>
  </section>
  <aside>
    <h2>Ringkasan pesanan</h2>
    <div class="row"><span class="muted">Nomor pesanan</span><span id="order-ref">...</span></div>
    <div class="row"><span>${escapeHtml(product.name)} x 1</span><span>${rupiah(product.price)}</span></div>
    <div class="row total"><span>Total</span><span>${rupiah(product.price)}</span></div>
    <button id="pay" type="button" disabled>Bayar</button>
    <p class="methods">Bayar dengan CoolPay: QRIS dan Virtual Account</p>
    <div class="status">
      Status pesanan: <span class="badge" id="order-status" data-status="new">Belum dibayar</span>
      <p id="paid-detail" hidden></p>
    </div>
    <p id="message" role="status"></p>
    <p class="note">Status Lunas datang dari server toko (callback CoolPay yang ditandatangani atau cek status sesi), bukan dari browser.</p>
  </aside>
</main>
<script src="${escapeHtml(popupScript)}"></script>
<script>
(() => {
  const pay = document.getElementById('pay');
  const statusBadge = document.getElementById('order-status');
  const detail = document.getElementById('paid-detail');
  const message = document.getElementById('message');
  let order = null;
  let opened = false;
  let poller = null;

  async function api(path, init) {
    const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...init });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  function render(next) {
    order = next;
    const ref = document.getElementById('order-ref');
    ref.textContent = order.merchant_ref;
    ref.dataset.orderId = order.id;
    if (order.status === 'paid') {
      statusBadge.dataset.status = 'paid';
      statusBadge.textContent = 'Lunas';
      detail.hidden = false;
      detail.textContent = 'Referensi ' + order.reference + ', metode ' + order.method + '.';
      pay.disabled = true;
      pay.textContent = 'Sudah dibayar';
      message.textContent = 'Terima kasih, pembayaran Anda sudah kami terima.';
      if (poller) { clearInterval(poller); poller = null; }
    } else if (opened) {
      statusBadge.dataset.status = 'waiting';
      statusBadge.textContent = 'Menunggu pembayaran';
    }
  }

  async function refresh() {
    if (!order) return;
    try { render(await api('/api/orders/' + order.id)); } catch (err) { /* keep polling */ }
  }

  pay.addEventListener('click', async () => {
    pay.disabled = true;
    message.textContent = 'Menyiapkan pembayaran...';
    try {
      const { token } = await api('/api/orders/' + order.id + '/checkout', { method: 'POST' });
      opened = true;
      render(order);
      message.textContent = 'Selesaikan pembayaran di jendela CoolPay.';
      if (!poller) poller = setInterval(refresh, 2000);
      window.CoolPay.pay(token, {
        // A browser event is not proof of payment: only ask the server again.
        onSuccess() { message.textContent = 'Memastikan pembayaran ke server toko...'; refresh(); },
        onError(event) { message.textContent = 'Pembayaran belum bisa dilanjutkan (' + (event.code || 'error') + ').'; },
        onClose() { if (order.status !== 'paid') { pay.disabled = false; message.textContent = 'Jendela pembayaran ditutup. Anda bisa membayar lagi.'; } refresh(); },
      });
    } catch (err) {
      pay.disabled = false;
      message.textContent = 'Gagal menyiapkan pembayaran. Coba lagi.';
    }
  });

  api('/api/orders', { method: 'POST' }).then((created) => {
    render(created);
    pay.disabled = false;
  }, () => { message.textContent = 'Toko belum siap. Muat ulang halaman.'; });
})();
</script>
</body>
</html>`;
}
