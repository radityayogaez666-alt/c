'use strict';
/**
 * Callaway server — tanpa dependensi (hanya modul bawaan Node.js 18+).
 * Jalankan:  node server.js     lalu buka http://localhost:3000
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const MOCK_ROBLOX = process.env.MOCK_ROBLOX === '1'; // untuk uji tanpa internet
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const TRUST_PROXY = process.env.TRUST_PROXY === '1'; // aktifkan jika di belakang Nginx/Caddy/Cloudflare

// Notifikasi Telegram (opsional)
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || '';
const TG_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

// CAPTCHA Cloudflare Turnstile (opsional): secret di env, site key di data/config.json
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || '';
const TURNSTILE_VERIFY_URL = process.env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

// ---------- Password admin ----------
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(6).toString('hex');
  console.log('\n[!] ADMIN_PASSWORD belum diatur. Password sementara untuk /admin.html:');
  console.log('    ' + ADMIN_PASSWORD);
  console.log('    Atur tetap dengan:  ADMIN_PASSWORD=passwordkuat node server.js\n');
}

// ---------- Konfigurasi (bisa diedit di data/config.json) ----------
const DEFAULT_CONFIG = {
  storeOpen: true,
  announcement: '',
  whatsapp: '6281234567890', // GANTI dengan nomor WhatsApp CS Anda
  orderExpiryMinutes: 30,
  packages: [
    { id: 'p80', robux: 80, price: 14500 },
    { id: 'p400', robux: 400, price: 68000 },
    { id: 'p800', robux: 800, price: 132000 },
    { id: 'p1700', robux: 1700, price: 275000 }
  ],
  customRate: 175,
  customStep: 100,
  customMin: 100,
  customMax: 50000,
  stockEnabled: false, // true = tampilkan stok & batasi pesanan sesuai stok
  stock: 0, // sisa stok Robux
  stockAutoDeduct: true, // kurangi stok otomatis saat pesanan masuk (dikembalikan jika dibatalkan/kedaluwarsa)
  stockUpdatedAt: 0,
  siteUrl: '', // contoh: https://tokokamu.com (dipakai untuk gambar pratinjau saat link dibagikan)
  turnstileSiteKey: '', // site key Cloudflare Turnstile (kosong = CAPTCHA mati)
  payment: {
    qrisImage: '/assets/qris-placeholder.svg', // GANTI dengan gambar QRIS asli Anda
    qrisNote: 'Scan QRIS lalu bayar tepat sesuai total.',
    banks: [
      { bank: 'BCA', number: '0000000000', name: 'GANTI NAMA PEMILIK REKENING' },
      { bank: 'BRI', number: '0000000000', name: 'GANTI NAMA PEMILIK REKENING' }
    ]
  }
};

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

ensureDataDir();
let config = { ...DEFAULT_CONFIG, ...loadJson(CONFIG_FILE, {}) };
config.payment = { ...DEFAULT_CONFIG.payment, ...(config.payment || {}) };
if (!fs.existsSync(CONFIG_FILE)) atomicWrite(CONFIG_FILE, JSON.stringify(config, null, 2));

let orders = loadJson(ORDERS_FILE, []);
const saveOrders = () => atomicWrite(ORDERS_FILE, JSON.stringify(orders, null, 2));
const saveConfig = () => atomicWrite(CONFIG_FILE, JSON.stringify(config, null, 2));

// ---------- Helper umum ----------
const STATUSES = ['pending', 'waiting_verification', 'processing', 'completed', 'cancelled', 'expired'];
const PAYMENTS = ['QRIS', 'Transfer Bank'];
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const MAX_RECIPIENTS = 5; // maksimal username per pesanan

// Nomor WhatsApp pembeli: simpan sebagai 628xxxxxxxxx
function normalizeWa(raw) {
  if (typeof raw !== 'string') return null;
  let d = raw.replace(/[\s\-().+]/g, '');
  if (!/^\d+$/.test(d)) return null;
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return /^628\d{7,12}$/.test(d) ? d : null;
}
function validEmail(v) {
  return typeof v === 'string' && v.length <= 100 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}

function validUsername(v) {
  return typeof v === 'string' && USERNAME_RE.test(v) && !v.startsWith('_') && !v.endsWith('_');
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req, limit = 10 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Data terlalu besar'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(Object.assign(new Error('JSON tidak valid'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Pembatas laju sederhana (per IP, di memori)
const buckets = new Map();
function rateLimit(ip, key, max, windowMs) {
  const k = key + '|' + ip;
  const now = Date.now();
  const b = buckets.get(k);
  if (!b || now > b.reset) {
    buckets.set(k, { count: 1, reset: now + windowMs });
    return true;
  }
  b.count += 1;
  return b.count <= max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k);
}, 60 * 1000).unref();

function isAdmin(req) {
  const given = String(req.headers['x-admin-password'] || '');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

const TURNSTILE_ENABLED = Boolean(TURNSTILE_SECRET && config.turnstileSiteKey);

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------- Telegram ----------
async function notifyTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT) return { ok: false, error: 'Telegram belum dikonfigurasi (TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID).' };
  try {
    const r = await fetch(`${TG_BASE}/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text }),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) {
      console.error('Telegram gagal: HTTP ' + r.status);
      return { ok: false, error: 'Telegram menolak pesan (HTTP ' + r.status + '). Periksa token dan chat id.' };
    }
    return { ok: true };
  } catch (e) {
    console.error('Telegram gagal:', e.message);
    return { ok: false, error: 'Tidak bisa menghubungi Telegram.' };
  }
}

// ---------- CAPTCHA ----------
async function verifyTurnstile(token) {
  if (!TURNSTILE_ENABLED) return true;
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  const r = await fetch(TURNSTILE_VERIFY_URL, {
    method: 'POST',
    body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: token }),
    signal: AbortSignal.timeout(8000)
  });
  const data = await r.json();
  return data.success === true;
}

// ---------- Upload gambar (bukti bayar / bukti kirim) ----------
const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const UPLOAD_NAME_RE = /^[a-f0-9]{32}\.(jpg|png|webp)$/;

function parseImage(dataUrl) {
  if (typeof dataUrl !== 'string') return { error: 'Gambar tidak ditemukan.' };
  const m = dataUrl.match(/^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return { error: 'Format gambar harus JPG, PNG, atau WebP.' };
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > MAX_IMAGE_BYTES) return { error: 'Ukuran gambar maksimal 1,5 MB.' };
  let ext = null;
  if (buf.length > 12 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = 'jpg';
  else if (buf.length > 12 && buf.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) ext = 'png';
  else if (buf.length > 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') ext = 'webp';
  if (!ext) return { error: 'File bukan gambar yang valid.' };
  return { buf, ext };
}

function saveUpload(buf, ext) {
  const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UPLOADS_DIR, name), buf);
  return name;
}

function removeUpload(name) {
  if (typeof name === 'string' && UPLOAD_NAME_RE.test(name)) {
    try { fs.unlinkSync(path.join(UPLOADS_DIR, name)); } catch (e) { /* sudah tidak ada */ }
  }
}

function sendUpload(res, name) {
  fs.readFile(path.join(UPLOADS_DIR, name), (err, data) => {
    if (err) return sendJson(res, 404, { error: 'File tidak ditemukan.' });
    const types = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
    res.writeHead(200, {
      'Content-Type': types[name.split('.').pop()],
      'Cache-Control': 'private, max-age=3600',
      'Content-Disposition': 'inline'
    });
    res.end(data);
  });
}

const rupiah = (n) => 'Rp ' + Math.round(n).toLocaleString('id-ID');

// ---------- Roblox ----------
const robloxCache = new Map(); // username(lowercase) -> {at, value}

async function lookupRoblox(username) {
  if (MOCK_ROBLOX) {
    if (username.toLowerCase().startsWith('salah')) return null;
    return { id: 1, name: username, avatarUrl: null };
  }

  const key = username.toLowerCase();
  const cached = robloxCache.get(key);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.value;

  const r = await fetch('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: true }),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error('Roblox users API ' + r.status);
  const user = ((await r.json()).data || [])[0];

  let value = null;
  if (user) {
    let avatarUrl = null;
    try {
      const t = await fetch(
        `https://thumbnails.roblox.com/v1/users/avatar-headshot?size=150x150&format=Png&isCircular=false&userIds=${user.id}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (t.ok) avatarUrl = (((await t.json()).data || [])[0] || {}).imageUrl || null;
    } catch (e) {
      /* avatar opsional */
    }
    value = { id: user.id, name: user.name, avatarUrl };
  }
  robloxCache.set(key, { at: Date.now(), value });
  return value;
}

// ---------- Pesanan ----------
function newOrderCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[crypto.randomInt(chars.length)];
  return 'CALL-' + s;
}

// Stok Robux berkurang otomatis begitu pesanan masuk, dan dikembalikan
// jika pesanan dibatalkan / kedaluwarsa. Mengembalikan true jika stok berubah.
function syncOrderStock(order) {
  if (!config.stockEnabled || !config.stockAutoDeduct) return false;
  const active = order.status !== 'cancelled' && order.status !== 'expired';
  if (active && !order.stockDeducted) {
    config.stock = Math.max(0, config.stock - order.robux);
    order.stockDeducted = true;
  } else if (!active && order.stockDeducted) {
    config.stock += order.robux;
    order.stockDeducted = false;
  } else {
    return false;
  }
  config.stockUpdatedAt = Date.now();
  saveConfig();
  if (active && config.stock < config.customMin) {
    notifyTelegram(`⚠️ Stok Robux ${config.stock === 0 ? 'HABIS' : 'hampir habis'} (sisa ${config.stock}). Update stok di admin.`);
  }
  return true;
}

function applyExpiry(order) {
  if (order.status === 'pending' && Date.now() > order.expiresAt) {
    order.status = 'expired';
    order.updatedAt = Date.now();
    syncOrderStock(order); // kembalikan stok pesanan yang tidak dibayar
    saveOrders();
  }
  return order;
}

// Daftar penerima pesanan (pesanan lama hanya punya satu username)
function orderItems(o) {
  return Array.isArray(o.items) && o.items.length ? o.items : [{ username: o.username, robux: o.robux, total: o.total }];
}
const orderNames = (o) => orderItems(o).map((i) => '@' + i.username).join(', ');

function publicOrder(o) {
  return {
    code: o.code,
    username: o.username,
    items: orderItems(o).map((i) => ({ username: i.username, robux: i.robux, total: i.total })),
    robux: o.robux,
    isCustom: o.isCustom,
    total: o.total,
    payment: o.payment,
    status: o.status,
    createdAt: o.createdAt,
    expiresAt: o.expiresAt,
    updatedAt: o.updatedAt,
    hasPaymentProof: Boolean(o.proofFile),
    deliveryProof: o.deliveryProofFile ? '/api/delivery-proof/' + o.deliveryProofFile : null
  };
}

function stockError(robux) {
  if (!config.stockEnabled) return null;
  if (config.stock < config.customMin) return 'Stok Robux sedang habis. Silakan cek lagi nanti.';
  if (robux > config.stock) return `Stok Robux tersisa ${config.stock.toLocaleString('id-ID')}. Kurangi jumlah pesanan.`;
  return null;
}

function priceFor(body) {
  if (body.customRobux !== undefined && body.customRobux !== null && body.customRobux !== '') {
    const n = Number(body.customRobux);
    if (!Number.isInteger(n)) return { error: 'Jumlah Robux kustom harus angka bulat.' };
    if (n < config.customMin || n > config.customMax)
      return { error: `Jumlah kustom harus antara ${config.customMin} dan ${config.customMax} Robux.` };
    if (n % config.customStep !== 0) return { error: `Jumlah kustom harus kelipatan ${config.customStep}.` };
    return { robux: n, total: n * config.customRate, isCustom: true };
  }
  const pkg = config.packages.find((p) => p.id === body.packageId);
  if (!pkg) return { error: 'Paket tidak ditemukan.' };
  return { robux: pkg.robux, total: pkg.price, isCustom: false };
}

// ---------- Router API ----------
async function handleApi(req, res, url) {
  const ip = clientIp(req);
  const p = url.pathname;
  const m = req.method;

  // Konfigurasi publik
  if (p === '/api/config' && m === 'GET') {
    return sendJson(res, 200, {
      storeOpen: config.storeOpen,
      announcement: config.announcement,
      whatsapp: config.whatsapp,
      orderExpiryMinutes: config.orderExpiryMinutes,
      packages: config.packages,
      customRate: config.customRate,
      customStep: config.customStep,
      customMin: config.customMin,
      customMax: config.customMax,
      maxRecipients: MAX_RECIPIENTS,
      stockEnabled: config.stockEnabled,
      stock: config.stock,
      stockUpdatedAt: config.stockUpdatedAt,
      payment: config.payment,
      turnstileSiteKey: TURNSTILE_ENABLED ? config.turnstileSiteKey : ''
    });
  }

  // Cek akun Roblox (dilakukan di server, jadi tidak kena masalah CORS)
  if (p === '/api/roblox/user' && m === 'GET') {
    if (!rateLimit(ip, 'roblox', 30, 60 * 1000)) return sendJson(res, 429, { error: 'Terlalu banyak permintaan. Coba lagi sebentar.' });
    const username = (url.searchParams.get('username') || '').trim();
    if (!validUsername(username)) return sendJson(res, 200, { found: false });
    try {
      const user = await lookupRoblox(username);
      return sendJson(res, 200, user ? { found: true, ...user } : { found: false });
    } catch (e) {
      return sendJson(res, 502, { error: 'Tidak bisa menghubungi Roblox saat ini.' });
    }
  }

  // Buat pesanan
  if (p === '/api/orders' && m === 'POST') {
    if (!rateLimit(ip, 'order', 8, 10 * 60 * 1000)) return sendJson(res, 429, { error: 'Terlalu banyak pesanan. Coba lagi beberapa menit lagi.' });
    if (!config.storeOpen) return sendJson(res, 403, { error: 'Toko sedang tutup. Silakan kembali lagi nanti.' });

    const body = await readBody(req);

    try {
      if (!(await verifyTurnstile(body.captchaToken))) {
        return sendJson(res, 400, { error: 'Verifikasi keamanan gagal. Muat ulang halaman lalu coba lagi.' });
      }
    } catch (e) {
      return sendJson(res, 502, { error: 'Tidak bisa memverifikasi keamanan saat ini. Coba lagi.' });
    }

    // Daftar penerima: { recipients: [{ username, robux }] } (format lama { username, customRobux } tetap diterima)
    let recipients = body.recipients;
    if (recipients === undefined && body.username !== undefined) recipients = [{ username: body.username, robux: body.customRobux }];
    if (!Array.isArray(recipients) || recipients.length < 1) return sendJson(res, 400, { error: 'Isi minimal satu username Roblox.' });
    if (recipients.length > MAX_RECIPIENTS) return sendJson(res, 400, { error: `Maksimal ${MAX_RECIPIENTS} username per pesanan.` });

    const seen = new Set();
    const lines = [];
    for (const r of recipients) {
      const uname = r && typeof r.username === 'string' ? r.username.trim() : '';
      if (!validUsername(uname)) return sendJson(res, 400, { error: `Username Roblox "${String(uname).slice(0, 25)}" tidak valid.` });
      if (seen.has(uname.toLowerCase())) return sendJson(res, 400, { error: `Username "${uname}" diisi lebih dari sekali.` });
      seen.add(uname.toLowerCase());
      const pr = priceFor({ customRobux: r.robux });
      if (pr.error) return sendJson(res, 400, { error: `@${uname}: ${pr.error}` });
      lines.push({ uname, price: pr });
    }
    if (!PAYMENTS.includes(body.payment)) return sendJson(res, 400, { error: 'Metode bayar tidak valid.' });

    const buyerWa = normalizeWa(body.whatsapp);
    if (!buyerWa) return sendJson(res, 400, { error: 'Nomor WhatsApp wajib diisi dengan benar. Contoh: 081234567890' });
    const emailRaw = typeof body.email === 'string' ? body.email.trim() : '';
    if (emailRaw && !validEmail(emailRaw)) return sendJson(res, 400, { error: 'Format email tidak valid.' });

    const totalRobux = lines.reduce((a, l) => a + l.price.robux, 0);
    const totalPrice = lines.reduce((a, l) => a + l.price.total, 0);
    const stockErr = stockError(totalRobux);
    if (stockErr) return sendJson(res, 400, { error: stockErr });

    const items = [];
    try {
      const users = await Promise.all(lines.map((l) => lookupRoblox(l.uname)));
      for (let i = 0; i < lines.length; i++) {
        if (!users[i]) return sendJson(res, 400, { error: `Username Roblox "${lines[i].uname}" tidak ditemukan.` });
        items.push({ username: users[i].name, robloxId: users[i].id, robux: lines[i].price.robux, total: lines[i].price.total });
      }
    } catch (e) {
      return sendJson(res, 502, { error: 'Tidak bisa memverifikasi akun Roblox saat ini. Coba lagi.' });
    }

    // cek stok sekali lagi (stok bisa berubah selama cek akun Roblox)
    const stockErr2 = stockError(totalRobux);
    if (stockErr2) return sendJson(res, 400, { error: stockErr2 });

    const now = Date.now();
    const order = {
      code: newOrderCode(),
      username: items.map((i) => i.username).join(', '),
      robloxId: items[0].robloxId,
      items,
      buyerWhatsapp: buyerWa,
      buyerEmail: emailRaw || null,
      robux: totalRobux,
      isCustom: true,
      total: totalPrice,
      payment: body.payment,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + config.orderExpiryMinutes * 60 * 1000
    };
    orders.push(order);
    syncOrderStock(order); // stok langsung berkurang saat pesanan masuk
    saveOrders();
    notifyTelegram(`🛒 Pesanan baru ${order.code}\n${items.length > 1 ? items.map((i) => `@${i.username} • ${i.robux} Robux`).join('\n') + `\nTotal ${totalRobux} Robux (${items.length} akun)` : `@${items[0].username} • ${totalRobux} Robux`}\n${rupiah(order.total)} • ${order.payment}\n📱 wa.me/${order.buyerWhatsapp}${order.buyerEmail ? '\n✉️ ' + order.buyerEmail : ''}`);
    return sendJson(res, 201, publicOrder(order));
  }

  // Bukti kirim Robux (publik, nama file acak & hanya milik pesanan yang punya bukti)
  const dp = p.match(/^\/api\/delivery-proof\/([a-f0-9]{32}\.(?:jpg|png|webp))$/);
  if (dp && m === 'GET') {
    if (!orders.some((o) => o.deliveryProofFile === dp[1])) return sendJson(res, 404, { error: 'File tidak ditemukan.' });
    return sendUpload(res, dp[1]);
  }

  // Lihat status / tandai sudah bayar / unggah bukti bayar
  const orderMatch = p.match(/^\/api\/orders\/((?:CALL|CAG|ORD)-[A-Z0-9]{8})(\/paid|\/proof)?$/);
  if (orderMatch) {
    if (!rateLimit(ip, 'orderlookup', 60, 60 * 1000)) return sendJson(res, 429, { error: 'Terlalu banyak permintaan.' });
    const order = orders.find((o) => o.code === orderMatch[1]);
    if (!order) return sendJson(res, 404, { error: 'Pesanan tidak ditemukan.' });
    applyExpiry(order);
    const action = orderMatch[2];

    if (!action && m === 'GET') return sendJson(res, 200, publicOrder(order));

    if (action === '/paid' && m === 'POST') {
      if (order.status === 'expired') return sendJson(res, 409, { error: 'Pesanan sudah kedaluwarsa. Silakan buat pesanan baru.' });
      if (order.status === 'pending') {
        order.status = 'waiting_verification';
        order.paidAt = Date.now();
        order.updatedAt = Date.now();
        saveOrders();
        notifyTelegram(`💰 ${order.code} ditandai sudah dibayar\n${orderNames(order)} • ${order.robux} Robux • ${rupiah(order.total)} • ${order.payment}\nSilakan cek mutasi lalu proses di panel admin.`);
      }
      return sendJson(res, 200, publicOrder(order));
    }

    if (action === '/proof' && m === 'POST') {
      if (!rateLimit(ip, 'proof', 10, 10 * 60 * 1000)) return sendJson(res, 429, { error: 'Terlalu banyak unggahan. Coba lagi nanti.' });
      if (order.status !== 'pending' && order.status !== 'waiting_verification') {
        return sendJson(res, 409, { error: 'Bukti bayar tidak bisa diunggah untuk status pesanan ini.' });
      }
      const body = await readBody(req, 3 * 1024 * 1024);
      const img = parseImage(body.image);
      if (img.error) return sendJson(res, 400, { error: img.error });
      removeUpload(order.proofFile);
      order.proofFile = saveUpload(img.buf, img.ext);
      order.updatedAt = Date.now();
      saveOrders();
      notifyTelegram(`🧾 Bukti bayar masuk untuk ${order.code}\n${orderNames(order)} • ${rupiah(order.total)} • ${order.payment}\nLihat di panel admin.`);
      return sendJson(res, 200, publicOrder(order));
    }
  }

  // ----- Admin -----
  if (p.startsWith('/api/admin/')) {
    if (!rateLimit(ip, 'admin', 60, 60 * 1000)) return sendJson(res, 429, { error: 'Terlalu banyak permintaan.' });
    if (!isAdmin(req)) {
      rateLimit(ip, 'adminfail', 1000, 60 * 1000);
      return sendJson(res, 401, { error: 'Password admin salah.' });
    }

    if (p === '/api/admin/orders' && m === 'GET') {
      orders.forEach(applyExpiry);
      const list = [...orders].sort((a, b) => b.createdAt - a.createdAt).slice(0, 300);
      return sendJson(res, 200, { orders: list.map((o) => ({ ...publicOrder(o), robloxId: o.robloxId, buyerWhatsapp: o.buyerWhatsapp || null, buyerEmail: o.buyerEmail || null, paidAt: o.paidAt || null, proofFile: o.proofFile || null, deliveryProofFile: o.deliveryProofFile || null })) });
    }

    const adm = p.match(/^\/api\/admin\/orders\/((?:CALL|CAG|ORD)-[A-Z0-9]{8})$/);
    if (adm && m === 'PATCH') {
      const body = await readBody(req);
      const order = orders.find((o) => o.code === adm[1]);
      if (!order) return sendJson(res, 404, { error: 'Pesanan tidak ditemukan.' });
      if (!STATUSES.includes(body.status)) return sendJson(res, 400, { error: 'Status tidak valid.' });
      order.status = body.status;
      order.updatedAt = Date.now();
      syncOrderStock(order); // batal/kedaluwarsa -> stok kembali; aktif lagi -> stok dipotong
      saveOrders();
      return sendJson(res, 200, publicOrder(order));
    }

    if (p === '/api/admin/config' && m === 'GET') {
      return sendJson(res, 200, {
        storeOpen: config.storeOpen,
        announcement: config.announcement,
        whatsapp: config.whatsapp,
        orderExpiryMinutes: config.orderExpiryMinutes,
        customRate: config.customRate,
        customStep: config.customStep,
        customMin: config.customMin,
        customMax: config.customMax,
        stockEnabled: config.stockEnabled,
        stock: config.stock,
        stockAutoDeduct: config.stockAutoDeduct,
        stockUpdatedAt: config.stockUpdatedAt,
        payment: config.payment,
        telegramActive: Boolean(TG_TOKEN && TG_CHAT),
        captchaActive: TURNSTILE_ENABLED
      });
    }

    if (p === '/api/admin/config' && m === 'PATCH') {
      const body = await readBody(req, 20 * 1024);
      const bad = (msg) => sendJson(res, 400, { error: msg });
      const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
      const next = {};

      if (body.announcement !== undefined) {
        if (typeof body.announcement !== 'string') return bad('Pengumuman tidak valid.');
        next.announcement = body.announcement.trim().slice(0, 300);
      }
      if (body.storeOpen !== undefined) {
        if (typeof body.storeOpen !== 'boolean') return bad('Status toko tidak valid.');
        next.storeOpen = body.storeOpen;
      }
      if (body.customRate !== undefined) {
        if (!intIn(body.customRate, 1, 1000000)) return bad('Rate harus angka bulat 1 - 1.000.000 (Rp per Robux).');
        next.customRate = body.customRate;
      }
      if (body.customStep !== undefined) {
        if (!intIn(body.customStep, 1, 100000)) return bad('Kelipatan harus angka bulat 1 - 100.000.');
        next.customStep = body.customStep;
      }
      if (body.customMin !== undefined) {
        if (!intIn(body.customMin, 1, 10000000)) return bad('Minimal Robux tidak valid.');
        next.customMin = body.customMin;
      }
      if (body.customMax !== undefined) {
        if (!intIn(body.customMax, 1, 10000000)) return bad('Maksimal Robux tidak valid.');
        next.customMax = body.customMax;
      }
      const min = next.customMin !== undefined ? next.customMin : config.customMin;
      const max = next.customMax !== undefined ? next.customMax : config.customMax;
      if (min > max) return bad('Minimal Robux tidak boleh lebih besar dari maksimal.');
      if (body.stockEnabled !== undefined) {
        if (typeof body.stockEnabled !== 'boolean') return bad('Pengaturan stok tidak valid.');
        next.stockEnabled = body.stockEnabled;
      }
      if (body.stockAutoDeduct !== undefined) {
        if (typeof body.stockAutoDeduct !== 'boolean') return bad('Pengaturan stok otomatis tidak valid.');
        next.stockAutoDeduct = body.stockAutoDeduct;
      }
      if (body.stock !== undefined) {
        if (!intIn(body.stock, 0, 1000000000)) return bad('Stok harus angka bulat 0 atau lebih.');
        next.stock = body.stock;
        if (body.stock !== config.stock) next.stockUpdatedAt = Date.now();
      }
      if (body.orderExpiryMinutes !== undefined) {
        if (!intIn(body.orderExpiryMinutes, 5, 1440)) return bad('Batas waktu bayar harus 5 - 1440 menit.');
        next.orderExpiryMinutes = body.orderExpiryMinutes;
      }
      if (body.whatsapp !== undefined) {
        const wa = String(body.whatsapp).replace(/\D/g, '');
        if (!/^[1-9]\d{7,14}$/.test(wa)) return bad('Nomor WhatsApp harus format 62812... (tanpa + atau 0 di depan).');
        next.whatsapp = wa;
      }
      if (body.payment !== undefined) {
        const pay = body.payment;
        if (!pay || typeof pay !== 'object') return bad('Data pembayaran tidak valid.');
        const out = { ...config.payment };
        if (pay.qrisNote !== undefined) {
          if (typeof pay.qrisNote !== 'string') return bad('Catatan QRIS tidak valid.');
          out.qrisNote = pay.qrisNote.trim().slice(0, 200);
        }
        if (pay.banks !== undefined) {
          if (!Array.isArray(pay.banks) || pay.banks.length > 8) return bad('Maksimal 8 rekening bank.');
          const banks = [];
          for (const b of pay.banks) {
            const bank = String((b && b.bank) || '').trim().slice(0, 20);
            const number = String((b && b.number) || '').trim().slice(0, 40);
            const name = String((b && b.name) || '').trim().slice(0, 60);
            if (!bank || !number || !name) return bad('Setiap rekening wajib punya bank, nomor, dan nama pemilik.');
            banks.push({ bank, number, name });
          }
          out.banks = banks;
        }
        next.payment = out;
      }

      Object.assign(config, next);
      saveConfig();
      return sendJson(res, 200, { ok: true, saved: Object.keys(next) });
    }

    // Unggah / hapus bukti kirim Robux
    const adp = p.match(/^\/api\/admin\/orders\/((?:CALL|CAG|ORD)-[A-Z0-9]{8})\/delivery-proof$/);
    if (adp && (m === 'POST' || m === 'DELETE')) {
      const order = orders.find((o) => o.code === adp[1]);
      if (!order) return sendJson(res, 404, { error: 'Pesanan tidak ditemukan.' });
      if (m === 'DELETE') {
        removeUpload(order.deliveryProofFile);
        order.deliveryProofFile = null;
      } else {
        const body = await readBody(req, 3 * 1024 * 1024);
        const img = parseImage(body.image);
        if (img.error) return sendJson(res, 400, { error: img.error });
        removeUpload(order.deliveryProofFile);
        order.deliveryProofFile = saveUpload(img.buf, img.ext);
      }
      order.updatedAt = Date.now();
      saveOrders();
      return sendJson(res, 200, publicOrder(order));
    }

    // Lihat gambar bukti (bayar atau kirim) sebagai admin
    const ap = p.match(/^\/api\/admin\/proof\/([a-f0-9]{32}\.(?:jpg|png|webp))$/);
    if (ap && m === 'GET') {
      if (!orders.some((o) => o.proofFile === ap[1] || o.deliveryProofFile === ap[1])) return sendJson(res, 404, { error: 'File tidak ditemukan.' });
      return sendUpload(res, ap[1]);
    }

    // Tes notifikasi Telegram
    if (p === '/api/admin/telegram-test' && m === 'POST') {
      const r = await notifyTelegram('✅ Tes notifikasi Callaway berhasil.');
      return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { error: r.error });
    }
  }

  return sendJson(res, 404, { error: 'Endpoint tidak ditemukan.' });
}

// ---------- File statis ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

// URL situs untuk meta OG: pakai config.siteUrl; jika kosong, turunkan dari header Host (dibersihkan)
function siteUrlFor(req) {
  if (config.siteUrl && /^https?:\/\/[A-Za-z0-9.:-]+$/.test(config.siteUrl.replace(/\/+$/, ''))) return config.siteUrl.replace(/\/+$/, '');
  const host = String(req.headers.host || '');
  if (!/^[A-Za-z0-9.:-]{1,100}$/.test(host)) return '';
  const proto = TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return `${proto}://${host}`;
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    return res.end();
  }
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch (e) {
    res.writeHead(400);
    return res.end();
  }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 — Halaman tidak ditemukan');
    }
    if (path.basename(file) === 'index.html') data = Buffer.from(data.toString('utf8').split('__SITE_URL__').join(siteUrlFor(req)));
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

// ---------- Server ----------
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  const cf = TURNSTILE_ENABLED ? ' https://challenges.cloudflare.com' : '';
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self'${cf}; style-src 'self' https://fonts.googleapis.com; ` +
      `font-src https://fonts.gstatic.com; img-src 'self' https://*.rbxcdn.com data: blob:; connect-src 'self'; ` +
      `frame-src${cf || " 'none'"}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
  );

  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Terjadi kesalahan pada server.' : err.message });
  }
});

setInterval(() => { try { orders.forEach(applyExpiry); } catch (e) { console.error(e); } }, 30 * 1000).unref();

server.listen(PORT, () => {
  console.log(`Callaway berjalan di http://localhost:${PORT}`);
  console.log(`Panel admin:        http://localhost:${PORT}/admin.html`);
  console.log('Telegram: ' + (TG_TOKEN && TG_CHAT ? 'aktif' : 'nonaktif') + ' | CAPTCHA: ' + (TURNSTILE_ENABLED ? 'aktif' : 'nonaktif'));
  if (MOCK_ROBLOX) console.log('[MODE UJI] Cek akun Roblox disimulasikan (username berawalan "salah" dianggap tidak ada).');
});
