// MenuFlixx — servidor (Node.js + Express + SQLite via node:sqlite, sem build step)
// Multi-tenant: cada restaurante tem owner (email+senha), PIN da equipe e
// dados isolados por restaurant_id em TODAS as consultas.
// Sem senhas padrão no código: admin e demo são criados a partir de variáveis
// de ambiente (ver seed.js e README.md).
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
// Onde fica o banco SQLite.
// Ordem de prioridade:
//   1. DB_PATH (definido manualmente — ex.: /data/menuflixx.db no Railway)
//   2. RAILWAY_VOLUME_MOUNT_PATH (o Railway injeta essa variável sozinho
//      quando um volume é anexado ao serviço — ex.: /data)
//   3. menuflixx.db ao lado do server.js (desenvolvimento local)
// O volume do Railway NÃO é criado por código nem por railway.json:
// ele é anexado no painel do Railway (ver README, "Banco em produção").
// Sem volume, o arquivo vive no container efêmero e some a cada redeploy.
function resolveDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) return path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'menuflixx.db');
  return path.join(__dirname, 'menuflixx.db');
}
const DB_PATH = resolveDbPath();
// Cria o diretório do banco se não existir (ex.: /data no primeiro boot
// com o volume montado, ou /tmp/... nos testes). Sem isso, o
// DatabaseSync quebra com "unable to open database file" no volume vazio.
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
if (DB_PATH.startsWith('/data/') && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  console.log('[menuflixx] AVISO: DB_PATH aponta para /data, mas nenhum volume do Railway está montado (RAILWAY_VOLUME_MOUNT_PATH ausente). O servidor vai subir, mas os dados serão perdidos no próximo redeploy. Anexe o volume no painel do Railway.');
}
console.log(`[menuflixx] Banco SQLite: ${DB_PATH}`);
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) console.log('[menuflixx] SESSION_SECRET não definido — gerado um temporário para esta execução. Defina um fixo em produção.');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS restaurants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  logo_url TEXT DEFAULT '', color_primary TEXT DEFAULT '#1f6f5c',
  color_accent TEXT DEFAULT '#c4a35a', staff_pin_hash TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'mesa',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS dishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT DEFAULT '', price_cents INTEGER NOT NULL DEFAULT 0,
  photo_url TEXT DEFAULT '', video_url TEXT DEFAULT '', category TEXT DEFAULT 'Pratos',
  active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tables_tbl (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  label TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  table_label TEXT NOT NULL DEFAULT 'Mesa 01',
  type TEXT NOT NULL DEFAULT 'order',
  items_json TEXT NOT NULL DEFAULT '[]', total_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  customer_name TEXT DEFAULT '', customer_phone TEXT DEFAULT '',
  customer_address TEXT DEFAULT '', payment_method TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER, restaurant_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'owner', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
// Migrações leves (bancos antigos não têm estas colunas):
for (const [table, col, def] of [
  ['restaurants', 'mode', "TEXT NOT NULL DEFAULT 'mesa'"],
  ['orders', 'customer_name', 'TEXT DEFAULT \'\''],
  ['orders', 'customer_phone', 'TEXT DEFAULT \'\''],
  ['orders', 'customer_address', 'TEXT DEFAULT \'\''],
  ['orders', 'payment_method', 'TEXT DEFAULT \'\''],
]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

const app = express();
app.use(express.json({ limit: '1mb' }));

// ---------- manifests PWA por restaurante ----------
// Cada restaurante tem o seu próprio app, separado:
//   (1) App geral do dono: /manifest.json (estático, start_url /dashboard.html)
//   (2) Cardápio do cliente: /manifest/<slug>.json (também /manifest-<slug>.json)
//       start_url /cardapio.html?r=<slug> (mesa=01 quando o restaurante é modo mesa)
//   (3) Painel da equipe: /manifest/<slug>/panel.json (também /manifest-panel-<slug>.json)
//       start_url /painel.html?r=<slug>
// O manifest é montado a partir do restaurante no banco, por isso o ícone,
// o nome e as cores são os daquele restaurante — nada misturado. Um
// restaurante nunca abre o cardápio ou o painel de outro: o start_url
// carrega o slug, e todas as consultas de pedidos/cardápio são filtradas
// por restaurant_id (ver rotas /api/public/r/:slug e /api/staff).
// Se o slug não existir, devolve 404 — nunca o manifest de outro restaurante.
function restaurantIcons(slug) {
  const icons = [];
  for (const size of [192, 512]) {
    const file = path.join(__dirname, 'public', 'assets', `icon-${slug}-${size}.png`);
    if (fs.existsSync(file)) {
      icons.push({ src: `/assets/icon-${slug}-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: size === 512 ? 'any maskable' : 'any' });
    }
  }
  if (!icons.length) {
    icons.push({ src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' });
    icons.push({ src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' });
  }
  return icons;
}
function restaurantManifest(slug, kind) {
  const r = db.prepare('SELECT slug, name, color_primary, color_accent, mode FROM restaurants WHERE slug = ?').get(slug);
  if (!r) return null;
  const color = r.color_primary || '#0d0b09';
  const base = {
    lang: 'pt-BR',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: color,
    theme_color: color,
    icons: restaurantIcons(r.slug),
  };
  if (kind === 'panel') {
    return { ...base, name: `Painel — ${r.name}`, short_name: `${r.name} Painel`.slice(0, 24), description: `Painel da equipe do ${r.name}: pedidos, chamar garçom e pedir a conta.`, start_url: `/painel.html?r=${r.slug}` };
  }
  const start = r.mode === 'mesa' ? `/cardapio.html?r=${r.slug}&mesa=01` : `/cardapio.html?r=${r.slug}`;
  return { ...base, name: `${r.name} — Cardápio`, short_name: r.name.slice(0, 24), description: `Cardápio em vídeo do ${r.name}.`, start_url: start };
}
function sendManifest(res, slug, kind) {
  const m = restaurantManifest(slug, kind);
  if (!m) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  res.type('application/manifest+json').json(m);
}
app.get('/manifest/:slug.json', (req, res) => sendManifest(res, req.params.slug, 'menu'));
app.get('/manifest/:slug/panel.json', (req, res) => sendManifest(res, req.params.slug, 'panel'));
// Atenção à ordem: o alias do painel vem antes do alias do cardápio,
// senão /manifest-:slug.json casa com "panel-nobre-smash" e dá 404.
app.get('/manifest-panel-:slug.json', (req, res) => sendManifest(res, req.params.slug, 'panel'));
app.get('/manifest-:slug.json', (req, res) => sendManifest(res, req.params.slug, 'menu'));

app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------
function slugify(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'restaurante';
}
function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return data + '.' + sig;
}
function verifyToken(token) {
  try {
    const [data, sig] = String(token || '').split('.');
    if (!data || !sig) return null;
    const expect = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch { return null; }
}
function authOwner(req, res, next) {
  const p = verifyToken((req.headers.authorization || '').replace(/^Bearer /i, ''));
  if (!p || p.kind !== 'owner' || !p.user_id) return res.status(401).json({ error: 'Login necessário.' });
  req.user = p; next();
}
function authStaffOrOwner(req, res, next) {
  const p = verifyToken((req.headers.authorization || '').replace(/^Bearer /i, ''));
  if (!p || !p.restaurant_id) return res.status(401).json({ error: 'Acesso da equipe: senha necessária ou incorreta.' });
  req.staff = p; next();
}
// Dono do restaurante OU equipe (com token válido) — e SEMPRE do mesmo restaurant_id.
function checkRestaurantAccess(req, restaurantId) {
  if (req.user) {
    const r = db.prepare('SELECT id FROM restaurants WHERE id=? AND owner_user_id=?').get(restaurantId, req.user.user_id);
    return !!r;
  }
  if (req.staff) return Number(req.staff.restaurant_id) === Number(restaurantId);
  return false;
}
function publicRestaurant(slug) {
  return db.prepare('SELECT id, slug, name, logo_url, color_primary, color_accent, mode, created_at FROM restaurants WHERE slug=?').get(slug);
}
function dishRow(r) { return { id: r.id, restaurant_id: r.restaurant_id, name: r.name, description: r.description, price_cents: r.price_cents, photo_url: r.photo_url, video_url: r.video_url, category: r.category, active: !!r.active, sort_order: r.sort_order }; }

// ---------- auth: dono do restaurante ----------
app.post('/api/auth/signup', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !String(password || '').length >= 8) return res.status(400).json({ error: 'Informe e-mail e senha com no mínimo 8 caracteres.' });
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
  const exists = db.prepare('SELECT id FROM users WHERE email=?').get(email.toLowerCase());
  if (exists) return res.status(409).json({ error: 'Este e-mail já tem conta. Faça login.' });
  const role = (process.env.ADMIN_EMAIL && email.toLowerCase() === process.env.ADMIN_EMAIL.toLowerCase()) ? 'admin' : 'owner';
  const hash = bcrypt.hashSync(password, 10);
  const info = db.prepare('INSERT INTO users (email, password_hash, role) VALUES (?,?,?)').run(email.toLowerCase(), hash, role);
  const token = signToken({ kind: 'owner', user_id: Number(info.lastInsertRowid), role });
  res.json({ token, user: { id: Number(info.lastInsertRowid), email: email.toLowerCase(), role } });
});
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').toLowerCase());
  if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  const token = signToken({ kind: 'owner', user_id: u.id, role: u.role });
  res.json({ token, user: { id: u.id, email: u.email, role: u.role } });
});
app.get('/api/auth/me', authOwner, (req, res) => {
  const u = db.prepare('SELECT id, email, role FROM users WHERE id=?').get(req.user.user_id);
  res.json({ user: u });
});

// ---------- restaurantes (dono) ----------
app.post('/api/restaurants', authOwner, (req, res) => {
  const { name, slug, staff_pin, color_primary, color_accent, logo_url, mode } = req.body || {};
  if (!name || !/^\d{4,}$/.test(String(staff_pin || ''))) return res.status(400).json({ error: 'Informe o nome do restaurante e um PIN da equipe com no mínimo 4 dígitos.' });
  const s = slugify(slug || name);
  const m = mode === 'delivery' ? 'delivery' : 'mesa';
  if (db.prepare('SELECT id FROM restaurants WHERE slug=?').get(s)) return res.status(409).json({ error: 'Este endereço (slug) já está em uso. Escolha outro.' });
  const info = db.prepare('INSERT INTO restaurants (owner_user_id, slug, name, logo_url, color_primary, color_accent, staff_pin_hash, mode) VALUES (?,?,?,?,?,?,?,?)')
    .run(req.user.user_id, s, name, logo_url || '', color_primary || '#1f6f5c', color_accent || '#c4a35a', bcrypt.hashSync(String(staff_pin), 10), m);
  const id = Number(info.lastInsertRowid);
  // Delivery não tem mesas; restaurante com mesas cria Mesas 01–05.
  if (m === 'mesa') for (let i = 1; i <= 5; i++) db.prepare('INSERT INTO tables_tbl (restaurant_id, label) VALUES (?,?)').run(id, 'Mesa ' + String(i).padStart(2, '0'));
  res.json({ restaurant: { id, slug: s, name, mode: m } });
});
app.get('/api/restaurants/mine', authOwner, (req, res) => {
  const rows = db.prepare('SELECT id, slug, name, logo_url, color_primary, color_accent, mode, created_at FROM restaurants WHERE owner_user_id=? ORDER BY id').all(req.user.user_id);
  res.json({ restaurants: rows });
});
app.put('/api/restaurants/:id', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Este restaurante não é seu.' });
  const { name, color_primary, color_accent, logo_url, staff_pin, mode } = req.body || {};
  if (name) db.prepare('UPDATE restaurants SET name=? WHERE id=?').run(name, id);
  if (color_primary) db.prepare('UPDATE restaurants SET color_primary=? WHERE id=?').run(color_primary, id);
  if (color_accent) db.prepare('UPDATE restaurants SET color_accent=? WHERE id=?').run(color_accent, id);
  if (logo_url !== undefined) db.prepare('UPDATE restaurants SET logo_url=? WHERE id=?').run(logo_url, id);
  if (mode === 'mesa' || mode === 'delivery') db.prepare('UPDATE restaurants SET mode=? WHERE id=?').run(mode, id);
  if (staff_pin) db.prepare('UPDATE restaurants SET staff_pin_hash=? WHERE id=?').run(bcrypt.hashSync(String(staff_pin), 10), id);
  res.json({ ok: true });
});

// ---------- pratos e mesas (dono) ----------
app.get('/api/restaurants/:id/dishes', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  res.json({ dishes: db.prepare('SELECT * FROM dishes WHERE restaurant_id=? ORDER BY sort_order, id').all(id).map(dishRow) });
});
app.post('/api/restaurants/:id/dishes', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  const d = req.body || {};
  if (!d.name || d.price_cents === undefined) return res.status(400).json({ error: 'Informe nome e preço do prato.' });
  const info = db.prepare('INSERT INTO dishes (restaurant_id, name, description, price_cents, photo_url, video_url, category, sort_order) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, d.name, d.description || '', Math.round(Number(d.price_cents)), d.photo_url || '', d.video_url || '', d.category || 'Pratos', Number(d.sort_order || 0));
  res.json({ dish: dishRow(db.prepare('SELECT * FROM dishes WHERE id=?').get(Number(info.lastInsertRowid))) });
});
app.put('/api/restaurants/:id/dishes/:dishId', authOwner, (req, res) => {
  const id = Number(req.params.id), dishId = Number(req.params.dishId);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  const d = req.body || {};
  const cur = db.prepare('SELECT * FROM dishes WHERE id=? AND restaurant_id=?').get(dishId, id);
  if (!cur) return res.status(404).json({ error: 'Prato não encontrado neste restaurante.' });
  db.prepare('UPDATE dishes SET name=?, description=?, price_cents=?, photo_url=?, video_url=?, category=?, active=? WHERE id=?')
    .run(d.name ?? cur.name, d.description ?? cur.description, d.price_cents !== undefined ? Math.round(Number(d.price_cents)) : cur.price_cents, d.photo_url ?? cur.photo_url, d.video_url ?? cur.video_url, d.category ?? cur.category, d.active !== undefined ? (d.active ? 1 : 0) : cur.active, dishId);
  res.json({ ok: true });
});
app.delete('/api/restaurants/:id/dishes/:dishId', authOwner, (req, res) => {
  const id = Number(req.params.id), dishId = Number(req.params.dishId);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  db.prepare('DELETE FROM dishes WHERE id=? AND restaurant_id=?').run(dishId, id);
  res.json({ ok: true });
});
app.get('/api/restaurants/:id/tables', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  res.json({ tables: db.prepare('SELECT id, label FROM tables_tbl WHERE restaurant_id=? ORDER BY id').all(id) });
});

// ---------- equipe (PIN) ----------
app.post('/api/restaurants/:id/staff-login', (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare('SELECT * FROM restaurants WHERE id=?').get(id);
  if (!r || !bcrypt.compareSync(String((req.body || {}).pin || ''), r.staff_pin_hash)) return res.status(401).json({ error: 'PIN incorreto.' });
  res.json({ token: signToken({ kind: 'staff', restaurant_id: id }), restaurant: { id: r.id, slug: r.slug, name: r.name } });
});
// Login da equipe pelo slug (o que o painel usa: /api/public/r/:slug/staff-login)
app.post('/api/public/r/:slug/staff-login', (req, res) => {
  const r = db.prepare('SELECT * FROM restaurants WHERE slug=?').get(req.params.slug);
  if (!r || !bcrypt.compareSync(String((req.body || {}).pin || ''), r.staff_pin_hash)) return res.status(401).json({ error: 'PIN incorreto.' });
  res.json({ token: signToken({ kind: 'staff', restaurant_id: r.id }), restaurant: { id: r.id, slug: r.slug, name: r.name } });
});

// ---------- pedidos: dono ou equipe, sempre do MESMO restaurante ----------
function ordersHandler(req, res) {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso a este restaurante.' });
  const rows = db.prepare('SELECT * FROM orders WHERE restaurant_id=? ORDER BY id DESC LIMIT 100').all(id);
  res.json({ orders: rows.map(o => ({ ...o, items: JSON.parse(o.items_json) })) });
}
app.get('/api/restaurants/:id/orders', authOwner, ordersHandler);
// A equipe usa /api/staff/orders (token de PIN) — ver abaixo.
app.patch('/api/restaurants/:id/orders/:orderId', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  db.prepare("UPDATE orders SET status=? WHERE id=? AND restaurant_id=?").run(req.body.status || 'attended', Number(req.params.orderId), id);
  res.json({ ok: true });
});
// Versão da equipe (token staff) para listar/atualizar pedidos:
app.get('/api/staff/orders', authStaffOrOwner, (req, res) => {
  const id = Number(req.staff.restaurant_id);
  const rows = db.prepare('SELECT * FROM orders WHERE restaurant_id=? ORDER BY id DESC LIMIT 100').all(id);
  res.json({ orders: rows.map(o => ({ ...o, items: JSON.parse(o.items_json) })) });
});
app.patch('/api/staff/orders/:orderId', authStaffOrOwner, (req, res) => {
  const id = Number(req.staff.restaurant_id);
  db.prepare("UPDATE orders SET status=? WHERE id=? AND restaurant_id=?").run(req.body.status || 'attended', Number(req.params.orderId), id);
  res.json({ ok: true });
});

// ---------- público: cardápio do cliente ----------
app.get('/api/public/r/:slug', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const dishes = db.prepare('SELECT * FROM dishes WHERE restaurant_id=? AND active=1 ORDER BY sort_order, id').all(r.id).map(dishRow);
  const tables = db.prepare('SELECT label FROM tables_tbl WHERE restaurant_id=? ORDER BY id').all(r.id).map(t => t.label);
  res.json({ restaurant: r, dishes, tables });
});
app.post('/api/public/r/:slug/orders', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const { table_label, items, type, delivery } = req.body || {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Pedido vazio.' });
  const isDelivery = r.mode === 'delivery';
  // Delivery: nome, WhatsApp, endereço e pagamento são obrigatórios.
  let cust = { name: '', phone: '', address: '', payment: '' };
  if (isDelivery) {
    const d = delivery || {};
    const pay = String(d.payment || '').toLowerCase();
    const payMap = { pix: 'Pix', cartao: 'Cartão na entrega', dinheiro: 'Dinheiro' };
    if (!String(d.name || '').trim() || !String(d.phone || '').trim() || !String(d.address || '').trim() || !payMap[pay]) {
      return res.status(400).json({ error: 'Informe nome, WhatsApp, endereço de entrega e forma de pagamento.' });
    }
    cust = { name: String(d.name).trim(), phone: String(d.phone).trim(), address: String(d.address).trim(), payment: payMap[pay] };
  }
  let total = 0; const norm = [];
  for (const it of items) {
    const d = db.prepare('SELECT * FROM dishes WHERE id=? AND restaurant_id=? AND active=1').get(Number(it.dish_id), r.id);
    if (!d) return res.status(400).json({ error: 'Prato inválido para este restaurante.' });
    const qty = Math.max(1, Number(it.qty || 1));
    total += d.price_cents * qty;
    norm.push({ dish_id: d.id, name: d.name, qty, price_cents: d.price_cents });
  }
  const info = db.prepare('INSERT INTO orders (restaurant_id, table_label, type, items_json, total_cents, customer_name, customer_phone, customer_address, payment_method) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(r.id, isDelivery ? 'Delivery' : (table_label || 'Mesa 01'), isDelivery ? 'delivery' : (type || 'order'), JSON.stringify(norm), total, cust.name, cust.phone, cust.address, cust.payment);
  res.json({ ok: true, order_id: Number(info.lastInsertRowid), total_cents: total });
});
app.post('/api/public/r/:slug/call', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  if (r.mode === 'delivery') return res.status(400).json({ error: 'Delivery não tem chamar garçom nem pedir a conta.' });
  const { table_label, type } = req.body || {};
  if (!['call_waiter', 'bill'].includes(type)) return res.status(400).json({ error: 'Tipo inválido.' });
  const info = db.prepare('INSERT INTO orders (restaurant_id, table_label, type, items_json, total_cents) VALUES (?,?,?,?,0)')
    .run(r.id, table_label || 'Mesa 01', type, '[]');
  res.json({ ok: true, order_id: Number(info.lastInsertRowid) });
});

// ---------- admin (Nicolas, dono da plataforma) ----------
app.get('/api/admin/restaurants', authOwner, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Só o administrador da plataforma.' });
  const rows = db.prepare(`SELECT r.id, r.slug, r.name, r.created_at, u.email AS owner_email,
    (SELECT COUNT(*) FROM dishes WHERE restaurant_id=r.id) AS dishes,
    (SELECT COUNT(*) FROM orders WHERE restaurant_id=r.id) AS orders
    FROM restaurants r JOIN users u ON u.id=r.owner_user_id ORDER BY r.id`).all();
  res.json({ restaurants: rows });
});

app.get('/api/health', (req, res) => res.json({ ok: true, app: 'menuflixx' }));
app.listen(PORT, () => console.log(`MenuFlixx rodando em http://localhost:${PORT}`));
module.exports = app;
