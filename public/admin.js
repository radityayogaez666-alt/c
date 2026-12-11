'use strict';

const $ = (id) => document.getElementById(id);
const KEY = 'callaway_admin_pw';
const PREF = 'callaway_admin_prefs';
const STATUS_LABEL = {
  pending: 'Menunggu Pembayaran',
  waiting_verification: 'Menunggu Verifikasi',
  processing: 'Sedang Diproses',
  completed: 'Selesai',
  cancelled: 'Dibatalkan',
  expired: 'Kedaluwarsa'
};
const NEXT_ACTION = {
  waiting_verification: { to: 'processing', label: 'Proses' },
  processing: { to: 'completed', label: 'Selesai' }
};
const ANN_TEMPLATES = [
  'Antrean sedang tinggi, proses bisa sedikit lebih lama.',
  'Toko tutup sementara, buka kembali pukul 09.00 WIB.',
  'Promo: rate spesial hari ini!'
];
const REFRESH_MS = 20000;

let password = '';
let allOrders = [];
let knownCodes = null; // null = muatan pertama (jangan bunyi)
let newCodes = new Set();
let statusFilter = '';
let refreshTimer = null;
let savedConfig = null;
let banks = [];
let toastTimer = null;

// ---------- util ----------
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
const rp = (n) => 'Rp ' + Math.round(n).toLocaleString('id-ID');
const num = (n) => Number(n).toLocaleString('id-ID');
const fmtDate = (ts) => new Date(ts).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' });

function ago(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'baru saja';
  if (s < 3600) return Math.floor(s / 60) + ' mnt lalu';
  if (s < 86400) return Math.floor(s / 3600) + ' jam lalu';
  return Math.floor(s / 86400) + ' hari lalu';
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREF)) || {}; } catch (e) { return {}; }
}
function savePrefs() {
  try { localStorage.setItem(PREF, JSON.stringify({ sound: $('sound-toggle').checked, auto: $('auto-toggle').checked })); } catch (e) { /* abaikan */ }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Disalin: ' + text);
  } catch (e) {
    toast('Gagal menyalin.');
  }
}

let audioCtx = null;
function beep() {
  if (!$('sound-toggle').checked) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    [880, 1175].forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      const t0 = audioCtx.currentTime + i * 0.16;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.2, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.28);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0);
      o.stop(t0 + 0.3);
    });
  } catch (e) { /* browser memblokir audio */ }
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'x-admin-password': password }
  });
  let data = {};
  try { data = await res.json(); } catch (e) { /* kosong */ }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Terjadi kesalahan.'), { status: res.status });
  return data;
}

// ---------- login / tampilan ----------
function setLive(on) {
  $('live-dot').classList.toggle('is-off', !on);
  $('live-text').textContent = on ? 'Live' : 'Jeda';
}

function startTimer() {
  clearInterval(refreshTimer);
  setLive($('auto-toggle').checked);
  if ($('auto-toggle').checked) refreshTimer = setInterval(() => loadOrders().catch(() => {}), REFRESH_MS);
}

function showLogin(message) {
  clearInterval(refreshTimer);
  $('panel').classList.add('hidden');
  $('header-tools').classList.add('hidden');
  $('login-card').classList.remove('hidden');
  const err = $('login-error');
  err.textContent = message || '';
  err.classList.toggle('hidden', !message);
  document.title = 'Admin — Callaway';
}

function showPanel() {
  $('login-card').classList.add('hidden');
  $('panel').classList.remove('hidden');
  $('header-tools').classList.remove('hidden');
}

async function login() {
  password = $('admin-password').value;
  if (!password) return;
  try {
    await loadOrders();
    sessionStorage.setItem(KEY, password);
    showPanel();
    $('admin-password').value = '';
    startTimer();
    await loadConfig().catch((e) => toast(e.message));
  } catch (e) {
    showLogin(e.status === 401 ? 'Password salah.' : e.message);
  }
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.tab === name));
  $('tab-orders').classList.toggle('hidden', name !== 'orders');
  $('tab-settings').classList.toggle('hidden', name !== 'settings');
}

// ---------- statistik ----------
function renderStats() {
  const t0 = startOfToday();
  const verify = allOrders.filter((o) => o.status === 'waiting_verification').length;
  const proc = allOrders.filter((o) => o.status === 'processing').length;
  const done = allOrders.filter((o) => o.status === 'completed');
  const doneToday = done.filter((o) => (o.updatedAt || o.createdAt) >= t0);
  const today = allOrders.filter((o) => o.createdAt >= t0);

  $('st-verify').textContent = num(verify);
  $('st-processing').textContent = num(proc);
  $('st-income-today').textContent = rp(doneToday.reduce((a, o) => a + o.total, 0));
  $('st-income-all').textContent = 'Total: ' + rp(done.reduce((a, o) => a + o.total, 0));
  $('st-today').textContent = num(today.length);
  $('st-robux').textContent = num(done.reduce((a, o) => a + o.robux, 0)) + ' Robux terkirim';

  const badge = $('tab-badge');
  badge.textContent = verify;
  badge.classList.toggle('hidden', verify === 0);
  document.title = (verify ? `(${verify}) ` : '') + 'Admin — Callaway';
}

// ---------- chips status ----------
function renderChips() {
  const box = $('chips');
  box.textContent = '';
  const counts = {};
  allOrders.forEach((o) => { counts[o.status] = (counts[o.status] || 0) + 1; });
  const mk = (value, label, n) => {
    const b = el('button', 'chip' + (statusFilter === value ? ' is-active' : ''), label);
    b.type = 'button';
    b.appendChild(el('span', 'chip__n', String(n)));
    b.addEventListener('click', () => { statusFilter = value; renderOrders(); });
    box.appendChild(b);
  };
  mk('', 'Semua', allOrders.length);
  Object.entries(STATUS_LABEL).forEach(([v, l]) => mk(v, l, counts[v] || 0));
}

// ---------- tabel pesanan ----------
function filteredOrders() {
  const q = $('search').value.trim().toLowerCase();
  const range = $('filter-date').value;
  const now = Date.now();
  const minTs = range === 'today' ? startOfToday() : range === '7d' ? now - 7 * 864e5 : range === '30d' ? now - 30 * 864e5 : 0;
  return allOrders.filter((o) => {
    if (statusFilter && o.status !== statusFilter) return false;
    if (minTs && o.createdAt < minTs) return false;
    if (q && !(o.code.toLowerCase().includes(q) || o.username.toLowerCase().includes(q) || (o.buyerWhatsapp || '').includes(q.replace(/\D/g, '') || '\u0000') || (o.buyerEmail || '').toLowerCase().includes(q))) return false;
    return true;
  });
}

function copyBtn(text) {
  const b = el('button', 'copy');
  b.type = 'button';
  b.title = 'Salin';
  b.setAttribute('aria-label', 'Salin ' + text);
  b.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  b.addEventListener('click', () => copyText(text));
  return b;
}

function renderOrders() {
  renderChips();
  const list = filteredOrders();
  const body = $('orders-body');
  body.textContent = '';
  $('orders-count').textContent = `Menampilkan ${list.length} dari ${allOrders.length} pesanan`;

  if (!list.length) {
    const tr = el('tr');
    const td = el('td', 'empty', allOrders.length ? 'Tidak ada pesanan yang cocok dengan filter.' : 'Belum ada pesanan.');
    td.colSpan = 11;
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }

  list.forEach((o) => {
    const tr = el('tr');
    if (o.status === 'waiting_verification') tr.classList.add('is-urgent');
    if (newCodes.has(o.code)) tr.classList.add('is-new');

    const tdCode = el('td');
    const wrapC = el('span', 'cell-copy');
    wrapC.append(el('span', 'code', o.code), copyBtn(o.code));
    tdCode.appendChild(wrapC);
    tr.appendChild(tdCode);

    const tdTime = el('td', '', fmtDate(o.createdAt));
    tdTime.appendChild(el('span', 'time-rel', ago(o.createdAt)));
    tr.appendChild(tdTime);

    const tdUser = el('td');
    const items = o.items && o.items.length ? o.items : [{ username: o.username, robux: o.robux }];
    items.forEach((it) => {
      const wrapU = el('div', 'cell-copy');
      wrapU.append(el('span', '', '@' + it.username + (items.length > 1 ? ' • ' + num(it.robux) + ' Robux' : '')), copyBtn(it.username));
      tdUser.appendChild(wrapU);
    });
    tr.appendChild(tdUser);

    const tdContact = el('td');
    if (o.buyerWhatsapp) {
      const wrapW = el('span', 'cell-copy');
      const wa = el('a', 'wa-link', '+' + o.buyerWhatsapp);
      wa.href = 'https://wa.me/' + o.buyerWhatsapp + '?text=' + encodeURIComponent('Halo, kami dari Callaway terkait pesanan ' + o.code + '.');
      wa.target = '_blank';
      wa.rel = 'noopener';
      wa.title = 'Chat via WhatsApp';
      wrapW.append(wa, copyBtn(o.buyerWhatsapp));
      tdContact.appendChild(wrapW);
      if (o.buyerEmail) tdContact.appendChild(el('div', 'muted contact-email', o.buyerEmail));
    } else {
      tdContact.appendChild(el('span', 'muted', '-'));
    }
    tr.appendChild(tdContact);

    tr.appendChild(el('td', '', num(o.robux)));
    tr.appendChild(el('td', '', rp(o.total)));
    tr.appendChild(el('td', '', o.payment));

    const tdProof = el('td');
    if (o.proofFile) {
      const view = el('button', 'btn btn--outline btn--sm', 'Lihat');
      view.type = 'button';
      view.addEventListener('click', () => viewImage(o.proofFile, 'Bukti bayar ' + o.code));
      tdProof.appendChild(view);
    } else {
      tdProof.appendChild(el('span', 'muted', '-'));
    }
    tr.appendChild(tdProof);

    const select = el('select');
    Object.entries(STATUS_LABEL).forEach(([value, label]) => {
      const opt = el('option', '', label);
      opt.value = value;
      if (value === o.status) opt.selected = true;
      select.appendChild(opt);
    });
    const tdStatus = el('td');
    const sc = el('div', 'status-cell');
    sc.append(el('span', 'sbadge sbadge--' + o.status, STATUS_LABEL[o.status] || o.status), select);
    tdStatus.appendChild(sc);
    tr.appendChild(tdStatus);

    const setStatus = async (status, btn) => {
      btn.disabled = true;
      try {
        await api('/api/admin/orders/' + o.code, { method: 'PATCH', body: JSON.stringify({ status }) });
        toast(`${o.code} → ${STATUS_LABEL[status]}`);
        await loadOrders();
        await syncStock();
      } catch (e) {
        toast(e.message);
      } finally {
        btn.disabled = false;
      }
    };

    const tdAct = el('td');
    const act = el('div', 'actions');
    const next = NEXT_ACTION[o.status];
    if (next) {
      const quick = el('button', 'btn btn--dark btn--sm', next.label);
      quick.type = 'button';
      quick.addEventListener('click', () => setStatus(next.to, quick));
      act.appendChild(quick);
    }
    const save = el('button', 'btn btn--sky btn--sm', 'Simpan');
    save.type = 'button';
    save.addEventListener('click', () => setStatus(select.value, save));
    act.appendChild(save);
    tdAct.appendChild(act);
    tr.appendChild(tdAct);

    tr.appendChild(deliveryCell(o));
    body.appendChild(tr);
  });
}

function deliveryCell(o) {
  const td = el('td');
  const box = el('div', 'delivery-cell');

  if (o.deliveryProofFile) {
    const row = el('div', 'delivery-cell__row');
    const view = el('button', 'btn btn--outline btn--sm', 'Lihat');
    view.type = 'button';
    view.addEventListener('click', () => viewImage(o.deliveryProofFile, 'Bukti kirim ' + o.code));
    const del = el('button', 'btn btn--danger btn--sm', 'Hapus');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Hapus bukti kirim untuk ' + o.code + '?')) return;
      try {
        await api('/api/admin/orders/' + o.code + '/delivery-proof', { method: 'DELETE' });
        toast('Bukti kirim ' + o.code + ' dihapus.');
        await loadOrders();
      } catch (e) {
        toast(e.message);
      }
    });
    row.append(view, del);
    box.appendChild(row);
  }

  const row2 = el('div', 'delivery-cell__row');
  const input = el('input', 'file-input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp';
  const up = el('button', 'btn btn--sky btn--sm', o.deliveryProofFile ? 'Ganti' : 'Unggah');
  up.type = 'button';
  up.addEventListener('click', async () => {
    const file = input.files[0];
    if (!file) { toast('Pilih gambar bukti kirim dulu.'); return; }
    up.disabled = true;
    try {
      const image = await prepareImage(file);
      await api('/api/admin/orders/' + o.code + '/delivery-proof', { method: 'POST', body: JSON.stringify({ image }) });
      toast('Bukti kirim ' + o.code + ' diunggah. Pembeli kini bisa melihatnya.');
      await loadOrders();
    } catch (e) {
      toast(e.message);
      up.disabled = false;
    }
  });
  row2.append(input, up);
  box.appendChild(row2);

  td.appendChild(box);
  return td;
}

let currentImageUrl = null;
async function viewImage(name, title) {
  try {
    const res = await fetch('/api/admin/proof/' + name, { headers: { 'x-admin-password': password } });
    if (!res.ok) throw new Error('Gambar tidak bisa dimuat.');
    if (currentImageUrl) URL.revokeObjectURL(currentImageUrl);
    currentImageUrl = URL.createObjectURL(await res.blob());
    $('img-view').src = currentImageUrl;
    $('img-title').textContent = title;
    $('img-modal').showModal();
  } catch (e) {
    toast(e.message);
  }
}

async function loadOrders() {
  const data = await api('/api/admin/orders');
  allOrders = data.orders;

  // deteksi pesanan baru (selain muatan pertama)
  const codes = new Set(allOrders.map((o) => o.code));
  newCodes = new Set();
  if (knownCodes) {
    allOrders.forEach((o) => { if (!knownCodes.has(o.code)) newCodes.add(o.code); });
    if (newCodes.size) {
      beep();
      toast(`${newCodes.size} pesanan baru masuk`);
      $('st-verify').parentElement.classList.add('is-alert');
      setTimeout(() => $('st-verify').parentElement.classList.remove('is-alert'), 2600);
    }
  }
  knownCodes = codes;

  renderStats();
  renderOrders();
}

function exportCsv() {
  const rows = filteredOrders();
  if (!rows.length) { toast('Tidak ada data untuk diekspor.'); return; }
  const esc = (v) => '"' + String(v).replace(/"/g, '""') + '"';
  const head = ['Kode', 'Waktu', 'Username', 'WhatsApp', 'Email', 'Robux', 'Total (Rp)', 'Pembayaran', 'Status'];
  const lines = [head.map(esc).join(',')];
  rows.forEach((o) => {
    lines.push([o.code, new Date(o.createdAt).toISOString(), (o.items && o.items.length > 1 ? o.items.map((i) => i.username + ':' + i.robux).join(' | ') : o.username), o.buyerWhatsapp || '', o.buyerEmail || '', o.robux, o.total, o.payment, STATUS_LABEL[o.status] || o.status].map(esc).join(','));
  });
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = el('a');
  a.href = url;
  a.download = 'pesanan-callaway-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`${rows.length} pesanan diekspor.`);
}

// ---------- stok ----------
function renderStockStat(cfg) {
  const card = $('st-stock').parentElement;
  card.classList.remove('is-low', 'is-out');
  if (!cfg.stockEnabled) {
    $('st-stock').textContent = num(cfg.stock);
    $('st-stock-sub').textContent = 'info stok nonaktif';
    return;
  }
  const out = cfg.stock < cfg.customMin;
  const low = !out && cfg.stock <= 5000;
  $('st-stock').textContent = num(cfg.stock);
  $('st-stock-sub').textContent = out ? 'HABIS — pembeli tidak bisa order' : low ? 'hampir habis' : 'tampil di toko';
  card.classList.toggle('is-out', out);
  card.classList.toggle('is-low', low);
}

function renderStockBadge() {
  const on = $('stock-enabled').checked;
  const b = $('stock-badge');
  b.className = 'sbadge ' + (on ? 'sbadge--completed' : 'sbadge--expired');
  b.textContent = on ? 'Aktif' : 'Nonaktif';
}

// ---------- pengaturan ----------
function intVal(id) {
  const v = $(id).value.trim();
  return v === '' ? NaN : Number(v);
}

function renderRatePreview() {
  const rate = intVal('set-rate');
  const step = intVal('set-step');
  const min = intVal('set-min');
  const max = intVal('set-max');
  const body = $('rate-preview');
  body.textContent = '';
  if (!Number.isInteger(rate) || rate < 1) {
    $('rate-per-1000').textContent = 'Isi rate dengan angka bulat.';
    return;
  }
  $('rate-per-1000').textContent = `1.000 Robux = ${rp(rate * 1000)}  •  ${rp(rate * 100)} per 100 Robux`;
  const samples = [min, 1000, 5000, max].filter((n, i, a) => Number.isInteger(n) && n > 0 && a.indexOf(n) === i).sort((a, b) => a - b);
  samples.forEach((n) => {
    const tr = el('tr');
    tr.append(el('td', '', num(n) + ' Robux'), el('td', '', rp(n * rate)));
    body.appendChild(tr);
  });
  if (Number.isInteger(step) && Number.isInteger(min) && min % step !== 0) {
    const tr = el('tr');
    const td = el('td', 'hint', '⚠ Minimal bukan kelipatan ' + num(step));
    td.colSpan = 2;
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

function renderBanks() {
  const box = $('banks-list');
  box.textContent = '';
  if (!banks.length) box.appendChild(el('div', 'banks__empty', 'Belum ada rekening bank. Klik “Tambah rekening”.'));
  banks.forEach((b, i) => {
    const row = el('div', 'bank');
    const mk = (cls, ph, key, max) => {
      const inp = el('input', 'input ' + cls);
      inp.type = 'text';
      inp.placeholder = ph;
      inp.maxLength = max;
      inp.value = b[key] || '';
      inp.addEventListener('input', () => { b[key] = inp.value; markDirty(); });
      return inp;
    };
    const rm = el('button', 'btn btn--danger btn--sm bank__rm', 'Hapus');
    rm.type = 'button';
    rm.addEventListener('click', () => { banks.splice(i, 1); renderBanks(); markDirty(); });
    row.append(mk('', 'Bank (BCA)', 'bank', 20), mk('', 'Nomor rekening', 'number', 40), mk('bank__name', 'Nama pemilik', 'name', 60), rm);
    box.appendChild(row);
  });
}

function markDirty() {
  $('config-msg').textContent = 'Ada perubahan belum disimpan';
  document.querySelector('.savebar').classList.add('is-dirty');
}

function fillConfig(cfg) {
  savedConfig = cfg;
  $('store-open').checked = !!cfg.storeOpen;
  $('announcement').value = cfg.announcement || '';
  $('set-wa').value = cfg.whatsapp || '';
  $('set-rate').value = cfg.customRate;
  $('set-step').value = cfg.customStep;
  $('set-min').value = cfg.customMin;
  $('set-max').value = cfg.customMax;
  $('set-expiry').value = cfg.orderExpiryMinutes;
  $('stock-enabled').checked = !!cfg.stockEnabled;
  $('stock-auto').checked = cfg.stockAutoDeduct !== false;
  $('set-stock').value = cfg.stock || 0;
  $('stock-updated').textContent = cfg.stockUpdatedAt ? 'Terakhir diperbarui: ' + fmtDate(cfg.stockUpdatedAt) : 'Stok belum pernah diperbarui.';
  renderStockBadge();
  renderStockStat(cfg);
  $('qris-note').value = (cfg.payment && cfg.payment.qrisNote) || '';
  banks = ((cfg.payment && cfg.payment.banks) || []).map((b) => ({ ...b }));
  $('sys-tg').classList.toggle('is-on', !!cfg.telegramActive);
  $('sys-captcha').classList.toggle('is-on', !!cfg.captchaActive);
  renderBanks();
  renderRatePreview();
  $('config-msg').textContent = '';
  document.querySelector('.savebar').classList.remove('is-dirty');
}

async function syncStock() {
  try {
    const cfg = await api('/api/admin/config');
    if (document.querySelector('.savebar').classList.contains('is-dirty')) {
      renderStockStat(cfg); // form sedang diedit: jangan timpa, cukup perbarui kartu
    } else {
      fillConfig(cfg);
    }
  } catch (e) { /* abaikan */ }
}

async function loadConfig() {
  fillConfig(await api('/api/admin/config'));
}

async function saveConfig() {
  const btn = $('save-config');
  const payload = {
    storeOpen: $('store-open').checked,
    announcement: $('announcement').value,
    whatsapp: $('set-wa').value,
    customRate: intVal('set-rate'),
    customStep: intVal('set-step'),
    customMin: intVal('set-min'),
    customMax: intVal('set-max'),
    orderExpiryMinutes: intVal('set-expiry'),
    stockEnabled: $('stock-enabled').checked,
    stockAutoDeduct: $('stock-auto').checked,
    stock: intVal('set-stock'),
    payment: { qrisNote: $('qris-note').value, banks }
  };
  const bad = ['customRate', 'customStep', 'customMin', 'customMax', 'orderExpiryMinutes', 'stock'].find((k) => !Number.isInteger(payload[k]));
  if (bad) { $('config-msg').textContent = 'Lengkapi semua kolom angka dengan bilangan bulat.'; return; }
  if (payload.stock < 0) { $('config-msg').textContent = 'Stok tidak boleh negatif.'; return; }
  if (payload.customMin > payload.customMax) { $('config-msg').textContent = 'Minimal tidak boleh lebih besar dari maksimal.'; return; }

  btn.disabled = true;
  try {
    await api('/api/admin/config', { method: 'PATCH', body: JSON.stringify(payload) });
    await loadConfig();
    toast('Pengaturan tersimpan ✓');
  } catch (e) {
    $('config-msg').textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- init ----------
document.addEventListener('DOMContentLoaded', async () => {
  const prefs = loadPrefs();
  if (prefs.sound === false) $('sound-toggle').checked = false;
  if (prefs.auto === false) $('auto-toggle').checked = false;

  $('login-btn').addEventListener('click', login);
  $('admin-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  $('refresh-btn').addEventListener('click', () => loadOrders().then(() => toast('Data dimuat ulang')).catch((e) => toast(e.message)));
  $('export-btn').addEventListener('click', exportCsv);
  $('search').addEventListener('input', renderOrders);
  $('filter-date').addEventListener('change', renderOrders);
  $('sound-toggle').addEventListener('change', () => { savePrefs(); if ($('sound-toggle').checked) beep(); });
  $('auto-toggle').addEventListener('change', () => { savePrefs(); startTimer(); });
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  // pengaturan
  ['set-rate', 'set-step', 'set-min', 'set-max', 'set-expiry', 'announcement', 'set-wa', 'qris-note'].forEach((id) =>
    $(id).addEventListener('input', () => { renderRatePreview(); markDirty(); }));
  $('store-open').addEventListener('change', markDirty);
  $('stock-enabled').addEventListener('change', () => { renderStockBadge(); markDirty(); });
  $('stock-auto').addEventListener('change', markDirty);
  $('set-stock').addEventListener('input', markDirty);
  $('stock-quick').addEventListener('click', (e) => {
    if (e.target.id === 'stock-zero') { $('set-stock').value = 0; markDirty(); return; }
    const b = e.target.closest('[data-delta]');
    if (!b) return;
    const cur = intVal('set-stock');
    $('set-stock').value = Math.max(0, (Number.isInteger(cur) ? cur : 0) + Number(b.dataset.delta));
    markDirty();
  });
  $('rate-quick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-delta]');
    if (!b) return;
    const cur = intVal('set-rate');
    $('set-rate').value = Math.max(1, (Number.isInteger(cur) ? cur : 0) + Number(b.dataset.delta));
    renderRatePreview();
    markDirty();
  });
  const tpl = $('ann-templates');
  ANN_TEMPLATES.forEach((t) => {
    const b = el('button', 'chip', t);
    b.type = 'button';
    b.addEventListener('click', () => { $('announcement').value = t; markDirty(); });
    tpl.appendChild(b);
  });
  const clear = el('button', 'chip', 'Kosongkan');
  clear.type = 'button';
  clear.addEventListener('click', () => { $('announcement').value = ''; markDirty(); });
  tpl.appendChild(clear);

  $('add-bank').addEventListener('click', () => {
    if (banks.length >= 8) { toast('Maksimal 8 rekening.'); return; }
    banks.push({ bank: '', number: '', name: '' });
    renderBanks();
    markDirty();
  });
  $('save-config').addEventListener('click', saveConfig);
  $('reset-config').addEventListener('click', () => { if (savedConfig) fillConfig(savedConfig); });
  $('tg-test').addEventListener('click', async () => {
    try {
      await api('/api/admin/telegram-test', { method: 'POST' });
      toast('Pesan tes terkirim ke Telegram ✓');
    } catch (e) {
      toast(e.message);
    }
  });

  const imgModal = $('img-modal');
  imgModal.querySelector('[data-close]').addEventListener('click', () => imgModal.close());
  imgModal.addEventListener('click', (e) => { if (e.target === imgModal) imgModal.close(); });
  $('logout-btn').addEventListener('click', () => {
    sessionStorage.removeItem(KEY);
    password = '';
    knownCodes = null;
    showLogin('');
  });

  const saved = sessionStorage.getItem(KEY);
  if (saved) {
    $('admin-password').value = saved;
    await login();
  }
});
