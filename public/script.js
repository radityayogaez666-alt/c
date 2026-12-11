'use strict';

// ===== Konfigurasi (diambil dari server lewat /api/config) =====
let CFG = {
  storeOpen: true,
  announcement: '',
  whatsapp: '',
  orderExpiryMinutes: 30,
  customRate: 175,
  customStep: 100,
  customMin: 100,
  customMax: 50000,
  stockEnabled: false,
  stock: 0,
  stockUpdatedAt: 0,
  payment: { qrisImage: '', qrisNote: '', banks: [] }
};

const STORAGE_HIST = 'callaway_history'; // saran isian: { u: [username], w: [nomor wa], e: [email] }
const HIST_MAX = 5;
const ICON_COPY = '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const ICON_CHECK = '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const STATUS_LABEL = {
  pending: 'Menunggu Pembayaran',
  waiting_verification: 'Menunggu Verifikasi',
  processing: 'Sedang Diproses',
  completed: 'Selesai',
  cancelled: 'Dibatalkan',
  expired: 'Kedaluwarsa'
};
const STATUS_MESSAGE = {
  pending: 'Silakan bayar sesuai total di atas, lalu klik "Saya Sudah Bayar".',
  waiting_verification: 'Terima kasih! Pembayaran Anda sedang kami verifikasi.',
  processing: 'Pembayaran terverifikasi. Robux sedang diproses ke akun Anda.',
  completed: 'Pesanan selesai. Silakan cek Robux di akun Roblox Anda.',
  cancelled: 'Pesanan dibatalkan. Hubungi CS jika ada pertanyaan.',
  expired: 'Pesanan kedaluwarsa karena tidak dibayar tepat waktu. Silakan buat pesanan baru.'
};
const STEPS = [
  ['pending', 'Pesanan dibuat'],
  ['waiting_verification', 'Pembayaran diverifikasi'],
  ['processing', 'Diproses'],
  ['completed', 'Selesai']
];
const FINAL_STATUSES = ['completed', 'cancelled', 'expired'];

// ===== State =====
const state = {
  recipients: [],   // [{ id, username, amount, status, ... }] maks. 5 per pesanan
  checking: false,
  submitting: false,
  payment: 'QRIS',
  order: null,
  proofData: null,       // gambar bukti bayar yang siap diunggah
  proofName: '',
  proofSize: 0,
  captchaToken: '',
  captchaWidget: undefined,
  clockOffset: 0 // selisih jam server - jam perangkat
};
let tickTimer = null;
let pollTimer = null;

// ===== Helper =====
const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatIDR(amount) {
  return 'Rp ' + Math.round(amount).toLocaleString('id-ID');
}
function formatNum(num) {
  return Math.round(num).toLocaleString('id-ID');
}
function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}
// Nomor WhatsApp: terima 08xx / 628xx / +628xx, simpan sebagai 628xx
function normalizeWa(raw) {
  let d = String(raw || '').replace(/[\s\-().+]/g, '');
  if (!/^\d+$/.test(d)) return null;
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  if (!/^628\d{7,12}$/.test(d)) return null;
  return d;
}
function isValidEmail(val) {
  return val.length <= 100 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val);
}
function isValidUsername(val) {
  return /^[A-Za-z0-9_]{3,20}$/.test(val) && !val.startsWith('_') && !val.endsWith('_');
}

function storeGet(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}
function storeSet(key, value) {
  try { localStorage.setItem(key, value); } catch (e) { /* abaikan */ }
}

// ===== Riwayat isian (hanya dipakai sebagai saran; kolom tetap kosong saat halaman dibuka) =====
function loadHistory() {
  let h = {};
  try { h = JSON.parse(storeGet(STORAGE_HIST) || '{}') || {}; } catch (e) { h = {}; }
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  return { u: arr(h.u), w: arr(h.w), e: arr(h.e) };
}
function pushHistory(list, value) {
  if (!value) return list;
  const rest = list.filter((x) => x.toLowerCase() !== value.toLowerCase());
  return [value, ...rest].slice(0, HIST_MAX);
}
function saveHistory(usernames, wa, email) {
  const h = loadHistory();
  (Array.isArray(usernames) ? usernames : [usernames]).forEach((u) => { h.u = pushHistory(h.u, u); });
  h.w = pushHistory(h.w, wa);
  h.e = pushHistory(h.e, email);
  storeSet(STORAGE_HIST, JSON.stringify(h));
  renderSuggestions();
}
function fillDatalist(id, items) {
  const dl = $(id);
  dl.textContent = '';
  items.forEach((v) => { const o = document.createElement('option'); o.value = v; dl.appendChild(o); });
}
function renderSuggestions() {
  const h = loadHistory();
  fillDatalist('dl-username', h.u);
  fillDatalist('dl-wa', h.w);
  fillDatalist('dl-email', h.e);
}
function toLocalWa(n) { return n.startsWith('62') ? '0' + n.slice(2) : n; } // 6281.. -> 081..

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const serverDate = res.headers.get('Date');
  if (serverDate) state.clockOffset = Date.parse(serverDate) - Date.now();
  let data = {};
  try { data = await res.json(); } catch (e) { /* kosong */ }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Terjadi kesalahan. Coba lagi.'), { status: res.status });
  return data;
}

function showInfo(message, isError = false) {
  const box = $('info-box');
  box.textContent = message;
  box.classList.toggle('info--error', isError);
  box.classList.remove('hidden');
}
function hideInfo() {
  $('info-box').classList.add('hidden');
}

function waLink(text) {
  const base = 'https://wa.me/' + encodeURIComponent(CFG.whatsapp || '');
  return text ? base + '?text=' + encodeURIComponent(text) : base;
}

// ===== Avatar =====
function avatarEl(type, text, imageUrl) {
  const badge = el('div', 'avatar' + (type ? ' avatar--' + type : ''));
  if (imageUrl) {
    const img = document.createElement('img');
    img.src = imageUrl;
    img.alt = 'Avatar Roblox';
    img.addEventListener('error', () => { badge.textContent = text; });
    badge.appendChild(img);
  } else {
    badge.textContent = text;
  }
  return badge;
}

// ===== Stok Robux =====
function stockSoldOut() {
  return Boolean(CFG.stockEnabled) && CFG.stock < CFG.customMin;
}
function maxRobux() {
  if (!CFG.stockEnabled) return CFG.customMax;
  const cap = Math.floor(Math.max(0, CFG.stock) / CFG.customStep) * CFG.customStep;
  return Math.min(CFG.customMax, cap);
}
function canBuy() {
  return CFG.storeOpen && !stockSoldOut();
}
function buyLabel() {
  if (!CFG.storeOpen) return 'Toko Sedang Tutup';
  if (stockSoldOut()) return 'Stok Habis';
  return 'Beli Sekarang';
}
function renderStock() {
  const pill = $('stock-pill');
  if (!CFG.stockEnabled) { pill.className = 'stock hidden'; return; }
  const level = stockSoldOut() ? 'out' : CFG.stock <= 5000 ? 'low' : 'ok';
  pill.className = 'stock stock--' + level;
  pill.textContent = '';
  pill.appendChild(el('span', 'stock__dot'));
  const label = level === 'out' ? 'Stok Robux habis' : `Stok Robux: ${formatNum(CFG.stock)}`;
  pill.appendChild(el('strong', 'stock__text', label));
  if (level === 'low') pill.appendChild(el('span', 'stock__note', 'hampir habis'));
  if (CFG.stockUpdatedAt) {
    pill.appendChild(el('span', 'stock__time', 'diperbarui ' + new Date(CFG.stockUpdatedAt).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })));
  }
}

// ===== Salin ke clipboard (jalan juga di HP / tanpa HTTPS) =====
async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* lanjut ke cara cadangan */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'sr-only';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) {
    return false;
  }
}
function bindCopy(btn, getText) {
  const isIcon = btn.classList.contains('copy-btn--icon');
  btn.addEventListener('click', async () => {
    const text = getText();
    if (!text) return;
    const ok = await copyToClipboard(text);
    if (isIcon) {
      btn.innerHTML = ok ? ICON_CHECK : ICON_COPY;
      btn.title = ok ? 'Tersalin' : 'Gagal menyalin, tekan lama kode';
      btn.classList.toggle('is-copied', ok);
      clearTimeout(btn._t);
      btn._t = setTimeout(() => { btn.innerHTML = ICON_COPY; btn.title = 'Salin'; btn.classList.remove('is-copied'); }, 1800);
      return;
    }
    const old = btn.dataset.label || btn.textContent;
    btn.dataset.label = old;
    btn.textContent = ok ? 'Tersalin ✓' : 'Gagal, tekan lama kode';
    btn.classList.toggle('is-copied', ok);
    clearTimeout(btn._t);
    btn._t = setTimeout(() => { btn.textContent = old; btn.classList.remove('is-copied'); }, 1800);
  });
}

// ===== Perhitungan =====
function amountState(rawValue) {
  const raw = String(rawValue || '').trim();
  if (raw === '') return { active: false };
  const num = Number(raw);
  if (!Number.isInteger(num)) return { active: true, valid: false, error: 'Masukkan angka bulat.' };
  if (num < CFG.customMin) return { active: true, valid: false, error: `Minimal ${formatNum(CFG.customMin)} Robux.` };
  if (num > CFG.customMax) return { active: true, valid: false, error: `Maksimal ${formatNum(CFG.customMax)} Robux per username.` };
  if (num % CFG.customStep !== 0) {
    return { active: true, valid: false, error: `Jumlah harus kelipatan ${CFG.customStep} (contoh: 100, 200, 1.000).` };
  }
  return { active: true, valid: true, robux: num };
}

function totalStockError(total) {
  if (stockSoldOut()) return 'Stok Robux sedang habis.';
  if (CFG.stockEnabled && total > CFG.stock) return `Stok tersisa ${formatNum(CFG.stock)} Robux, sedangkan total pesananmu ${formatNum(total)} Robux. Kurangi jumlahnya.`;
  return '';
}

// Total Robux dari semua baris yang jumlahnya sudah valid (untuk pratinjau harga)
function partialTotal() {
  return state.recipients.reduce((sum, r) => {
    const a = amountState(r.amount);
    return sum + (a.valid ? a.robux : 0);
  }, 0);
}

// Validasi seluruh pesanan sebelum dikirim
function validateOrder() {
  const rows = state.recipients;
  const items = [];
  const seen = new Set();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const u = r.username.trim();
    const label = rows.length > 1 ? `Username ke-${i + 1}` : 'Username Roblox';
    if (!u) return { ok: false, error: `${label} belum diisi.`, rid: r.id, field: 'user' };
    if (!isValidUsername(u)) return { ok: false, error: `${label} tidak valid. Gunakan 3–20 karakter huruf, angka, atau _ (tidak di awal/akhir).`, rid: r.id, field: 'user' };
    if (seen.has(u.toLowerCase())) return { ok: false, error: `Username "${u}" diisi lebih dari sekali.`, rid: r.id, field: 'user' };
    seen.add(u.toLowerCase());
    const a = amountState(r.amount);
    if (!a.active) return { ok: false, error: `Isi jumlah Robux untuk @${u}.`, rid: r.id, field: 'amount' };
    if (!a.valid) return { ok: false, error: `@${u}: ${a.error}`, rid: r.id, field: 'amount' };
    items.push({ username: u, robux: a.robux });
  }
  const robux = items.reduce((s, it) => s + it.robux, 0);
  const stockErr = totalStockError(robux);
  if (stockErr) return { ok: false, error: stockErr };
  return { ok: true, items, robux, price: robux * CFG.customRate };
}

// ===== Daftar penerima (username + jumlah Robux) =====
let rcpSeq = 0;
function maxRecipients() { return CFG.maxRecipients || 5; }
function newRecipient() {
  return { id: ++rcpSeq, username: '', amount: '', status: 'idle', checked: '', name: '', rid: null, avatarUrl: null, msg: '', el: null };
}

function updateRowStatus(r) {
  if (!r.el) return;
  const box = r.el.status;
  box.textContent = '';
  box.className = 'rcp__status';
  if (r.status === 'loading') {
    box.appendChild(avatarEl('loading', '...'));
    box.appendChild(el('span', '', 'Mencari akun di Roblox...'));
  } else if (r.status === 'ok') {
    box.classList.add('rcp__status--ok');
    box.appendChild(avatarEl('ok', r.name.slice(0, 2).toUpperCase(), r.avatarUrl));
    box.appendChild(el('span', '', `@${r.name} • Akun ditemukan • ID ${r.rid}`));
  } else if (r.status === 'bad') {
    box.classList.add('rcp__status--bad');
    box.appendChild(avatarEl('error', '✕'));
    box.appendChild(el('span', '', r.msg || 'Username salah'));
  } else {
    box.appendChild(avatarEl(null, '?'));
    box.appendChild(el('span', '', 'Belum dicek — klik Cek Semua Akun'));
  }
}

function updateRowError(r) {
  if (!r.el) return;
  const a = amountState(r.amount);
  const bad = a.active && !a.valid;
  r.el.amt.classList.toggle('input--invalid', bad);
  r.el.err.classList.toggle('hidden', !bad);
  r.el.err.textContent = bad ? a.error : '';
}

function updateCustomError() {
  state.recipients.forEach(updateRowError);
  const allValid = state.recipients.length > 0 && state.recipients.every((r) => amountState(r.amount).valid);
  const msg = allValid ? totalStockError(partialTotal()) : '';
  $('custom-error').classList.toggle('hidden', !msg);
  $('custom-error').textContent = msg;
}

function renderRecipients() {
  const box = $('recipients');
  box.textContent = '';
  const rows = state.recipients;
  rows.forEach((r, idx) => {
    const row = el('div', 'rcp');
    const top = el('div', 'rcp__top');
    top.appendChild(el('span', 'rcp__no', String(idx + 1)));

    const fields = el('div', 'rcp__fields');
    const user = document.createElement('input');
    user.className = 'input rcp__user';
    user.type = 'text';
    user.maxLength = 20;
    user.placeholder = idx === 0 ? 'Username, contoh: callaway' : 'Username Roblox lainnya';
    user.autocomplete = 'off';
    user.setAttribute('list', 'dl-username');
    user.setAttribute('aria-label', `Username Roblox ke-${idx + 1}`);
    user.value = r.username;

    const wrap = el('div', 'amount__input-wrap');
    const amt = document.createElement('input');
    amt.className = 'input amount__input rcp__amt';
    amt.type = 'number';
    amt.inputMode = 'numeric';
    amt.min = CFG.customMin;
    amt.max = CFG.customMax;
    amt.step = CFG.customStep;
    amt.placeholder = 'Jumlah, misal 1000';
    amt.autocomplete = 'off';
    amt.setAttribute('aria-label', `Jumlah Robux untuk username ke-${idx + 1}`);
    amt.value = r.amount;
    wrap.append(amt, el('span', 'amount__suffix', 'Robux'));

    fields.append(user, wrap);
    top.appendChild(fields);

    if (rows.length > 1) {
      const rm = el('button', 'rcp__remove', '✕');
      rm.type = 'button';
      rm.title = 'Hapus username ini';
      rm.setAttribute('aria-label', `Hapus username ke-${idx + 1}`);
      rm.addEventListener('click', () => {
        state.recipients = state.recipients.filter((x) => x.id !== r.id);
        renderRecipients();
        updateCustomError();
        updateSummary();
      });
      top.appendChild(rm);
    }
    row.appendChild(top);

    const status = el('div', 'rcp__status');
    const err = el('div', 'rcp__err hidden');
    row.append(status, err);
    box.appendChild(row);
    r.el = { user, amt, status, err };

    user.addEventListener('input', () => {
      r.username = user.value;
      if (r.status !== 'idle' && r.checked !== user.value.trim()) { r.status = 'idle'; r.checked = ''; updateRowStatus(r); }
      hideInfo();
      updateSummary();
    });
    user.addEventListener('keydown', (e) => { if (e.key === 'Enter') handleCheckUsername(); });
    amt.addEventListener('input', () => {
      r.amount = amt.value;
      updateCustomError();
      updateSummary();
    });
    updateRowStatus(r);
    updateRowError(r);
  });

  const add = $('add-recipient');
  add.disabled = rows.length >= maxRecipients();
  add.textContent = rows.length >= maxRecipients() ? `Maksimal ${maxRecipients()} username` : `+ Tambah username (${rows.length}/${maxRecipients()})`;
}

function addRecipient() {
  if (state.recipients.length >= maxRecipients()) return;
  state.recipients.push(newRecipient());
  renderRecipients();
  const last = state.recipients[state.recipients.length - 1];
  if (last.el) last.el.user.focus();
  updateSummary();
}

// Teks daftar penerima suatu pesanan (satu baris per username jika lebih dari satu)
function orderItemsOf(order) {
  return order.items && order.items.length ? order.items : [{ username: order.username, robux: order.robux }];
}
function orderLines(order) {
  const items = orderItemsOf(order);
  return items.length > 1 ? items.map((i) => `@${i.username} • ${formatNum(i.robux)} Robux`).join('\n') : '@' + items[0].username;
}
function orderNamesText(order) {
  return orderItemsOf(order).map((i) => '@' + i.username).join(', ');
}
function orderRobuxText(order) {
  const n = orderItemsOf(order).length;
  return `${formatNum(order.robux)} Robux` + (n > 1 ? ` (${n} akun)` : '');
}

function updatePaymentButtons() {
  document.querySelectorAll('[data-payment]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.payment === state.payment);
  });
}

function updateSummary() {
  const filled = state.recipients.filter((r) => r.username.trim());
  const multi = state.recipients.length > 1;
  $('summary-username').textContent = filled.length
    ? filled.map((r) => {
        const a = amountState(r.amount);
        return multi && a.valid ? `@${r.username.trim()} • ${formatNum(a.robux)} Robux` : '@' + r.username.trim();
      }).join('\n')
    : '-';
  const total = partialTotal();
  if (total > 0) {
    $('summary-robux').textContent = `${formatNum(total)} Robux` + (multi ? ` (${state.recipients.length} akun)` : '');
    $('summary-total').textContent = formatIDR(total * CFG.customRate);
    $('amount-price').textContent = formatIDR(total * CFG.customRate);
  } else {
    $('summary-robux').textContent = '-';
    $('summary-total').textContent = '-';
    $('amount-price').textContent = '-';
  }
  $('summary-methods').textContent = state.payment;
}

function applyConfigToUI() {
  // Tautan WhatsApp
  document.querySelectorAll('[data-wa]').forEach((a) => {
    a.href = waLink('Halo admin Callaway, saya butuh bantuan.');
  });

  // Teks aturan jumlah per username
  $('custom-label').textContent =
    `Jumlah Robux per username (kelipatan ${formatNum(CFG.customStep)} • min. ${formatNum(CFG.customMin)}, maks. ${formatNum(CFG.customMax)})`;
  document.querySelectorAll('.rcp__amt').forEach((input) => {
    input.min = CFG.customMin;
    input.max = CFG.customMax;
    input.step = CFG.customStep;
  });
  $('custom-price-hint').textContent =
    `Kelipatan ${formatNum(CFG.customStep)} • Min. ${formatNum(CFG.customMin)} • Maks. ${formatNum(CFG.customMax)} Robux per username • Rate Rp ${formatNum(CFG.customRate)} per Robux`;
  $('recipients-desc').textContent =
    `Masukkan username Roblox tujuan pengiriman Robux. Bisa lebih dari satu (maks. ${maxRecipients()} username) dalam satu pesanan.`;

  // Banner pengumuman / toko tutup
  const banner = $('announce');
  if (!CFG.storeOpen) {
    banner.textContent = CFG.announcement || 'Toko sedang tutup. Silakan kembali lagi nanti.';
    banner.className = 'announce announce--closed';
  } else if (CFG.announcement) {
    banner.textContent = CFG.announcement;
    banner.className = 'announce';
  } else {
    banner.className = 'announce hidden';
  }

  renderStock();
  const buy = $('buy-btn');
  buy.disabled = !canBuy();
  buy.textContent = buyLabel();
}

// ===== Cek akun Roblox =====
async function checkRecipient(r) {
  const val = r.username.trim();
  if (!val) {
    r.status = 'bad'; r.checked = ''; r.msg = 'Username belum diisi.';
    updateRowStatus(r);
    return false;
  }
  if (!isValidUsername(val)) {
    r.status = 'bad'; r.checked = '';
    r.msg = 'Gunakan 3–20 karakter huruf, angka, atau _ (tidak di awal/akhir).';
    updateRowStatus(r);
    return false;
  }
  if (r.status === 'ok' && r.checked === val) return true;

  r.status = 'loading';
  updateRowStatus(r);
  try {
    const data = await api('/api/roblox/user?username=' + encodeURIComponent(val));
    if (r.username.trim() !== val) return false; // diubah selama proses cek
    if (!data.found) {
      r.status = 'bad'; r.checked = '';
      r.msg = `Akun "${val}" tidak ditemukan di Roblox.`;
      return false;
    }
    r.status = 'ok'; r.checked = val;
    r.name = data.name; r.rid = data.id; r.avatarUrl = data.avatarUrl || null;
    return true;
  } catch (err) {
    r.status = 'bad'; r.checked = '';
    r.msg = 'Tidak bisa menghubungi Roblox saat ini.';
    showInfo(err.message || 'Gagal terhubung. Periksa internet Anda lalu coba lagi.', true);
    return false;
  } finally {
    updateRowStatus(r);
  }
}

// Cek semua username sekaligus; true jika semuanya ditemukan di Roblox
async function handleCheckUsername() {
  if (state.checking) return false;
  state.checking = true;
  const btn = $('check-btn');
  btn.disabled = true;
  btn.textContent = 'Mengecek...';
  hideInfo();
  try {
    const results = await Promise.all(state.recipients.map(checkRecipient));
    const names = state.recipients.map((r) => r.username.trim().toLowerCase()).filter(Boolean);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) {
      showInfo(`Username "${dup}" diisi lebih dari sekali. Hapus salah satunya.`, true);
      return false;
    }
    const ok = results.every(Boolean);
    if (!ok) showInfo('Ada username yang tidak ditemukan atau belum valid. Periksa lagi penulisannya.', true);
    return ok;
  } finally {
    state.checking = false;
    btn.disabled = false;
    btn.textContent = 'Cek Semua Akun';
    updateSummary();
  }
}

// ===== CAPTCHA (Cloudflare Turnstile, aktif jika dikonfigurasi di server) =====
function loadCaptcha() {
  if (!CFG.turnstileSiteKey) return;
  $('captcha').classList.remove('hidden');
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.onload = () => {
    state.captchaWidget = window.turnstile.render('#captcha', {
      sitekey: CFG.turnstileSiteKey,
      callback: (token) => { state.captchaToken = token; },
      'expired-callback': () => { state.captchaToken = ''; },
      'error-callback': () => { state.captchaToken = ''; }
    });
  };
  script.onerror = () => showInfo('Verifikasi keamanan gagal dimuat. Muat ulang halaman atau matikan ad-blocker lalu coba lagi.', true);
  document.head.appendChild(script);
}

function resetCaptcha() {
  state.captchaToken = '';
  if (CFG.turnstileSiteKey && window.turnstile && state.captchaWidget !== undefined) {
    try { window.turnstile.reset(state.captchaWidget); } catch (e) { /* abaikan */ }
  }
}

// ===== Kontak pembeli =====
function showContactError(field, message) {
  clearContactErrors();
  const input = $(field === 'wa' ? 'wa-input' : 'email-input');
  const err = $(field === 'wa' ? 'wa-error' : 'email-error');
  input.classList.add('input--invalid');
  err.textContent = message;
  err.classList.remove('hidden');
  input.focus();
  input.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
function clearContactErrors() {
  ['wa', 'email'].forEach((f) => {
    $(f + '-input').classList.remove('input--invalid');
    $(f + '-error').classList.add('hidden');
  });
}

// ===== Pembelian & pembayaran =====
async function handleBuyNow() {
  if (!canBuy() || state.submitting) return;

  const v = validateOrder();
  if (!v.ok) {
    showInfo(v.error, true);
    const bad = state.recipients.find((r) => r.id === v.rid);
    if (bad && bad.el) (v.field === 'amount' ? bad.el.amt : bad.el.user).focus();
    return;
  }

  const waRaw = $('wa-input').value.trim();
  const waNum = normalizeWa(waRaw);
  if (!waRaw) {
    showContactError('wa', 'Nomor WhatsApp wajib diisi.');
    return;
  }
  if (!waNum) {
    showContactError('wa', 'Nomor WhatsApp tidak valid. Contoh: 081234567890');
    return;
  }
  const emailRaw = $('email-input').value.trim();
  if (emailRaw && !isValidEmail(emailRaw)) {
    showContactError('email', 'Format email tidak valid. Contoh: nama@email.com');
    return;
  }
  clearContactErrors();

  const allChecked = state.recipients.every((r) => r.status === 'ok' && r.checked === r.username.trim());
  if (!allChecked) {
    const ok = await handleCheckUsername();
    if (!ok) return;
  }

  if (CFG.turnstileSiteKey && !state.captchaToken) {
    showInfo('Selesaikan verifikasi keamanan di atas tombol beli terlebih dahulu.', true);
    return;
  }

  state.submitting = true;
  const buy = $('buy-btn');
  buy.disabled = true;
  buy.textContent = 'Membuat pesanan...';

  try {
    const body = { recipients: v.items, payment: state.payment, whatsapp: waNum };
    if (emailRaw) body.email = emailRaw;
    if (CFG.turnstileSiteKey) body.captchaToken = state.captchaToken;

    const order = await api('/api/orders', { method: 'POST', body: JSON.stringify(body) });
    saveHistory(orderItemsOf(order).map((i) => i.username), toLocalWa(waNum), emailRaw);
    hideInfo();
    showOrder(order);
  } catch (err) {
    showInfo(err.message, true);
  } finally {
    resetCaptcha(); // token Turnstile hanya berlaku sekali pakai
    state.submitting = false;
    buy.disabled = !canBuy();
    buy.textContent = buyLabel();
  }
}

function copyText(text, button) {
  const done = () => {
    const old = button.textContent;
    button.textContent = 'Tersalin ✓';
    setTimeout(() => { button.textContent = old; }, 1500);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => {});
  }
}

function copyRow(label, shownValue, copyValue, extra) {
  const row = el('div', 'pay-row');
  const left = el('div', 'pay-row__main');
  left.appendChild(el('div', 'pay-row__label', label));
  left.appendChild(el('div', 'pay-row__value', shownValue));
  if (extra) left.appendChild(el('div', 'pay-row__extra', extra));
  const btn = el('button', 'copy-btn', 'Salin');
  btn.type = 'button';
  btn.addEventListener('click', () => copyText(copyValue, btn));
  row.append(left, btn);
  return row;
}

function renderInstructions(order) {
  const box = $('pay-instructions');
  box.textContent = '';

  box.appendChild(copyRow('Total yang harus dibayar', formatIDR(order.total), String(order.total)));

  if (order.payment === 'QRIS') {
    const wrap = el('div', 'qris');
    const img = document.createElement('img');
    img.className = 'qris__img';
    img.src = CFG.payment.qrisImage || '';
    img.alt = 'Kode QRIS pembayaran';
    wrap.appendChild(img);
    if (CFG.payment.qrisNote) wrap.appendChild(el('p', 'qris__note', CFG.payment.qrisNote));
    box.appendChild(wrap);
  } else {
    box.appendChild(el('p', 'pay-box__title', 'Transfer ke salah satu rekening berikut:'));
    (CFG.payment.banks || []).forEach((b) => {
      box.appendChild(copyRow(`Bank ${b.bank}`, b.number, b.number, `a.n. ${b.name}`));
    });
    box.appendChild(el('p', 'qris__note', 'Transfer tepat sesuai total agar pembayaran mudah diverifikasi.'));
  }
}

function serverNow() {
  return Date.now() + state.clockOffset;
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(total / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function updateOrderUI(order) {
  state.order = order;
  const badge = $('conf-status');
  badge.textContent = STATUS_LABEL[order.status] || order.status;
  badge.className = 'status-badge status-badge--' + order.status;
  $('conf-message').textContent = STATUS_MESSAGE[order.status] || '';

  const pending = order.status === 'pending';
  $('pay-countdown-wrap').classList.toggle('hidden', !pending);
  $('pay-instructions').classList.toggle('hidden', !pending);
  $('paid-btn').classList.toggle('hidden', !pending);
  $('wa-confirm').classList.toggle('hidden', !(pending || order.status === 'waiting_verification'));

  // Unggah bukti bayar
  const canProof = order.status === 'waiting_verification'; // baru muncul setelah klik "Saya Sudah Bayar"
  $('proof-box').classList.toggle('hidden', !canProof);
  $('proof-form').classList.toggle('hidden', Boolean(order.hasPaymentProof));
  $('proof-done').classList.toggle('hidden', !order.hasPaymentProof);

  // Bukti pengiriman Robux dari admin
  const dp = $('delivery-proof');
  if (order.deliveryProof) {
    if ($('delivery-proof-img').getAttribute('src') !== order.deliveryProof) {
      $('delivery-proof-img').src = order.deliveryProof;
      $('delivery-proof-link').href = order.deliveryProof;
    }
    dp.classList.remove('hidden');
  } else {
    dp.classList.add('hidden');
  }

  if (FINAL_STATUSES.includes(order.status)) stopTimers();
}

function showProofMsg(text, isError = true) {
  const msg = $('proof-msg');
  msg.textContent = text || '';
  msg.classList.toggle('hidden', !text);
  msg.classList.toggle('proof__msg--error', Boolean(text) && isError);
}

function clearProof() {
  state.proofData = null;
  state.proofName = '';
  state.proofSize = 0;
  $('proof-input').value = '';
  $('proof-preview').removeAttribute('src');
  $('dz-file').classList.add('hidden');
  $('dz-empty').classList.remove('hidden');
  $('proof-drop').classList.remove('has-file');
  $('proof-upload-btn').disabled = true;
  showProofMsg('');
}

async function handleProofFile(file) {
  if (!file) return;
  showProofMsg('');
  $('proof-drop').classList.add('is-loading');
  try {
    const data = await prepareImage(file);
    state.proofData = data;
    state.proofName = file.name;
    state.proofSize = file.size;
    $('proof-preview').src = data;
    $('proof-filename').textContent = file.name;
    $('proof-filesize').textContent = formatBytes(file.size);
    $('dz-empty').classList.add('hidden');
    $('dz-file').classList.remove('hidden');
    $('proof-drop').classList.add('has-file');
    $('proof-upload-btn').disabled = false;
  } catch (e) {
    clearProof();
    showProofMsg(e.message);
  } finally {
    $('proof-drop').classList.remove('is-loading');
  }
}

function initProofDrop() {
  const drop = $('proof-drop');
  const input = $('proof-input');
  const open = () => input.click();

  drop.addEventListener('click', (e) => {
    if (e.target.closest('#proof-remove')) return;
    open();
  });
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
  });
  input.addEventListener('change', () => handleProofFile(input.files[0]));

  $('proof-change').addEventListener('click', (e) => { e.stopPropagation(); open(); });
  $('proof-remove').addEventListener('click', (e) => { e.stopPropagation(); clearProof(); });

  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add('is-drag');
  }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.remove('is-drag');
  }));
  drop.addEventListener('drop', (e) => {
    const file = e.dataTransfer && e.dataTransfer.files[0];
    if (file) handleProofFile(file);
  });
}

// Mengembalikan true jika berhasil diunggah
async function uploadProof() {
  if (!state.order || !state.proofData) return false;
  const btn = $('proof-upload-btn');
  btn.disabled = true;
  btn.textContent = 'Mengunggah...';
  try {
    const order = await api(`/api/orders/${state.order.code}/proof`, {
      method: 'POST',
      body: JSON.stringify({ image: state.proofData })
    });
    clearProof();
    updateOrderUI(order);
    return true;
  } catch (e) {
    showProofMsg(e.message);
    return false;
  } finally {
    btn.textContent = 'Unggah Bukti';
    btn.disabled = !state.proofData;
  }
}

function stopTimers() {
  clearInterval(tickTimer);
  clearInterval(pollTimer);
  tickTimer = null;
  pollTimer = null;
}

async function refreshOrder() {
  if (!state.order) return;
  try {
    const order = await api('/api/orders/' + state.order.code);
    updateOrderUI(order);
  } catch (e) { /* coba lagi pada putaran berikutnya */ }
}

function startTimers() {
  stopTimers();
  const tick = () => {
    if (!state.order) return;
    const remaining = state.order.expiresAt - serverNow();
    $('pay-countdown').textContent = formatCountdown(remaining);
    if (remaining <= 0 && state.order.status === 'pending') refreshOrder();
  };
  tick();
  tickTimer = setInterval(tick, 1000);
  pollTimer = setInterval(refreshOrder, 15000);
}

function showOrder(order) {
  $('conf-code').textContent = order.code;
  $('conf-username').textContent = orderLines(order);
  $('conf-package').textContent = orderRobuxText(order);
  $('conf-payment').textContent = order.payment;
  $('conf-total').textContent = formatIDR(order.total);
  $('wa-confirm').href = waLink(
    `Halo admin Callaway, saya sudah bayar pesanan ${order.code} (${orderNamesText(order)}, ${formatNum(order.robux)} Robux, ${formatIDR(order.total)}).`
  );

  renderInstructions(order);
  updateOrderUI(order);

  openOrderModal();
  if (!FINAL_STATUSES.includes(order.status)) startTimers();
  refreshStock(); // stok sudah berkurang di server, perbarui tampilan toko
}

function openOrderModal() {
  const box = $('confirmation-box');
  $('order-error').classList.add('hidden');
  if (!box.open) box.showModal();
}

function showOrderError(text) {
  const box = $('order-error');
  box.textContent = text || '';
  box.classList.toggle('hidden', !text);
}

// Ambil ulang konfigurasi (stok) dari server tanpa mereset form
async function refreshStock() {
  try {
    const data = await api('/api/config');
    CFG = { ...CFG, ...data };
    applyConfigToUI();
    updateCustomError();
  } catch (e) { /* abaikan */ }
}

async function handlePaid() {
  if (!state.order) return;
  const btn = $('paid-btn');
  btn.disabled = true;
  try {
    const order = await api(`/api/orders/${state.order.code}/paid`, { method: 'POST' });
    updateOrderUI(order);
    showOrderError('');
    const mbody = $('confirmation-box').querySelector('.modal__body');
    if (mbody) mbody.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    showOrderError(err.message);
    refreshOrder();
  } finally {
    btn.disabled = false;
  }
}

function handleResetOrder() {
  stopTimers();
  state.order = null;
  state.recipients = [newRecipient()];
  state.payment = 'QRIS';

  renderRecipients();
  $('wa-input').value = '';
  $('email-input').value = '';
  clearContactErrors();
  if ($('confirmation-box').open) $('confirmation-box').close();
  clearProof();
  refreshStock();

  hideInfo();
  updatePaymentButtons();
  updateCustomError();
  updateSummary();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ===== Modal =====
function openModal(id) {
  const modal = $(id);
  if (modal && !modal.open) modal.showModal();
}

function initModals() {
  $('faq-open').addEventListener('click', () => openModal('faq-modal'));
  document.querySelectorAll('[data-open-faq]').forEach((b) => b.addEventListener('click', () => openModal('faq-modal')));
  document.querySelectorAll('[data-open-doc]').forEach((b) => b.addEventListener('click', () => openModal(b.dataset.openDoc)));

  const openStatus = () => {
    if (state.order && !$('status-code').value) $('status-code').value = state.order.code;
    openModal('status-modal');
  };
  bindCopy($('conf-copy'), () => $('conf-code').textContent);
  $('status-open').addEventListener('click', openStatus);
  document.querySelectorAll('[data-open-status]').forEach((b) => b.addEventListener('click', openStatus));

  document.querySelectorAll('.modal').forEach((modal) => {
    modal.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => modal.close()));
    // klik area gelap menutup modal (kecuali pop-up pembayaran, agar tidak tertutup tak sengaja)
    if (!modal.classList.contains('modal--order')) {
      modal.addEventListener('click', (e) => { if (e.target === modal) modal.close(); });
    }
  });
}

// ===== Cek status pesanan =====
function renderStatusResult(order) {
  const box = $('status-result');
  box.textContent = '';

  const head = el('div', 'status-result__head');
  const codeBox = el('span', 'codebox');
  codeBox.appendChild(el('span', 'confirm__code', order.code));
  const copyBtn = el('button', 'copy-btn copy-btn--icon');
  copyBtn.type = 'button';
  copyBtn.title = 'Salin';
  copyBtn.setAttribute('aria-label', 'Salin kode pesanan');
  copyBtn.innerHTML = ICON_COPY;
  bindCopy(copyBtn, () => order.code);
  codeBox.appendChild(copyBtn);
  head.appendChild(codeBox);
  const badge = el('span', 'status-badge status-badge--' + order.status, STATUS_LABEL[order.status] || order.status);
  head.appendChild(badge);
  box.appendChild(head);

  const rows = [
    ['Username', orderLines(order)],
    ['Jumlah Robux', orderRobuxText(order)],
    ['Metode Bayar', order.payment],
    ['Total', formatIDR(order.total)],
    ['Dibuat', new Date(order.createdAt).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' })]
  ];
  const list = el('div', 'status-result__rows');
  rows.forEach(([k, v]) => {
    const row = el('div', 'summary__row');
    row.appendChild(el('span', 'muted', k));
    row.appendChild(el('span', 'strong strong--multi', v));
    list.appendChild(row);
  });
  box.appendChild(list);

  if (order.hasPaymentProof) box.appendChild(el('p', 'confirm__hint', '🧾 Bukti bayar sudah kami terima.'));
  if (order.deliveryProof) {
    const wrap = el('div', 'delivery-proof');
    wrap.appendChild(el('div', 'delivery-proof__title', '✅ Bukti pengiriman Robux'));
    const link = document.createElement('a');
    link.href = order.deliveryProof;
    link.target = '_blank';
    link.rel = 'noopener';
    const img = document.createElement('img');
    img.className = 'delivery-proof__img';
    img.alt = 'Bukti pengiriman Robux';
    img.src = order.deliveryProof;
    link.appendChild(img);
    wrap.appendChild(link);
    box.appendChild(wrap);
  }

  const idx = STEPS.findIndex(([key]) => key === order.status);
  if (idx >= 0) {
    const ol = el('ol', 'steps');
    STEPS.forEach(([, label], i) => {
      const li = el('li', 'steps__item' + (i < idx || order.status === 'completed' ? ' is-done' : i === idx ? ' is-current' : ''), label);
      ol.appendChild(li);
    });
    box.appendChild(ol);
  }
  box.appendChild(el('p', 'confirm__note', STATUS_MESSAGE[order.status] || ''));
  box.classList.remove('hidden');
}

async function handleStatusCheck() {
  const err = $('status-error');
  const result = $('status-result');
  const code = $('status-code').value.trim().toUpperCase();
  $('status-code').value = code;
  err.classList.add('hidden');
  result.classList.add('hidden');

  if (!/^(CALL|CAG|ORD)-[A-Z0-9]{8}$/.test(code)) {
    err.textContent = 'Format kode salah. Contoh: CALL-7K2M9QXA';
    err.classList.remove('hidden');
    return;
  }

  const btn = $('status-check');
  btn.disabled = true;
  try {
    renderStatusResult(await api('/api/orders/' + code));
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

// ===== Inisialisasi =====
async function init() {
  $('year').textContent = new Date().getFullYear();
  initModals();

  // Kolom dibiarkan kosong; riwayat hanya muncul sebagai saran saat pembeli mengetik/memilih kolom
  renderSuggestions();

  try {
    const data = await api('/api/config');
    CFG = { ...CFG, ...data };
  } catch (e) {
    showInfo('Tidak bisa terhubung ke server. Pastikan server berjalan (node server.js) dan buka lewat http://localhost:3000', true);
    $('buy-btn').disabled = true;
  }

  applyConfigToUI();
  loadCaptcha();
  updatePaymentButtons();
  state.recipients = [newRecipient()];
  renderRecipients();
  updateCustomError();
  updateSummary();
  initProofDrop();

  $('wa-input').addEventListener('input', clearContactErrors);
  $('email-input').addEventListener('input', clearContactErrors);
  $('check-btn').addEventListener('click', handleCheckUsername);
  $('buy-btn').addEventListener('click', handleBuyNow);
  $('paid-btn').addEventListener('click', handlePaid);
  $('proof-upload-btn').addEventListener('click', uploadProof);
  $('reset-order-btn').addEventListener('click', handleResetOrder);

  // Stok/pengaturan toko diperbarui otomatis (tanpa perlu refresh) saat admin mengubahnya
  const autoRefresh = () => { if (!document.hidden && !state.submitting) refreshStock(); };
  setInterval(autoRefresh, 10000);
  document.addEventListener('visibilitychange', autoRefresh);
  $('status-check').addEventListener('click', handleStatusCheck);
  $('status-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleStatusCheck(); });

  $('add-recipient').addEventListener('click', addRecipient);

  document.querySelectorAll('[data-payment]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.payment = btn.dataset.payment;
      updatePaymentButtons();
      updateSummary();
    });
  });
}

document.addEventListener('DOMContentLoaded', init);
