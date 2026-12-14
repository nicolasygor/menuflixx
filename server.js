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
const webpush = require('web-push');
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
// Fotos enviadas pelo dono (logo e pratos) moram JUNTO do banco: no
// volume de dados em produção (/data/uploads) e ao lado do banco em
// teste/local. UPLOAD_DIR permite apontar para outro lugar. Sem isso,
// foto enviada sumiria a cada redeploy, igual ao banco sem volume.
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(path.dirname(DB_PATH), 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
console.log(`[menuflixx] Uploads: ${UPLOAD_DIR}`);
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const EM_PRODUCAO = !!(process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID);
if (EM_PRODUCAO && String(process.env.SESSION_SECRET || '').length < 32) {
  // Igual à Bella Agenda: em produção, segredo de sessão curto/ausente
  // não sobe — token assinado com segredo fraco é sessão forjável.
  console.error('[menuflixx] SESSION_SECRET ausente ou com menos de 32 caracteres em produção. Defina um segredo longo nas variáveis do Railway e faça deploy de novo.');
  process.exit(1);
}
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
  color_accent TEXT DEFAULT '#c4a35a',
  color_background TEXT DEFAULT '', color_text TEXT DEFAULT '',
  font_family TEXT DEFAULT 'padrao', staff_pin_hash TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'mesa',
  blocked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS dishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT DEFAULT '', price_cents INTEGER NOT NULL DEFAULT 0,
  promo_price_cents INTEGER NOT NULL DEFAULT 0,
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
CREATE TABLE IF NOT EXISTS order_status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Avaliação do cliente (só delivery, só pedido entregue, só uma por
-- pedido). stars 1–5, comentário opcional.
CREATE TABLE IF NOT EXISTS order_ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  stars INTEGER NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Tráfego pago: uma linha por visita ao cardápio público, com a origem
-- (UTM) da URL quando presente. Visita sem UTM vira 'direto'.
CREATE TABLE IF NOT EXISTS menu_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'direto',
  medium TEXT NOT NULL DEFAULT '',
  campaign TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Gasto de campanhas registrado pelo dono, para CPA e ROAS.
CREATE TABLE IF NOT EXISTS ad_campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'direto',
  medium TEXT NOT NULL DEFAULT '',
  campaign TEXT NOT NULL DEFAULT '',
  spend_cents INTEGER NOT NULL DEFAULT 0,
  start_date TEXT DEFAULT '',
  end_date TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER, restaurant_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'owner', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Conta do cliente (quem pede no cardápio): nome, e-mail único e senha
-- com hash bcrypt, como a do dono. Nada de senha em texto claro e nada
-- de verificação por e-mail por enquanto (sem envio de e-mail).
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Favoritos do cliente por restaurante+prato. Sem login o favorito
-- continua só no celular (localStorage); com login, fica aqui e aparece
-- em qualquer celular com a mesma conta.
CREATE TABLE IF NOT EXISTS customer_favorites (
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  dish_id INTEGER NOT NULL REFERENCES dishes(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (customer_id, restaurant_id, dish_id)
);
-- Inscrições de notificação push da equipe, uma por aparelho/navegador,
-- por restaurante. O endpoint é único: o mesmo aparelho reativando só
-- atualiza a inscrição. Quando o navegador responde 410/404 (inscrição
-- morta), a linha é apagada no envio.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
// Migrações leves (bancos antigos não têm estas colunas):
for (const [table, col, def] of [
  ['restaurants', 'mode', "TEXT NOT NULL DEFAULT 'mesa'"],
  ['restaurants', 'blocked', 'INTEGER NOT NULL DEFAULT 0'],
  ['restaurants', 'color_background', "TEXT DEFAULT ''"],
  ['restaurants', 'color_text', "TEXT DEFAULT ''"],
  ['restaurants', 'font_family', "TEXT DEFAULT 'padrao'"],
  ['orders', 'customer_name', 'TEXT DEFAULT \'\''],
  ['orders', 'customer_phone', 'TEXT DEFAULT \'\''],
  ['orders', 'customer_address', 'TEXT DEFAULT \'\''],
  ['orders', 'payment_method', 'TEXT DEFAULT \'\''],
  ['orders', 'track_token', 'TEXT DEFAULT \'\''],
  ['orders', 'delivery_confirmed', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'utm_source', 'TEXT DEFAULT \'\''],
  ['orders', 'utm_medium', 'TEXT DEFAULT \'\''],
  ['orders', 'utm_campaign', 'TEXT DEFAULT \'\''],
  ['orders', 'archived', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'customer_id', 'INTEGER'],
  // Tempo estimado de entrega (minutos), informado pela equipe ao
  // marcar 'saiu para entrega'. A entrega física é do parceiro
  // (iFood): o MenuFlixx não calcula rota, só guarda e mostra o tempo.
  ['orders', 'estimated_minutes', 'INTEGER'],
  ['dishes', 'promo_price_cents', 'INTEGER NOT NULL DEFAULT 0'],
  // Versão de sessão: sair da conta (ou trocar o PIN da equipe) sobe a
  // versão e TODOS os tokens antigos daquele papel morrem na hora,
  // mesmo dentro da validade — igual à Bella Agenda.
  ['users', 'session_version', 'INTEGER NOT NULL DEFAULT 1'],
  ['customers', 'session_version', 'INTEGER NOT NULL DEFAULT 1'],
  ['restaurants', 'staff_session_version', 'INTEGER NOT NULL DEFAULT 1'],
  // Aceite dos Termos/Privacidade no cadastro (versão + quando).
  ['users', 'terms_version', "TEXT NOT NULL DEFAULT ''"],
  ['users', 'terms_accepted_at', "TEXT NOT NULL DEFAULT ''"],
  ['customers', 'terms_version', "TEXT NOT NULL DEFAULT ''"],
  ['customers', 'terms_accepted_at', "TEXT NOT NULL DEFAULT ''"],
]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
// Pedidos antigos sem token de acompanhamento ganham um agora, para o
// link /acompanhar.html funcionar também para eles.
for (const o of db.prepare("SELECT id FROM orders WHERE track_token IS NULL OR track_token=''").all()) {
  db.prepare('UPDATE orders SET track_token=? WHERE id=?').run(crypto.randomBytes(16).toString('hex'), o.id);
}

const app = express();
app.disable('x-powered-by');
// Atrás do proxy do Railway, req.ip precisa vir do X-Forwarded-For para o
// rate limit ser por cliente de verdade (senão todo mundo cai no mesmo
// balde do proxy). Fora do Railway (teste local, acesso direto) NÃO
// confia no X-Forwarded-For, senão o atacante troca o IP a cada tentativa
// e fura o limite.
if (process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID) {
  app.set('trust proxy', 1);
}
// Cabeçalhos de segurança em TODA resposta (API e páginas).
// Referrer-Policy same-origin: o link de acompanhamento carrega o token
// do pedido na URL — ele não pode vazar no Referer para sites externos
// (foto/vídeo de outro domínio, wa.me etc.).
// CSP: as páginas usam script/estilo inline e onclick, então
// 'unsafe-inline' é necessário hoje; mesmo assim a política bloqueia
// script/objeto/base de origem externa e enquadramento por outro site.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; media-src 'self' https:; connect-src 'self'; font-src 'self' https: data:; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'");
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
// Upload de foto vai em JSON (base64, já reduzida no celular): só essa
// rota aceita corpo maior. O resto da API continua no teto de 256kb.
app.use('/api/restaurants/:id/upload', express.json({ limit: '9mb' }));
app.use(express.json({ limit: '256kb' }));

// ---------- limite de tentativas (rate limit) ----------
// Em memória, por chave (IP + alvo). Conta FALHAS de login/PIN: 10 em
// 15 minutos e o alvo bloqueia até a janela passar — força bruta de
// senha/PIN fica inviável, e o uso normal (errar 1-2 vezes) não sofre.
// Cadastro e pedido público contam tentativas (anti-spam), com teto
// mais alto. Sucesso limpa as falhas daquele alvo.
// Limitação conhecida: memória do processo — reiniciar o servidor zera
// os contadores, e com várias instâncias cada uma conta separado.
const rateBuckets = new Map();
function rateKey(req, bucket, target) { return bucket + '|' + (req.ip || 'sem-ip') + '|' + String(target || ''); }
function rateBlocked(req, bucket, target, max, windowMs) {
  const now = Date.now();
  const entry = rateBuckets.get(rateKey(req, bucket, target));
  if (!entry) return 0;
  const hits = entry.filter((t) => now - t < windowMs);
  if (hits.length !== entry.length) rateBuckets.set(rateKey(req, bucket, target), hits);
  if (hits.length < max) return 0;
  return Math.ceil((windowMs - (now - hits[0])) / 1000); // segundos p/ liberar
}
function rateHit(req, bucket, target) {
  const k = rateKey(req, bucket, target);
  const hits = rateBuckets.get(k) || [];
  hits.push(Date.now());
  rateBuckets.set(k, hits);
  if (rateBuckets.size > 10000) { // não deixa o mapa crescer sem fim
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [key, arr] of rateBuckets) if (!arr.some((t) => t > cutoff)) rateBuckets.delete(key);
  }
}
function rateClear(req, bucket, target) { rateBuckets.delete(rateKey(req, bucket, target)); }
// Devolve true (e já responde 429) se estiver bloqueado.
function rateGuard(req, res, bucket, target, max = 10, windowMs = 15 * 60 * 1000) {
  const wait = rateBlocked(req, bucket, target, max, windowMs);
  if (!wait) return false;
  res.setHeader('Retry-After', String(wait));
  res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' });
  return true;
}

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
  const r = db.prepare('SELECT slug, name, color_primary, color_accent, color_background, mode FROM restaurants WHERE slug = ?').get(slug);
  if (!r) return null;
  const color = r.color_background || r.color_primary || '#0d0b09';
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
// Token assinado (HMAC) COM expiração curta, igual à Bella Agenda:
// dono, equipe e cliente valem no máximo 7 dias (o token do dono ainda
// fica só na aba do navegador — ver public/app.js). Token sem exp ou
// sem versão de sessão (sv) é recusado — todo mundo faz login de novo
// uma vez após este deploy, de propósito: token vazado não pode valer
// para sempre, e sair da conta revoga os tokens antigos (sv sobe).
const TOKEN_TTL = { owner: 7 * 24 * 3600, staff: 7 * 24 * 3600, customer: 7 * 24 * 3600 };
const TERMOS_VERSAO = '2026-12-13';
const TERMOS_ERRO = 'Para criar a conta, aceite os Termos de Uso e a Política de Privacidade.';
// Log de autenticação sem segredo: evento + e-mail mascarado + IP.
// Nunca senha, PIN, token ou código — só o suficiente para perceber
// tentativa de invasão nos logs da hospedagem.
function authLog(evento, email, req) {
  const e = String(email || '');
  const mascarado = e.includes('@') ? e[0] + '***@' + e.split('@')[1] : '';
  console.log(JSON.stringify({ auth: evento, email: mascarado, ip: (req && req.ip) || '', at: new Date().toISOString() }));
}
function signToken(payload) {
  const now = Math.floor(Date.now() / 1000);
  const full = { ...payload, iat: now, exp: now + (TOKEN_TTL[payload.kind] || 3600) };
  const data = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return data + '.' + sig;
}
function verifyToken(token) {
  try {
    const [data, sig] = String(token || '').split('.');
    if (!data || !sig) return null;
    const expect = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
    if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}
// Hash descartável para comparar senha mesmo quando a conta não existe:
// sem isso, "e-mail não existe" responde na hora e "senha errada" demora
// o tempo do bcrypt — dá para enumerar e-mails pelo relógio.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);
function passwordOk(password, hash) {
  const p = String(password || '');
  if (p.length > 128) return false; // senha/PIN gigante nem chega ao bcrypt
  return bcrypt.compareSync(p, hash || DUMMY_HASH) && !!hash;
}
// PIN da equipe: mínimo 6 dígitos, sem sequência óbvia (123456, 654321),
// sem dígito repetido (111111) e sem padrão repetido (121212, 123123).
// PIN de 4 dígitos (ex.: 1234) tem só 10 mil combinações — com o rate
// limit até segura, mas 6 dígitos fortes é o mínimo aceitável.
// NÃO troca o PIN atual de ninguém: só vale ao criar/editar restaurante.
function strongPin(pin) {
  const p = String(pin || '');
  if (!/^\d{6,12}$/.test(p)) return false;
  if (/^(\d)\1+$/.test(p)) return false;
  let asc = true, desc = true;
  for (let i = 1; i < p.length; i++) {
    if (Number(p[i]) !== (Number(p[i - 1]) + 1) % 10) asc = false;
    if (Number(p[i]) !== (Number(p[i - 1]) + 9) % 10) desc = false;
  }
  if (asc || desc) return false;
  for (let len = 1; len <= p.length / 2; len++) {
    if (p.length % len === 0 && p.slice(0, len).repeat(p.length / len) === p) return false;
  }
  return true;
}
const PIN_ERROR = 'PIN da equipe fraco: use de 6 a 12 dígitos, sem sequência óbvia (123456) nem repetição (111111, 121212).';
// URL de foto/vídeo/logo: só http(s) ou caminho do próprio site.
// javascript:/data:text/html em src é vetor de XSS — recusado.
function safeUrl(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (s.startsWith('/') && !s.startsWith('//')) return s.slice(0, 500);
  try { const u = new URL(s); if (u.protocol === 'http:' || u.protocol === 'https:') return s.slice(0, 500); } catch {}
  return null;
}
function safeColor(v, fallback) {
  const s = String(v || '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : fallback;
}
// Fontes do editor visual: lista fechada de chaves. O cliente traduz a
// chave para uma pilha de fontes do próprio aparelho (public/app.js) —
// nada de fonte externa nem de CSS vindo do dono, então não há como
// injetar estilo pela escolha da fonte.
const THEME_FONTS = ['padrao', 'moderna', 'classica', 'elegante', 'divertida'];
function safeFont(v) {
  const s = String(v || 'padrao').trim().toLowerCase();
  return THEME_FONTS.includes(s) ? s : null;
}
// Cor do tema: '' limpa (volta ao padrão do cardápio); valor preenchido
// precisa ser hex válido, senão null = erro para quem chamou.
function themeColor(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : null;
}
function authOwner(req, res, next) {
  const p = verifyToken((req.headers.authorization || '').replace(/^Bearer /i, ''));
  if (!p || p.kind !== 'owner' || !p.user_id) return res.status(401).json({ error: 'Login necessário.' });
  // Papel vem do BANCO, não do token: conta apagada/rebaixada perde o
  // acesso na hora, mesmo com token ainda válido.
  const u = db.prepare('SELECT id, email, role, session_version FROM users WHERE id=?').get(p.user_id);
  if (!u || p.sv !== u.session_version) return res.status(401).json({ error: 'Login necessário.' });
  req.user = { ...p, email: u.email, role: u.role }; next();
}
// Admin da plataforma: login de dono + papel admin no banco. Quando
// ADMIN_EMAIL está definido, o e-mail da conta também precisa bater —
// as ações de admin (ver pedidos de qualquer restaurante, bloquear,
// apagar) nunca dependem de esconder botão no navegador.
function authAdmin(req, res, next) {
  authOwner(req, res, () => {
    const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    if (req.user.role !== 'admin' || (adminEmail && String(req.user.email || '').toLowerCase() !== adminEmail)) {
      return res.status(403).json({ error: 'Só o administrador da plataforma.' });
    }
    next();
  });
}
function authStaffOrOwner(req, res, next) {
  const p = verifyToken((req.headers.authorization || '').replace(/^Bearer /i, ''));
  if (!p || p.kind !== 'staff' || !p.restaurant_id) return res.status(401).json({ error: 'Acesso da equipe: senha necessária ou incorreta.' });
  const r = db.prepare('SELECT id, staff_session_version FROM restaurants WHERE id=?').get(p.restaurant_id);
  if (!r || p.sv !== r.staff_session_version) return res.status(401).json({ error: 'Acesso da equipe: senha necessária ou incorreta.' });
  req.staff = p; next();
}
// Cliente (quem pede no cardápio): token kind 'customer', assinado com
// o mesmo SESSION_SECRET. O cliente só vê os PRÓPRIOS dados — favoritos
// e pedidos são sempre filtrados por customer_id.
function authCustomer(req, res, next) {
  const p = verifyToken((req.headers.authorization || '').replace(/^Bearer /i, ''));
  if (!p || p.kind !== 'customer' || !p.customer_id) return res.status(401).json({ error: 'Faça login para continuar.' });
  const c = db.prepare('SELECT id, session_version FROM customers WHERE id=?').get(p.customer_id);
  if (!c || p.sv !== c.session_version) return res.status(401).json({ error: 'Faça login para continuar.' });
  req.customer = p; next();
}
function customerPublic(c) { return { id: c.id, name: c.name, email: c.email, phone: c.phone || '', address: c.address || '' }; }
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
  const r = db.prepare('SELECT id, slug, name, logo_url, color_primary, color_accent, color_background, color_text, font_family, mode, blocked, created_at FROM restaurants WHERE slug=?').get(slug);
  if (r) r.blocked = !!r.blocked;
  return r;
}
const BLOCKED_ERROR = 'Este restaurante está fechado/pausado no momento e não está aceitando pedidos novos.';
// Preço em oferta: só vale se for maior que zero E menor que o preço
// normal — senão é ignorado (o prato não entra em oferta). O cliente
// paga sempre o preço em oferta quando ele existe.
function promoPrice(r) { const p = Number(r.promo_price_cents || 0); return p > 0 && p < Number(r.price_cents || 0) ? p : 0; }
function effectivePrice(r) { return promoPrice(r) || Number(r.price_cents || 0); }
function dishRow(r) { return { id: r.id, restaurant_id: r.restaurant_id, name: r.name, description: r.description, price_cents: r.price_cents, promo_price_cents: promoPrice(r), effective_price_cents: effectivePrice(r), photo_url: r.photo_url, video_url: r.video_url, category: r.category, active: !!r.active, sort_order: r.sort_order }; }

// ---------- upload de foto (logo e prato) ----------
// O dono escolhe a foto na galeria/pasta do celular; o painel reduz a
// imagem no próprio aparelho (máx. 1600px) e manda em base64. Aqui o
// servidor NÃO confia no nome nem no tipo declarado: confere os bytes
// (assinatura do formato), o tamanho e as dimensões. Só JPEG, PNG,
// WebP e GIF — SVG fica de fora de propósito (é XML e pode carregar
// script), e arquivo executável/HTML disfarçado não passa na assinatura.
// Nome final é gerado pelo servidor (aleatório), nunca o do cliente.
const UPLOAD_MAX_BYTES = 5 * 1024 * 1024; // 5 MB por foto (já reduzida no celular)
const UPLOAD_MAX_FILES = 300; // por restaurante
const UPLOAD_MAX_TOTAL = 150 * 1024 * 1024; // 150 MB por restaurante
const UPLOAD_TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
function detectImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  let ext = null, width = 0, height = 0;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    ext = 'jpg';
    // Procura o marcador SOF (dimensões) nos segmentos do JPEG.
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        height = buf.readUInt16BE(i + 5); width = buf.readUInt16BE(i + 7); break;
      }
      i += 2 + len;
    }
  } else if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    ext = 'png';
    if (buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') { width = buf.readUInt32BE(16); height = buf.readUInt32BE(20); }
  } else if (buf.toString('ascii', 0, 4) === 'GIF8') {
    ext = 'gif'; width = buf.readUInt16LE(6); height = buf.readUInt16LE(8);
  } else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    ext = 'webp';
    if (buf.toString('ascii', 12, 16) === 'VP8X' && buf.length >= 30) {
      width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    }
  }
  if (!ext) return null;
  if ((width && (width > 6000 || height > 6000 || width * height > 40000000))) return { error: 'Imagem grande demais (máximo 6000×6000). Escolha outra foto.' };
  return { ext, width, height };
}
function uploadDirFor(restaurantId) { return path.join(UPLOAD_DIR, String(restaurantId)); }
function uploadUsage(restaurantId) {
  let files = 0, bytes = 0;
  try {
    for (const name of fs.readdirSync(uploadDirFor(restaurantId))) {
      try { const st = fs.statSync(path.join(uploadDirFor(restaurantId), name)); if (st.isFile()) { files++; bytes += st.size; } } catch {}
    }
  } catch {}
  return { files, bytes };
}
// Apaga um arquivo enviado que não é mais usado por nenhum restaurante
// nem prato (troca de logo/foto, prato excluído). URL externa ou de
// outro restaurante nunca é tocada.
function cleanupUploadIfUnreferenced(url) {
  const m = String(url || '').match(/^\/uploads\/(\d+)\/([a-f0-9]{32}\.(?:jpg|png|webp|gif))$/);
  if (!m) return;
  const refs = db.prepare('SELECT (SELECT COUNT(*) FROM restaurants WHERE logo_url=?) + (SELECT COUNT(*) FROM dishes WHERE photo_url=?) AS n').get(url, url);
  if (refs && refs.n > 0) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, m[1], m[2])); } catch {}
}

// ---------- notificação push (Web Push / VAPID) ----------
// Chaves geradas com `node scripts/gen-vapid.js` (nunca commite a
// privada): no Railway, defina VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY nas
// variáveis de ambiente. Sem elas, o push fica DESATIVADO e o painel
// mostra isso no botão — nada quebra. A chave pública é pública por
// natureza (o navegador precisa dela para criar a inscrição) e sai
// pela rota GET /api/public/push-key; a privada NUNCA sai do servidor.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:nicolasygor34@gmail.com';
let pushEnabled = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    pushEnabled = true;
    console.log('[menuflixx] Push ativado (chaves VAPID configuradas).');
  } catch (e) {
    console.log('[menuflixx] Push DESATIVADO: chaves VAPID inválidas —', e.message);
  }
} else {
  console.log('[menuflixx] Push DESATIVADO: defina VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY. Gere com: node scripts/gen-vapid.js');
}
function brlServer(c) { return (Number(c || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
// Envia para TODAS as inscrições daquele restaurante. Inscrição morta
// (410 Gone / 404) é apagada para não tentar de novo. Nunca joga erro
// para quem chamou — push é melhor esforço, o pedido já foi salvo.
async function sendPushToRestaurant(restaurantId, payload) {
  if (!pushEnabled) return { sent: 0, removed: 0 };
  const subs = db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE restaurant_id=?').all(restaurantId);
  let sent = 0, removed = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
      sent++;
    } catch (e) {
      if (e.statusCode === 410 || e.statusCode === 404) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(s.endpoint);
        removed++;
      } else {
        console.log('[menuflixx] Falha ao enviar push para', String(s.endpoint).slice(0, 60), '—', e.message);
      }
    }
  }
  return { sent, removed };
}
// Aviso de pedido novo (delivery e mesa) e de chamar garçom / pedir a
// conta. Roda em segundo plano: não atrasa nem bloqueia a resposta
// do pedido. O toque na notificação abre o painel do restaurante.
function notifyNewOrder(r, order) {
  const items = order.items || [];
  const summary = items.map(i => i.qty + 'x ' + i.name).join(', ');
  const title = order.type === 'call_waiter' ? '🔔 Chamar garçom' : order.type === 'bill' ? '🧾 Pedir a conta' : '🍔 Novo pedido — ' + r.name;
  const body = (order.type === 'call_waiter' || order.type === 'bill')
    ? (order.table_label || 'Mesa') + ' — ' + (order.type === 'call_waiter' ? 'chamou o garçom.' : 'pediu a conta.')
    : (summary ? summary + ' — ' : '') + brlServer(order.total_cents);
  sendPushToRestaurant(r.id, { title, body, url: '/painel.html?r=' + r.slug, tag: 'order-' + order.id, orderId: order.id }).catch(() => {});
}

// ---------- tráfego pago (UTM) ----------
// Origem de uma visita/pedido: utm_source da URL, em minúsculas; sem UTM
// é 'direto'. medium/campaign são guardados como vieram (limite 80 chars).
function normUtm(u) {
  const s = (v) => String(v ?? '').trim().slice(0, 80);
  const src = s(u && u.source || u && u.utm_source || '').toLowerCase();
  return { source: src || 'direto', medium: s(u && u.medium || u && u.utm_medium || '').toLowerCase(), campaign: s(u && u.campaign || u && u.utm_campaign || '') };
}
function cleanDate(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : ''; }

// ---------- acompanhamento de pedido ----------
// Status do pedido (comida/delivery/mesa):
//   recebido → preparando → pronto → (delivery) saiu_para_entrega → entregue
//   cancelado é terminal; atendido é o terminal legado (chamar garçom /
//   pedir a conta, e pedidos antigos marcados como atendidos).
// 'open' é o status antigo: normalizado para 'recebido'.
// 'attended' é o status legado em inglês que já existe no banco
// (pedidos de mesa e chamar garçom/conta). 'atendido' é aceito e
// normalizado para ele.
const ORDER_STATUSES = ['recebido', 'preparando', 'pronto', 'saiu_para_entrega', 'entregue', 'cancelado', 'attended', 'open'];
const ORDER_TERMINAL = ['entregue', 'cancelado', 'attended'];
function normalizeStatus(s) {
  const v = String(s || '').trim().toLowerCase();
  if (v === 'atendido') return 'attended';
  return ORDER_STATUSES.includes(v) ? v : null;
}
function recordHistory(orderId, status) {
  db.prepare('INSERT INTO order_status_history (order_id, status) VALUES (?,?)').run(orderId, status);
}
function orderHistory(orderId) {
  return db.prepare('SELECT status, created_at FROM order_status_history WHERE order_id=? ORDER BY id').all(orderId);
}
function orderWithDetails(o) {
  const rating = db.prepare('SELECT stars, comment, created_at FROM order_ratings WHERE order_id=?').get(o.id) || null;
  return { ...o, delivery_confirmed: !!o.delivery_confirmed, archived: !!o.archived, rating, items: JSON.parse(o.items_json || '[]'), history: orderHistory(o.id) };
}

// ---------- auth: dono do restaurante ----------
// Cadastro com limite de tentativas e resposta genérica para e-mail
// duplicado (não confirma para um estranho que aquele e-mail tem conta).
// Papel admin: só o PRIMEIRO usuário da base, se o e-mail bater com
// ADMIN_EMAIL — cadastrar o e-mail do admin depois não vira admin.
app.post('/api/auth/signup', (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  if (rateGuard(req, res, 'owner-signup', '', 10)) return;
  rateHit(req, 'owner-signup', '');
  if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254) return res.status(400).json({ error: 'E-mail inválido.' });
  if (password.length < 8 || password.length > 128) return res.status(400).json({ error: 'A senha precisa ter de 8 a 128 caracteres.' });
  if ((req.body || {}).terms_accepted !== true) return res.status(400).json({ error: TERMOS_ERRO });
  const hash = bcrypt.hashSync(password, 10); // hash antes da checagem: tempo parecido nos dois caminhos
  const isFirstUser = !db.prepare('SELECT id FROM users LIMIT 1').get();
  // E-mail do administrador não pode ser "reservado" por um estranho:
  // ele só nasce como primeiro usuário da base (fluxo de instalação).
  // Depois disso, cadastro com esse e-mail responde genérico, igual a
  // duplicado — sem confirmar se a conta existe.
  const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (adminEmail && email === adminEmail && !isFirstUser) {
    authLog('owner-signup-admin-email-bloqueado', email, req);
    return res.status(400).json({ error: 'Não foi possível criar a conta com este e-mail. Se você já tem conta, faça login.' });
  }
  const role = (isFirstUser && process.env.ADMIN_EMAIL && email === process.env.ADMIN_EMAIL.toLowerCase()) ? 'admin' : 'owner';
  let info;
  try {
    info = db.prepare("INSERT INTO users (email, password_hash, role, terms_version, terms_accepted_at) VALUES (?,?,?,?,datetime('now'))").run(email, hash, role, TERMOS_VERSAO);
  } catch {
    return res.status(400).json({ error: 'Não foi possível criar a conta com este e-mail. Se você já tem conta, faça login.' });
  }
  authLog('owner-signup', email, req);
  const token = signToken({ kind: 'owner', user_id: Number(info.lastInsertRowid), role, sv: 1 });
  res.json({ token, user: { id: Number(info.lastInsertRowid), email, role } });
});
app.post('/api/auth/login', (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  if (rateGuard(req, res, 'owner-login', email, 10) || rateGuard(req, res, 'owner-login-ip', '', 30)) return;
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!passwordOk((req.body || {}).password, u && u.password_hash)) {
    rateHit(req, 'owner-login', email); rateHit(req, 'owner-login-ip', '');
    authLog('owner-login-falha', email, req);
    return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  }
  rateClear(req, 'owner-login', email);
  authLog('owner-login', email, req);
  const token = signToken({ kind: 'owner', user_id: u.id, role: u.role, sv: u.session_version });
  res.json({ token, user: { id: u.id, email: u.email, role: u.role } });
});
// Sair revoga de verdade: a versão de sessão sobe e todo token de dono
// emitido antes morre na hora, em qualquer aparelho — não é só apagar
// o token deste navegador.
app.post('/api/auth/logout', authOwner, (req, res) => {
  db.prepare('UPDATE users SET session_version=session_version+1 WHERE id=?').run(req.user.user_id);
  authLog('owner-logout', req.user.email, req);
  res.json({ ok: true });
});
app.get('/api/auth/me', authOwner, (req, res) => {
  const u = db.prepare('SELECT id, email, role FROM users WHERE id=?').get(req.user.user_id);
  res.json({ user: u });
});

// ---------- conta do cliente (cardápio) ----------
// Cadastro/login com e-mail e senha (mín. 8 caracteres), e-mail único
// (minúsculo). Token kind 'customer' — o mesmo formato assinado do dono,
// mas sem acesso a nada de dono/equipe. Sem verificação por e-mail.
// Duplicado responde genérico (não enumera e-mails) e login tem limite
// de tentativas por IP+e-mail.
app.post('/api/customers/signup', (req, res) => {
  const { name, email, password, phone } = req.body || {};
  if (rateGuard(req, res, 'customer-signup', '', 10)) return;
  rateHit(req, 'customer-signup', '');
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Informe seu nome.' });
  const em = String(email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(em) || em.length > 254) return res.status(400).json({ error: 'E-mail inválido.' });
  if (String(password || '').length < 8 || String(password || '').length > 128) return res.status(400).json({ error: 'A senha precisa ter de 8 a 128 caracteres.' });
  if ((req.body || {}).terms_accepted !== true) return res.status(400).json({ error: TERMOS_ERRO });
  const hash = bcrypt.hashSync(String(password), 10);
  let info;
  try {
    info = db.prepare("INSERT INTO customers (name, email, password_hash, phone, terms_version, terms_accepted_at) VALUES (?,?,?,?,?,datetime('now'))")
      .run(String(name).trim().slice(0, 120), em, hash, String(phone || '').trim().slice(0, 30), TERMOS_VERSAO);
  } catch {
    return res.status(400).json({ error: 'Não foi possível criar a conta com este e-mail. Se você já tem conta, faça login.' });
  }
  const c = db.prepare('SELECT * FROM customers WHERE id=?').get(Number(info.lastInsertRowid));
  authLog('customer-signup', em, req);
  res.json({ token: signToken({ kind: 'customer', customer_id: c.id, sv: c.session_version }), customer: customerPublic(c) });
});
app.post('/api/customers/login', (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  if (rateGuard(req, res, 'customer-login', email, 10) || rateGuard(req, res, 'customer-login-ip', '', 30)) return;
  const c = db.prepare('SELECT * FROM customers WHERE email=?').get(email);
  if (!passwordOk((req.body || {}).password, c && c.password_hash)) {
    rateHit(req, 'customer-login', email); rateHit(req, 'customer-login-ip', '');
    authLog('customer-login-falha', email, req);
    return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  }
  rateClear(req, 'customer-login', email);
  res.json({ token: signToken({ kind: 'customer', customer_id: c.id, sv: c.session_version }), customer: customerPublic(c) });
});
// Sair revoga os tokens de cliente antigos (versão de sessão sobe).
app.post('/api/customers/logout', authCustomer, (req, res) => {
  db.prepare('UPDATE customers SET session_version=session_version+1 WHERE id=?').run(req.customer.customer_id);
  res.json({ ok: true });
});
app.get('/api/customers/me', authCustomer, (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id=?').get(req.customer.customer_id);
  res.json({ customer: customerPublic(c) });
});
// Atualiza nome, WhatsApp e endereço salvos (usados para pré-preencher
// o checkout). O endereço também é salvo automaticamente ao pedir.
app.put('/api/customers/me', authCustomer, (req, res) => {
  const b = req.body || {};
  const cur = db.prepare('SELECT * FROM customers WHERE id=?').get(req.customer.customer_id);
  db.prepare('UPDATE customers SET name=?, phone=?, address=? WHERE id=?').run(
    String(b.name ?? cur.name).trim().slice(0, 120) || cur.name,
    String(b.phone ?? cur.phone).trim().slice(0, 30),
    String(b.address ?? cur.address).trim().slice(0, 300),
    req.customer.customer_id);
  const c = db.prepare('SELECT * FROM customers WHERE id=?').get(req.customer.customer_id);
  res.json({ customer: customerPublic(c) });
});
// Apagar a própria conta (LGPD): exige a senha de novo (com limite de
// tentativas). Apaga conta e favoritos; os pedidos antigos são
// ANONIMIZADOS (nome/WhatsApp/endereço removidos, vínculo com a conta
// cortado, token de acompanhamento trocado para o link antigo morrer,
// comentário de avaliação limpo) — assim o relatório de vendas do dono
// continua certo, sem guardar dado pessoal de quem saiu.
// Pedido feito SEM login não tem vínculo com a conta e não é alcançado
// aqui: para esse, o cliente pede ao restaurante (ver /privacidade.html).
app.delete('/api/customers/me', authCustomer, (req, res) => {
  const id = req.customer.customer_id;
  if (rateGuard(req, res, 'customer-delete', String(id), 10)) return;
  const c = db.prepare('SELECT * FROM customers WHERE id=?').get(id);
  if (!passwordOk((req.body || {}).password, c && c.password_hash)) {
    rateHit(req, 'customer-delete', String(id));
    return res.status(401).json({ error: 'Senha incorreta. A conta não foi apagada.' });
  }
  db.exec('BEGIN');
  try {
    const orders = db.prepare('SELECT id FROM orders WHERE customer_id=?').all(id);
    for (const o of orders) {
      db.prepare("UPDATE orders SET customer_id=NULL, customer_name='Cliente removido', customer_phone='', customer_address='', track_token=? WHERE id=?")
        .run(crypto.randomBytes(16).toString('hex'), o.id);
      db.prepare("UPDATE order_ratings SET comment='' WHERE order_id=?").run(o.id);
    }
    db.prepare('DELETE FROM customer_favorites WHERE customer_id=?').run(id);
    db.prepare('DELETE FROM customers WHERE id=?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: 'Não foi possível apagar a conta agora. Tente de novo.' });
  }
  res.json({ ok: true });
});
// Favoritos do cliente neste restaurante (só os dele).
app.get('/api/customers/favorites', authCustomer, (req, res) => {
  const r = publicRestaurant(String(req.query.r || ''));
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const rows = db.prepare('SELECT dish_id FROM customer_favorites WHERE customer_id=? AND restaurant_id=?').all(req.customer.customer_id, r.id);
  res.json({ restaurant_id: r.id, dish_ids: rows.map(x => x.dish_id) });
});
// Liga/desliga um favorito. dish_id precisa existir neste restaurante.
app.post('/api/customers/favorites', authCustomer, (req, res) => {
  const { slug, dish_id } = req.body || {};
  const r = publicRestaurant(String(slug || ''));
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const d = db.prepare('SELECT id FROM dishes WHERE id=? AND restaurant_id=?').get(Number(dish_id), r.id);
  if (!d) return res.status(404).json({ error: 'Prato não encontrado neste restaurante.' });
  const exists = db.prepare('SELECT 1 FROM customer_favorites WHERE customer_id=? AND restaurant_id=? AND dish_id=?').get(req.customer.customer_id, r.id, d.id);
  if (exists) {
    db.prepare('DELETE FROM customer_favorites WHERE customer_id=? AND restaurant_id=? AND dish_id=?').run(req.customer.customer_id, r.id, d.id);
    return res.json({ favorited: false });
  }
  db.prepare('INSERT INTO customer_favorites (customer_id, restaurant_id, dish_id) VALUES (?,?,?)').run(req.customer.customer_id, r.id, d.id);
  res.json({ favorited: true });
});
// Migra os favoritos que estavam só no celular (localStorage) para a
// conta, ao fazer login — sem apagar os que já estavam no servidor.
app.post('/api/customers/favorites/sync', authCustomer, (req, res) => {
  const { slug, dish_ids } = req.body || {};
  const r = publicRestaurant(String(slug || ''));
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const ids = [...new Set((Array.isArray(dish_ids) ? dish_ids : []).map(Number).filter(Boolean))].slice(0, 200);
  const valid = db.prepare(`SELECT id FROM dishes WHERE restaurant_id=? AND id IN (${ids.map(() => '?').join(',') || 'NULL'})`).all(r.id, ...ids);
  for (const d of valid) db.prepare('INSERT OR IGNORE INTO customer_favorites (customer_id, restaurant_id, dish_id) VALUES (?,?,?)').run(req.customer.customer_id, r.id, d.id);
  const rows = db.prepare('SELECT dish_id FROM customer_favorites WHERE customer_id=? AND restaurant_id=?').all(req.customer.customer_id, r.id);
  res.json({ dish_ids: rows.map(x => x.dish_id) });
});
// Histórico do cliente NESTE restaurante: só os pedidos com o
// customer_id dele (pedido sem login não aparece para ninguém).
// Devolve o track_token para o cliente acompanhar o próprio pedido.
app.get('/api/customers/orders', authCustomer, (req, res) => {
  const r = publicRestaurant(String(req.query.r || ''));
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const rows = db.prepare('SELECT * FROM orders WHERE restaurant_id=? AND customer_id=? ORDER BY id DESC LIMIT 50').all(r.id, req.customer.customer_id);
  res.json({ orders: rows.map((o) => ({ id: o.id, status: o.status, type: o.type, total_cents: o.total_cents, created_at: o.created_at, track_token: o.track_token, items: JSON.parse(o.items_json || '[]') })) });
});

// ---------- restaurantes (dono) ----------
app.post('/api/restaurants', authOwner, (req, res) => {
  const { name, slug, staff_pin, color_primary, color_accent, color_background, color_text, font_family, logo_url, mode } = req.body || {};
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Informe o nome do restaurante.' });
  if (!strongPin(staff_pin)) return res.status(400).json({ error: PIN_ERROR });
  const logo = safeUrl(logo_url);
  if (logo === null) return res.status(400).json({ error: 'URL da logo inválida: use http(s) ou um caminho do site.' });
  const bg = themeColor(color_background), tx = themeColor(color_text), font = safeFont(font_family);
  if (bg === null || tx === null) return res.status(400).json({ error: 'Cor inválida: use o seletor de cor (ex.: #0d0b09).' });
  if (!font) return res.status(400).json({ error: 'Fonte inválida. Escolha uma das fontes do editor.' });
  const s = slugify(slug || name);
  const m = mode === 'delivery' ? 'delivery' : 'mesa';
  if (db.prepare('SELECT id FROM restaurants WHERE slug=?').get(s)) return res.status(409).json({ error: 'Este endereço (slug) já está em uso. Escolha outro.' });
  const info = db.prepare('INSERT INTO restaurants (owner_user_id, slug, name, logo_url, color_primary, color_accent, color_background, color_text, font_family, staff_pin_hash, mode) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(req.user.user_id, s, String(name).trim().slice(0, 120), logo, safeColor(color_primary, '#1f6f5c'), safeColor(color_accent, '#c4a35a'), bg, tx, font, bcrypt.hashSync(String(staff_pin), 10), m);
  const id = Number(info.lastInsertRowid);
  // Delivery não tem mesas; restaurante com mesas cria Mesas 01–05.
  if (m === 'mesa') for (let i = 1; i <= 5; i++) db.prepare('INSERT INTO tables_tbl (restaurant_id, label) VALUES (?,?)').run(id, 'Mesa ' + String(i).padStart(2, '0'));
  res.json({ restaurant: { id, slug: s, name, mode: m } });
});
app.get('/api/restaurants/mine', authOwner, (req, res) => {
  const rows = db.prepare('SELECT id, slug, name, logo_url, color_primary, color_accent, color_background, color_text, font_family, mode, created_at FROM restaurants WHERE owner_user_id=? ORDER BY id').all(req.user.user_id);
  res.json({ restaurants: rows });
});
app.put('/api/restaurants/:id', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Este restaurante não é seu.' });
  const { name, color_primary, color_accent, color_background, color_text, font_family, logo_url, staff_pin, mode } = req.body || {};
  // Valida TUDO antes de gravar qualquer campo (PIN fraco não pode
  // acompanhar uma edição que "passou" nos outros campos).
  if (staff_pin && !strongPin(staff_pin)) return res.status(400).json({ error: PIN_ERROR });
  const logo = logo_url !== undefined ? safeUrl(logo_url) : undefined;
  if (logo === null) return res.status(400).json({ error: 'URL da logo inválida: use http(s) ou um caminho do site.' });
  const bg = color_background !== undefined ? themeColor(color_background) : undefined;
  const tx = color_text !== undefined ? themeColor(color_text) : undefined;
  if (bg === null || tx === null) return res.status(400).json({ error: 'Cor inválida: use o seletor de cor (ex.: #0d0b09).' });
  const font = font_family !== undefined ? safeFont(font_family) : undefined;
  if (font_family !== undefined && !font) return res.status(400).json({ error: 'Fonte inválida. Escolha uma das fontes do editor.' });
  const oldLogo = logo !== undefined ? (db.prepare('SELECT logo_url FROM restaurants WHERE id=?').get(id) || {}).logo_url : null;
  if (name) db.prepare('UPDATE restaurants SET name=? WHERE id=?').run(String(name).trim().slice(0, 120), id);
  if (color_primary) db.prepare('UPDATE restaurants SET color_primary=? WHERE id=?').run(safeColor(color_primary, '#1f6f5c'), id);
  if (color_accent) db.prepare('UPDATE restaurants SET color_accent=? WHERE id=?').run(safeColor(color_accent, '#c4a35a'), id);
  if (bg !== undefined) db.prepare('UPDATE restaurants SET color_background=? WHERE id=?').run(bg, id);
  if (tx !== undefined) db.prepare('UPDATE restaurants SET color_text=? WHERE id=?').run(tx, id);
  if (font !== undefined) db.prepare('UPDATE restaurants SET font_family=? WHERE id=?').run(font, id);
  if (logo !== undefined) { db.prepare('UPDATE restaurants SET logo_url=? WHERE id=?').run(logo, id); if (oldLogo && oldLogo !== logo) cleanupUploadIfUnreferenced(oldLogo); }
  if (mode === 'mesa' || mode === 'delivery') db.prepare('UPDATE restaurants SET mode=? WHERE id=?').run(mode, id);
  // Trocar o PIN derruba as sessões da equipe já abertas (versão sobe):
  // quem tinha o PIN antigo não continua dentro com token velho.
  if (staff_pin) db.prepare('UPDATE restaurants SET staff_pin_hash=?, staff_session_version=staff_session_version+1 WHERE id=?').run(bcrypt.hashSync(String(staff_pin), 10), id);
  res.json({ ok: true });
});

// ---------- upload de foto do dono (logo / prato) ----------
// POST /api/restaurants/:id/upload  {kind:'logo'|'dish', dish_id?, apply?, image_base64|data_url}
// Só o DONO daquele restaurante (token de dono + owner_user_id). Equipe,
// cliente e outro dono recebem 403/401. A foto é validada pelos bytes,
// salva em UPLOAD_DIR/<restaurant_id>/ com nome aleatório do servidor e
// devolvida como /uploads/<id>/<arquivo> — é essa URL que o painel grava
// em logo_url/photo_url ao salvar (URL externa continua funcionando).
// Com apply:true (logo) ou dish_id (prato existente), já grava na hora.
app.post('/api/restaurants/:id/upload', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Este restaurante não é seu.' });
  if (rateGuard(req, res, 'upload', String(id), 120)) return;
  rateHit(req, 'upload', String(id));
  const b = req.body || {};
  const kind = b.kind === 'logo' ? 'logo' : b.kind === 'dish' ? 'dish' : null;
  if (!kind) return res.status(400).json({ error: 'Informe se a foto é da logo ou de um prato.' });
  let dish = null;
  if (b.dish_id !== undefined && b.dish_id !== null && b.dish_id !== '') {
    dish = db.prepare('SELECT id, photo_url FROM dishes WHERE id=? AND restaurant_id=?').get(Number(b.dish_id), id);
    if (!dish) return res.status(404).json({ error: 'Prato não encontrado neste restaurante.' });
  }
  let b64 = String(b.image_base64 || b.data_url || '');
  const dataUrl = b64.match(/^data:image\/[a-z0-9.+-]+;base64,(.*)$/is);
  if (dataUrl) b64 = dataUrl[1];
  b64 = b64.replace(/\s+/g, '');
  if (!b64 || b64.length > Math.ceil(UPLOAD_MAX_BYTES * 4 / 3) + 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return res.status(400).json({ error: 'Foto inválida ou grande demais (máximo 5 MB). Escolha outra foto.' });
  }
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > UPLOAD_MAX_BYTES) {
    return res.status(413).json({ error: 'Foto grande demais (máximo 5 MB). Escolha outra foto.' });
  }
  const img = detectImage(buf);
  if (!img) return res.status(400).json({ error: 'Isso não é uma foto válida. Envie uma imagem JPEG, PNG, WebP ou GIF da galeria.' });
  if (img.error) return res.status(400).json({ error: img.error });
  const usage = uploadUsage(id);
  if (usage.files >= UPLOAD_MAX_FILES || usage.bytes + buf.length > UPLOAD_MAX_TOTAL) {
    return res.status(413).json({ error: 'Limite de fotos deste restaurante atingido. Apague pratos/fotos antigas e tente de novo.' });
  }
  const dir = uploadDirFor(id);
  fs.mkdirSync(dir, { recursive: true });
  const name = crypto.randomBytes(16).toString('hex') + '.' + img.ext;
  try { fs.writeFileSync(path.join(dir, name), buf, { flag: 'wx' }); }
  catch { return res.status(500).json({ error: 'Não foi possível salvar a foto agora. Tente de novo.' }); }
  const url = '/uploads/' + id + '/' + name;
  let applied = false;
  if (kind === 'logo' && b.apply) {
    const old = (db.prepare('SELECT logo_url FROM restaurants WHERE id=?').get(id) || {}).logo_url;
    db.prepare('UPDATE restaurants SET logo_url=? WHERE id=?').run(url, id);
    if (old && old !== url) cleanupUploadIfUnreferenced(old);
    applied = true;
  } else if (kind === 'dish' && dish) {
    db.prepare('UPDATE dishes SET photo_url=? WHERE id=? AND restaurant_id=?').run(url, dish.id, id);
    if (dish.photo_url && dish.photo_url !== url) cleanupUploadIfUnreferenced(dish.photo_url);
    applied = true;
  }
  res.json({ ok: true, url, kind, applied, bytes: buf.length, width: img.width || null, height: img.height || null });
});
// Foto enviada, pública para o cardápio mostrar. Nome estrito (32 hex +
// extensão de imagem) e pasta do restaurante: sem travessia de caminho,
// sem listar pasta, sem servir outro tipo de arquivo.
app.get('/uploads/:rid/:file', (req, res) => {
  const rid = String(req.params.rid || ''), file = String(req.params.file || '');
  if (!/^\d+$/.test(rid) || !/^[a-f0-9]{32}\.(jpg|png|webp|gif)$/.test(file)) {
    return res.status(404).json({ error: 'Foto não encontrada.' });
  }
  const full = path.join(UPLOAD_DIR, rid, file);
  if (!full.startsWith(path.join(UPLOAD_DIR, rid) + path.sep) || !fs.existsSync(full)) {
    return res.status(404).json({ error: 'Foto não encontrada.' });
  }
  res.setHeader('Content-Type', UPLOAD_TYPES[file.split('.').pop()]);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('Content-Disposition', 'inline');
  res.sendFile(full);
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
  if (!String(d.name || '').trim() || d.price_cents === undefined) return res.status(400).json({ error: 'Informe nome e preço do prato.' });
  const photo = safeUrl(d.photo_url), video = safeUrl(d.video_url);
  if (photo === null || video === null) return res.status(400).json({ error: 'URL de foto/vídeo inválida: use http(s) ou um caminho do site.' });
  const price = Math.round(Number(d.price_cents));
  if (!Number.isFinite(price) || price < 0 || price > 100000000) return res.status(400).json({ error: 'Preço inválido.' });
  const info = db.prepare('INSERT INTO dishes (restaurant_id, name, description, price_cents, promo_price_cents, photo_url, video_url, category, sort_order) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, String(d.name).trim().slice(0, 160), String(d.description || '').slice(0, 600), price, Math.max(0, Math.round(Number(d.promo_price_cents || 0)) || 0), photo, video, String(d.category || 'Pratos').trim().slice(0, 60) || 'Pratos', Number(d.sort_order || 0) || 0);
  res.json({ dish: dishRow(db.prepare('SELECT * FROM dishes WHERE id=?').get(Number(info.lastInsertRowid))) });
});
app.put('/api/restaurants/:id/dishes/:dishId', authOwner, (req, res) => {
  const id = Number(req.params.id), dishId = Number(req.params.dishId);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  const d = req.body || {};
  const cur = db.prepare('SELECT * FROM dishes WHERE id=? AND restaurant_id=?').get(dishId, id);
  if (!cur) return res.status(404).json({ error: 'Prato não encontrado neste restaurante.' });
  const photo = d.photo_url !== undefined ? safeUrl(d.photo_url) : cur.photo_url;
  const video = d.video_url !== undefined ? safeUrl(d.video_url) : cur.video_url;
  if (photo === null || video === null) return res.status(400).json({ error: 'URL de foto/vídeo inválida: use http(s) ou um caminho do site.' });
  const price = d.price_cents !== undefined ? Math.round(Number(d.price_cents)) : cur.price_cents;
  if (!Number.isFinite(price) || price < 0 || price > 100000000) return res.status(400).json({ error: 'Preço inválido.' });
  db.prepare('UPDATE dishes SET name=?, description=?, price_cents=?, promo_price_cents=?, photo_url=?, video_url=?, category=?, active=? WHERE id=?')
    .run(String(d.name ?? cur.name).trim().slice(0, 160) || cur.name, String(d.description ?? cur.description).slice(0, 600), price, d.promo_price_cents !== undefined ? Math.max(0, Math.round(Number(d.promo_price_cents || 0)) || 0) : cur.promo_price_cents, photo, video, String(d.category ?? cur.category).trim().slice(0, 60) || 'Pratos', d.active !== undefined ? (d.active ? 1 : 0) : cur.active, dishId);
  if (cur.photo_url && cur.photo_url !== photo) cleanupUploadIfUnreferenced(cur.photo_url);
  res.json({ ok: true });
});
app.delete('/api/restaurants/:id/dishes/:dishId', authOwner, (req, res) => {
  const id = Number(req.params.id), dishId = Number(req.params.dishId);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  const cur = db.prepare('SELECT photo_url FROM dishes WHERE id=? AND restaurant_id=?').get(dishId, id);
  db.prepare('DELETE FROM dishes WHERE id=? AND restaurant_id=?').run(dishId, id);
  if (cur && cur.photo_url) cleanupUploadIfUnreferenced(cur.photo_url);
  res.json({ ok: true });
});
app.get('/api/restaurants/:id/tables', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  res.json({ tables: db.prepare('SELECT id, label FROM tables_tbl WHERE restaurant_id=? ORDER BY id').all(id) });
});

// ---------- equipe (PIN) ----------
// PIN é o alvo clássico de força bruta: 10 erros em 15 min por
// IP+restaurante bloqueia (nem o PIN certo entra durante o bloqueio).
function staffLogin(req, res, r, target) {
  if (rateGuard(req, res, 'staff-pin', target, 10) || rateGuard(req, res, 'staff-pin-ip', '', 30)) return;
  if (!passwordOk((req.body || {}).pin, r && r.staff_pin_hash)) {
    rateHit(req, 'staff-pin', target); rateHit(req, 'staff-pin-ip', '');
    authLog('staff-pin-falha', '', req);
    return res.status(401).json({ error: 'PIN incorreto.' });
  }
  rateClear(req, 'staff-pin', target);
  res.json({ token: signToken({ kind: 'staff', restaurant_id: r.id, sv: r.staff_session_version }), restaurant: { id: r.id, slug: r.slug, name: r.name } });
}
app.post('/api/restaurants/:id/staff-login', (req, res) => {
  const id = Number(req.params.id);
  staffLogin(req, res, db.prepare('SELECT * FROM restaurants WHERE id=?').get(id), 'id:' + id);
});
// Login da equipe pelo slug (o que o painel usa: /api/public/r/:slug/staff-login)
app.post('/api/public/r/:slug/staff-login', (req, res) => {
  staffLogin(req, res, db.prepare('SELECT * FROM restaurants WHERE slug=?').get(req.params.slug), 'slug:' + req.params.slug);
});

// ---------- pedidos: dono ou equipe, sempre do MESMO restaurante ----------
function ordersHandler(req, res) {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso a este restaurante.' });
  const rows = db.prepare('SELECT * FROM orders WHERE restaurant_id=? AND (archived IS NULL OR archived=0) ORDER BY id DESC LIMIT 100').all(id);
  res.json({ orders: rows.map(orderWithDetails) });
}
app.get('/api/restaurants/:id/orders', authOwner, ordersHandler);

// ---------- campanhas de tráfego pago (dono) ----------
// Gasto registrado pelo dono por campanha/período, para CPA e ROAS.
// A campanha é ligada às visitas/pedidos pela origem (source) e, quando
// informada, pela utm_campaign — assim o relatório cruza gasto com os
// pedidos que vieram daquela origem/campanha.
app.get('/api/restaurants/:id/campaigns', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso a este restaurante.' });
  res.json({ campaigns: db.prepare('SELECT * FROM ad_campaigns WHERE restaurant_id=? ORDER BY id DESC').all(id) });
});
app.post('/api/restaurants/:id/campaigns', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso a este restaurante.' });
  const b = req.body || {};
  if (!String(b.name || '').trim()) return res.status(400).json({ error: 'Informe o nome da campanha.' });
  const spend = Math.max(0, Math.round(Number(b.spend_cents || 0)));
  const u = normUtm({ source: b.source, medium: b.medium, campaign: b.campaign });
  const start = cleanDate(b.start_date), end = cleanDate(b.end_date);
  if (start && end && start > end) return res.status(400).json({ error: 'Período inválido: início depois do fim.' });
  const info = db.prepare('INSERT INTO ad_campaigns (restaurant_id, name, source, medium, campaign, spend_cents, start_date, end_date) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, String(b.name).trim().slice(0, 120), u.source, u.medium, u.campaign, spend, start, end);
  res.json({ campaign: db.prepare('SELECT * FROM ad_campaigns WHERE id=?').get(Number(info.lastInsertRowid)) });
});
app.delete('/api/restaurants/:id/campaigns/:campaignId', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso a este restaurante.' });
  db.prepare('DELETE FROM ad_campaigns WHERE id=? AND restaurant_id=?').run(Number(req.params.campaignId), id);
  res.json({ ok: true });
});

// ---------- relatórios do dono ----------
// GET /api/restaurants/:id/report?period=today|7d|30d|month&from=YYYY-MM-DD&to=YYYY-MM-DD
// Autenticada (token do dono) e filtrada por restaurant_id — nunca expõe
// dados de outro restaurante. Datas usam date(created_at); created_at é
// gravado em UTC pelo SQLite (datetime('now')), então o "dia" do relatório
// é o dia UTC do pedido. Pedidos de chamar garçom / pedir a conta
// (type call_waiter/bill, total 0) não entram nas vendas; cancelados não
// entram no faturamento, mas são contados à parte.
app.get('/api/restaurants/:id/report', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso a este restaurante.' });
  const iso = (d) => d.toISOString().slice(0, 10);
  const now = new Date();
  const period = String(req.query.period || '7d');
  let from, to;
  const qFrom = String(req.query.from || ''), qTo = String(req.query.to || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(qFrom) && /^\d{4}-\d{2}-\d{2}$/.test(qTo) && qFrom <= qTo) {
    from = qFrom; to = qTo;
  } else if (period === 'today') {
    from = to = iso(now);
  } else if (period === 'month') {
    from = iso(now).slice(0, 8) + '01'; to = iso(now);
  } else if (period === '30d') {
    const d = new Date(now); d.setUTCDate(d.getUTCDate() - 29); from = iso(d); to = iso(now);
  } else {
    const d = new Date(now); d.setUTCDate(d.getUTCDate() - 6); from = iso(d); to = iso(now);
  }
  const rows = db.prepare('SELECT * FROM orders WHERE restaurant_id=? AND date(created_at) BETWEEN ? AND ? ORDER BY id').all(id, from, to);
  const isSale = (o) => o.type === 'order' || o.type === 'delivery';
  const sales = rows.filter(isSale);
  const valid = sales.filter((o) => o.status !== 'cancelado');
  const cancelled = sales.filter((o) => o.status === 'cancelado').length;
  const revenue = valid.reduce((a, o) => a + (o.total_cents || 0), 0);
  // Pedidos por dia: preenche todos os dias do período, mesmo sem pedido.
  const dayMap = {};
  for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    dayMap[iso(d)] = { date: iso(d), orders: 0, revenue_cents: 0 };
  }
  for (const o of valid) {
    const day = String(o.created_at).slice(0, 10);
    if (dayMap[day]) { dayMap[day].orders += 1; dayMap[day].revenue_cents += o.total_cents || 0; }
  }
  // Pratos mais vendidos (nome, quantidade, valor) — a partir de items_json.
  const dishMap = {};
  for (const o of valid) {
    let items = [];
    try { items = JSON.parse(o.items_json || '[]'); } catch { items = []; }
    for (const it of items) {
      const k = it.name || 'Prato';
      dishMap[k] = dishMap[k] || { name: k, qty: 0, revenue_cents: 0 };
      dishMap[k].qty += Number(it.qty || 1);
      dishMap[k].revenue_cents += (Number(it.price_cents || 0) * Number(it.qty || 1));
    }
  }
  const topDishes = Object.values(dishMap).sort((a, b) => b.qty - a.qty || b.revenue_cents - a.revenue_cents).slice(0, 5);
  // Horários de pico: pedidos por hora (0–23, hora UTC do created_at).
  const hourMap = {};
  for (const o of valid) {
    const h = Number(String(o.created_at).slice(11, 13));
    hourMap[h] = (hourMap[h] || 0) + 1;
  }
  const byHour = Object.entries(hourMap).map(([h, orders]) => ({ hour: Number(h), orders })).sort((a, b) => a.hour - b.hour);
  // Forma de pagamento (delivery) e pedidos por status.
  const payMap = {};
  for (const o of valid) {
    const k = o.payment_method || 'Não informado';
    payMap[k] = payMap[k] || { payment: k, orders: 0, revenue_cents: 0 };
    payMap[k].orders += 1; payMap[k].revenue_cents += o.total_cents || 0;
  }
  const statusMap = {};
  for (const o of sales) statusMap[o.status] = (statusMap[o.status] || 0) + 1;
  // ---------- tráfego pago ----------
  // Visitas ao cardápio no período, agrupadas por origem (source).
  const visitRows = db.prepare("SELECT source, medium, campaign, COUNT(*) AS visits FROM menu_visits WHERE restaurant_id=? AND date(created_at) BETWEEN ? AND ? GROUP BY source, medium, campaign").all(id, from, to);
  // Campanhas cujo período cruza o relatório (sem datas = sempre vale).
  const campaigns = db.prepare("SELECT * FROM ad_campaigns WHERE restaurant_id=? AND (start_date IS NULL OR start_date = '' OR start_date <= ?) AND (end_date IS NULL OR end_date = '' OR end_date >= ?) ORDER BY id DESC").all(id, to, from);
  const srcOf = (o) => String(o.utm_source || '').trim().toLowerCase() || 'direto';
  const campOf = (o) => String(o.utm_campaign || '').trim();
  const visitsBySource = {}, visitsByCamp = {};
  for (const v of visitRows) {
    visitsBySource[v.source] = (visitsBySource[v.source] || 0) + v.visits;
    const ck = v.source + '|' + (v.campaign || '');
    visitsByCamp[ck] = (visitsByCamp[ck] || 0) + v.visits;
  }
  const ordersBySource = {}, revenueBySource = {}, ordersByCamp = {}, revenueByCamp = {};
  for (const o of valid) {
    const s = srcOf(o), ck = s + '|' + campOf(o);
    ordersBySource[s] = (ordersBySource[s] || 0) + 1;
    revenueBySource[s] = (revenueBySource[s] || 0) + (o.total_cents || 0);
    ordersByCamp[ck] = (ordersByCamp[ck] || 0) + 1;
    revenueByCamp[ck] = (revenueByCamp[ck] || 0) + (o.total_cents || 0);
  }
  const spendBySource = {};
  for (const c of campaigns) spendBySource[c.source] = (spendBySource[c.source] || 0) + (c.spend_cents || 0);
  const trafficRow = (source, visits, orders, revenue, spend) => ({
    source, visits, orders, revenue_cents: revenue, spend_cents: spend,
    conversion: visits > 0 ? Number((orders / visits).toFixed(4)) : null,
    cpa_cents: orders > 0 && spend > 0 ? Math.round(spend / orders) : null,
    roas: spend > 0 ? Number((revenue / spend).toFixed(2)) : null,
  });
  const sources = [...new Set([...Object.keys(visitsBySource), ...Object.keys(ordersBySource), ...Object.keys(spendBySource)])].sort();
  const traffic = {
    by_source: sources.map((s) => trafficRow(s, visitsBySource[s] || 0, ordersBySource[s] || 0, revenueBySource[s] || 0, spendBySource[s] || 0)),
    campaigns: campaigns.map((c) => {
      // Métrica da campanha: visitas/pedidos da mesma origem e, se a
      // campanha tem utm_campaign, só os daquela campanha.
      const ck = c.source + '|' + (c.campaign || '');
      const visits = c.campaign ? (visitsByCamp[ck] || 0) : (visitsBySource[c.source] || 0);
      const ord = c.campaign ? (ordersByCamp[ck] || 0) : (ordersBySource[c.source] || 0);
      const rev = c.campaign ? (revenueByCamp[ck] || 0) : (revenueBySource[c.source] || 0);
      return { id: c.id, name: c.name, source: c.source, campaign: c.campaign, start_date: c.start_date, end_date: c.end_date, ...trafficRow(c.source, visits, ord, rev, c.spend_cents || 0) };
    }),
  };
  const totVisits = Object.values(visitsBySource).reduce((a, b) => a + b, 0);
  const totSpend = campaigns.reduce((a, c) => a + (c.spend_cents || 0), 0);
  traffic.total = trafficRow('total', totVisits, valid.length, revenue, totSpend);
  // ---------- avaliações (só delivery) ----------
  // Média de estrelas das avaliações feitas no período, com a
  // distribuição de 1 a 5 estrelas. A avaliação é do pedido entregue,
  // então a data usada é a da avaliação (created_at).
  const ratingRows = db.prepare('SELECT stars FROM order_ratings WHERE restaurant_id=? AND date(created_at) BETWEEN ? AND ?').all(id, from, to);
  const ratingDist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const rr of ratingRows) if (ratingDist[rr.stars] !== undefined) ratingDist[rr.stars] += 1;
  const ratings = {
    count: ratingRows.length,
    avg: ratingRows.length ? Number((ratingRows.reduce((a, rr) => a + rr.stars, 0) / ratingRows.length).toFixed(1)) : null,
    distribution: ratingDist,
  };
  res.json({
    restaurant_id: id, from, to, period,
    totals: {
      orders: valid.length,
      revenue_cents: revenue,
      avg_ticket_cents: valid.length ? Math.round(revenue / valid.length) : 0,
      cancelled,
      calls: rows.filter((o) => o.type === 'call_waiter').length,
      bills: rows.filter((o) => o.type === 'bill').length,
    },
    by_day: Object.values(dayMap),
    top_dishes: topDishes,
    by_hour: byHour,
    by_payment: Object.values(payMap).sort((a, b) => b.orders - a.orders),
    by_status: Object.entries(statusMap).map(([status, orders]) => ({ status, orders })),
    ratings,
    traffic,
  });
});
// A equipe usa /api/staff/orders (token de PIN) — ver abaixo.
function updateOrderStatus(req, res, restaurantId) {
  let status = normalizeStatus(req.body && req.body.status);
  if (!status) return res.status(400).json({ error: 'Status inválido.' });
  const orderId = Number(req.params.orderId);
  const cur = db.prepare('SELECT id, status, type FROM orders WHERE id=? AND restaurant_id=?').get(orderId, restaurantId);
  if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
  // Acompanhamento de preparo é SÓ para delivery. Pedidos de mesa
  // (e chamar garçom / pedir a conta) continuam no modelo antigo:
  // só 'open' (aberto) e 'attended' (atendido).
  if (cur.type !== 'delivery') {
    if (!['open', 'attended'].includes(status)) return res.status(400).json({ error: 'Pedidos de mesa só podem ser marcados como atendidos.' });
  } else {
    if (status === 'attended') return res.status(400).json({ error: 'Delivery usa entregue, não atendido.' });
    if (status === 'open') status = 'recebido'; // 'open' antigo = 'recebido' no delivery
  }
  // Tempo estimado de entrega: só faz sentido no delivery a caminho.
  // A equipe informa (a entrega física é do parceiro, ex.: iFood) ao
  // avançar para 'saiu_para_entrega' — e pode corrigir depois, com o
  // pedido já a caminho, mandando o mesmo status com outro tempo.
  // Sem o campo, o tempo guardado não muda (pedidos antigos ficam sem).
  let estimatedMinutes = null;
  if (req.body && req.body.estimated_minutes !== undefined && req.body.estimated_minutes !== null && req.body.estimated_minutes !== '') {
    if (cur.type !== 'delivery' || status !== 'saiu_para_entrega') {
      return res.status(400).json({ error: 'O tempo estimado só pode ser informado quando o pedido sai para entrega.' });
    }
    estimatedMinutes = Number(req.body.estimated_minutes);
    if (!Number.isInteger(estimatedMinutes) || estimatedMinutes < 1 || estimatedMinutes > 240) {
      return res.status(400).json({ error: 'Informe o tempo estimado em minutos (de 1 a 240).' });
    }
  }
  if (cur.status !== status) {
    db.prepare('UPDATE orders SET status=? WHERE id=? AND restaurant_id=?').run(status, orderId, restaurantId);
    if (cur.type === 'delivery') recordHistory(orderId, status);
  }
  if (estimatedMinutes !== null) {
    db.prepare('UPDATE orders SET estimated_minutes=? WHERE id=? AND restaurant_id=?').run(estimatedMinutes, orderId, restaurantId);
  }
  const saved = db.prepare('SELECT estimated_minutes FROM orders WHERE id=? AND restaurant_id=?').get(orderId, restaurantId);
  res.json({ ok: true, status, estimated_minutes: saved ? saved.estimated_minutes : null });
}
app.patch('/api/restaurants/:id/orders/:orderId', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  updateOrderStatus(req, res, id);
});
// Sessão da equipe: confirma (no servidor) que o token do PIN ainda
// vale e diz de qual restaurante ele é — sem devolver pedido nenhum.
// É o que a página inicial usa para mostrar "continua logado no
// painel" e o botão de voltar ao painel sem pedir o PIN de novo.
app.get('/api/staff/me', authStaffOrOwner, (req, res) => {
  const r = db.prepare('SELECT id, slug, name, mode FROM restaurants WHERE id=?').get(Number(req.staff.restaurant_id));
  if (!r) return res.status(401).json({ error: 'Acesso da equipe: senha necessária ou incorreta.' });
  res.json({ restaurant: r });
});
// Versão da equipe (token staff) para listar/atualizar pedidos:
app.get('/api/staff/orders', authStaffOrOwner, (req, res) => {
  const id = Number(req.staff.restaurant_id);
  const rows = db.prepare('SELECT * FROM orders WHERE restaurant_id=? AND (archived IS NULL OR archived=0) ORDER BY id DESC LIMIT 100').all(id);
  res.json({ orders: rows.map(orderWithDetails) });
});
app.patch('/api/staff/orders/:orderId', authStaffOrOwner, (req, res) => {
  updateOrderStatus(req, res, Number(req.staff.restaurant_id));
});
// Arquivar pedido — NÃO apaga de verdade. O pedido some do painel, mas
// continua no banco e entra no relatório de vendas/métricas do mês.
// Só pedido já finalizado (atendido/entregue/cancelado), nunca aberto.
// "Limpar atendidos de hoje" arquiva só os finalizados de hoje, por dia,
// para não confundir com os de outros dias.
const TERMINAL_STATUSES = ['entregue', 'cancelado', 'atendido', 'attended'];
function archiveOrder(req, res, restaurantId) {
  const orderId = Number(req.params.orderId);
  const cur = db.prepare('SELECT id, status FROM orders WHERE id=? AND restaurant_id=?').get(orderId, restaurantId);
  if (!cur) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (!TERMINAL_STATUSES.includes(cur.status)) return res.status(400).json({ error: 'Só é possível arquivar pedidos já finalizados.' });
  db.prepare('UPDATE orders SET archived=1 WHERE id=? AND restaurant_id=?').run(orderId, restaurantId);
  res.json({ ok: true });
}
function archiveToday(req, res, restaurantId) {
  const info = db.prepare("UPDATE orders SET archived=1 WHERE restaurant_id=? AND date(created_at)=date('now') AND status IN ('entregue','cancelado','atendido','attended') AND (archived IS NULL OR archived=0)").run(restaurantId);
  res.json({ ok: true, archived: info.changes });
}
app.post('/api/staff/orders/:orderId/archive', authStaffOrOwner, (req, res) => {
  archiveOrder(req, res, Number(req.staff.restaurant_id));
});
app.post('/api/staff/orders/archive-today', authStaffOrOwner, (req, res) => {
  archiveToday(req, res, Number(req.staff.restaurant_id));
});
app.post('/api/restaurants/:id/orders/:orderId/archive', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  archiveOrder(req, res, id);
});
app.post('/api/restaurants/:id/orders/archive-today', authOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!checkRestaurantAccess(req, id)) return res.status(403).json({ error: 'Sem acesso.' });
  archiveToday(req, res, id);
});

// ---------- notificação push da equipe ----------
// A chave pública VAPID (o navegador precisa dela para criar a
// inscrição). Sem chaves no servidor, devolve 503 e o painel mostra
// que o push não está configurado.
app.get('/api/public/push-key', (req, res) => {
  if (!pushEnabled) return res.status(503).json({ error: 'Notificações push não configuradas no servidor.' });
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});
// Inscreve ESTE aparelho/navegador para receber push deste restaurante.
// Só com o token da equipe (PIN) — a inscrição fica presa ao
// restaurant_id do token, nunca ao de outro restaurante.
app.post('/api/staff/push/subscribe', authStaffOrOwner, (req, res) => {
  if (!pushEnabled) return res.status(503).json({ error: 'Notificações push não configuradas no servidor.' });
  const sub = (req.body || {}).subscription || {};
  if (!sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return res.status(400).json({ error: 'Inscrição push inválida.' });
  // Endpoint de push é sempre https do navegador; chaves têm tamanho
  // conhecido — teto evita gravar lixo gigante no banco.
  let endpointOk = false;
  try { endpointOk = new URL(String(sub.endpoint)).protocol === 'https:'; } catch {}
  if (!endpointOk || String(sub.endpoint).length > 500 || String(sub.keys.p256dh).length > 200 || String(sub.keys.auth).length > 200) {
    return res.status(400).json({ error: 'Inscrição push inválida.' });
  }
  db.prepare(`INSERT INTO push_subscriptions (restaurant_id, endpoint, p256dh, auth) VALUES (?,?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET restaurant_id=excluded.restaurant_id, p256dh=excluded.p256dh, auth=excluded.auth, created_at=datetime('now')`)
    .run(Number(req.staff.restaurant_id), String(sub.endpoint), String(sub.keys.p256dh), String(sub.keys.auth));
  res.json({ ok: true });
});
app.post('/api/staff/push/unsubscribe', authStaffOrOwner, (req, res) => {
  const ep = String((req.body || {}).endpoint || '');
  if (ep) db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND restaurant_id=?').run(ep, Number(req.staff.restaurant_id));
  res.json({ ok: true });
});
app.get('/api/staff/push/status', authStaffOrOwner, (req, res) => {
  res.json({ configured: pushEnabled });
});

// ---------- público: cardápio do cliente ----------
app.get('/api/public/r/:slug', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const dishes = db.prepare('SELECT * FROM dishes WHERE restaurant_id=? AND active=1 ORDER BY sort_order, id').all(r.id).map(dishRow);
  const tables = db.prepare('SELECT label FROM tables_tbl WHERE restaurant_id=? ORDER BY id').all(r.id).map(t => t.label);
  res.json({ restaurant: r, dishes, tables });
});
// Visita ao cardápio público (para o relatório de tráfego pago).
// Uma linha por carregamento do cardápio, com a origem (UTM) da URL.
// Sem autenticação — é só contagem por restaurante, sem dados pessoais.
// Avaliação média por prato (pública, só leitura).
// A avaliação é do PEDIDO entregue (1–5 estrelas); aqui ela é agregada
// para cada prato que estava naquele pedido — ou seja, a nota mostrada
// num prato é a média das avaliações dos pedidos que incluíam aquele
// prato. Prato sem nenhum pedido avaliado não aparece (o cardápio
// mostra "Novo" em vez de inventar uma nota).
app.get('/api/public/r/:slug/dish-ratings', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const rows = db.prepare('SELECT o.items_json, rt.stars FROM orders o JOIN order_ratings rt ON rt.order_id=o.id WHERE o.restaurant_id=?').all(r.id);
  const agg = {};
  for (const row of rows) {
    let items = [];
    try { items = JSON.parse(row.items_json || '[]'); } catch { items = []; }
    for (const it of items) {
      const id = Number(it.dish_id);
      if (!id) continue;
      agg[id] = agg[id] || { sum: 0, count: 0 };
      agg[id].sum += Number(row.stars) || 0;
      agg[id].count += 1;
    }
  }
  const ratings = {};
  for (const [id, a] of Object.entries(agg)) ratings[id] = { avg: Number((a.sum / a.count).toFixed(1)), count: a.count };
  res.json({ ratings });
});
app.post('/api/public/r/:slug/visit', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  if (rateGuard(req, res, 'visit', req.params.slug, 120, 10 * 60 * 1000)) return;
  rateHit(req, 'visit', req.params.slug);
  const u = normUtm(req.body || {});
  db.prepare('INSERT INTO menu_visits (restaurant_id, source, medium, campaign) VALUES (?,?,?,?)').run(r.id, u.source, u.medium, u.campaign);
  res.json({ ok: true });
});
app.post('/api/public/r/:slug/orders', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  if (r.blocked) return res.status(403).json({ error: BLOCKED_ERROR });
  // Anti-spam de pedido falso (cada pedido dispara push na equipe):
  // 30 pedidos em 10 min por IP neste restaurante já é muito acima do
  // uso real de uma pessoa/mesa.
  if (rateGuard(req, res, 'public-order', req.params.slug, 30, 10 * 60 * 1000)) return;
  rateHit(req, 'public-order', req.params.slug);
  // Pedido SEM login continua funcionando. Com login (token de cliente
  // no Authorization), o pedido fica vinculado à conta — é o que alimenta
  // o histórico do cliente. Token inválido é ignorado (vira pedido de
  // visitante), nunca bloqueia o pedido.
  let customerId = null;
  const cp = verifyToken((req.headers.authorization || '').replace(/^Bearer /i, ''));
  if (cp && cp.kind === 'customer' && cp.customer_id) {
    const c = db.prepare('SELECT id FROM customers WHERE id=?').get(cp.customer_id);
    if (c) customerId = c.id;
  }
  const { table_label, items, delivery } = req.body || {};
  if (!Array.isArray(items) || !items.length || items.length > 50) return res.status(400).json({ error: 'Pedido vazio ou grande demais.' });
  const isDelivery = r.mode === 'delivery';
  // O tipo do pedido vem do MODO do restaurante, nunca do cliente:
  // mesa não vira delivery (nem call_waiter/bill) por injeção no body.
  const orderType = isDelivery ? 'delivery' : 'order';
  const tableLabel = isDelivery ? 'Delivery' : (String(table_label || 'Mesa 01').trim().slice(0, 30) || 'Mesa 01');
  // Delivery: nome, WhatsApp, endereço e pagamento são obrigatórios.
  let cust = { name: '', phone: '', address: '', payment: '' };
  if (isDelivery) {
    const d = delivery || {};
    const pay = String(d.payment || '').toLowerCase();
    const payMap = { pix: 'Pix', cartao: 'Cartão na entrega', dinheiro: 'Dinheiro' };
    if (!String(d.name || '').trim() || String(d.phone || '').replace(/\D/g, '').length < 8 || !String(d.address || '').trim() || !payMap[pay]) {
      return res.status(400).json({ error: 'Informe nome, WhatsApp, endereço de entrega e forma de pagamento.' });
    }
    cust = { name: String(d.name).trim().slice(0, 120), phone: String(d.phone).trim().slice(0, 30), address: String(d.address).trim().slice(0, 300), payment: payMap[pay] };
  }
  let total = 0; const norm = [];
  for (const it of items) {
    const d = db.prepare('SELECT * FROM dishes WHERE id=? AND restaurant_id=? AND active=1').get(Number(it.dish_id), r.id);
    if (!d) return res.status(400).json({ error: 'Prato inválido para este restaurante.' });
    const qty = Number(it.qty === undefined ? 1 : it.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) return res.status(400).json({ error: 'Quantidade inválida.' });
    const unit = effectivePrice(d);
    total += unit * qty;
    norm.push({ dish_id: d.id, name: d.name, qty, price_cents: unit });
  }
  const trackToken = crypto.randomBytes(16).toString('hex');
  // Origem do pedido: a UTM que o cliente trouxe ao abrir o cardápio
  // (o cardápio guarda na sessão e envia junto com o pedido).
  const utm = normUtm((req.body || {}).utm || {});
  // Acompanhamento é SÓ delivery: pedido de mesa nasce 'open', como
  // sempre, sem status de preparo nem histórico. Delivery nasce 'recebido'.
  const initialStatus = isDelivery ? 'recebido' : 'open';
  const info = db.prepare('INSERT INTO orders (restaurant_id, table_label, type, items_json, total_cents, status, track_token, customer_name, customer_phone, customer_address, payment_method, utm_source, utm_medium, utm_campaign, customer_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(r.id, tableLabel, orderType, JSON.stringify(norm), total, initialStatus, trackToken, cust.name, cust.phone, cust.address, cust.payment, utm.source, utm.medium, utm.campaign, customerId);
  if (isDelivery) recordHistory(Number(info.lastInsertRowid), 'recebido');
  // Cliente logado: salva o WhatsApp/endereço do pedido no perfil, para
  // o próximo checkout já vir pré-preenchido.
  if (customerId && isDelivery) db.prepare('UPDATE customers SET phone=?, address=? WHERE id=?').run(cust.phone, cust.address, customerId);
  // Push para a equipe (em segundo plano, não bloqueia a resposta).
  notifyNewOrder(r, { id: Number(info.lastInsertRowid), type: orderType, items: norm, total_cents: total, table_label: tableLabel });
  res.json({ ok: true, order_id: Number(info.lastInsertRowid), total_cents: total, track_token: trackToken });
});
app.post('/api/public/r/:slug/call', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  if (r.blocked) return res.status(403).json({ error: BLOCKED_ERROR });
  if (r.mode === 'delivery') return res.status(400).json({ error: 'Delivery não tem chamar garçom nem pedir a conta.' });
  if (rateGuard(req, res, 'public-call', req.params.slug, 20, 10 * 60 * 1000)) return;
  rateHit(req, 'public-call', req.params.slug);
  const { table_label, type } = req.body || {};
  if (!['call_waiter', 'bill'].includes(type)) return res.status(400).json({ error: 'Tipo inválido.' });
  const label = String(table_label || 'Mesa 01').trim().slice(0, 30) || 'Mesa 01';
  const info = db.prepare('INSERT INTO orders (restaurant_id, table_label, type, items_json, total_cents, status, track_token) VALUES (?,?,?,?,0,?,?)')
    .run(r.id, label, type, '[]', 'open', crypto.randomBytes(16).toString('hex'));
  notifyNewOrder(r, { id: Number(info.lastInsertRowid), type, items: [], total_cents: 0, table_label: label });
  res.json({ ok: true, order_id: Number(info.lastInsertRowid) });
});

// ---------- acompanhamento público do pedido ----------
// GET /api/public/r/:slug/orders/:orderId?t=<track_token>
// Só mostra AQUELE pedido, e só com o token que veio na confirmação do
// pedido. Sem token (ou token errado) não devolve nada do cliente —
// assim um pedido não expõe nome, telefone e endereço de outro cliente,
// nem pedidos de outros restaurantes.
function trackTokenOk(o, token) {
  const t = String(token || '');
  return !!o.track_token && t.length === o.track_token.length &&
    crypto.timingSafeEqual(Buffer.from(t), Buffer.from(o.track_token));
}
app.get('/api/public/r/:slug/orders/:orderId', (req, res) => {
  const r = publicRestaurant(req.params.slug);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND restaurant_id=?').get(Number(req.params.orderId), r.id);
  if (!o) return res.status(404).json({ error: 'Pedido não encontrado.' });
  // Acompanhamento é SÓ delivery: pedido de mesa não tem tela de acompanhamento.
  if (o.type !== 'delivery') return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (!trackTokenOk(o, req.query.t)) return res.status(403).json({ error: 'Link de acompanhamento inválido.' });
  // Minimização: a tela pública recebe só o que mostra — sem telefone,
  // sem customer_id, sem UTM, sem o próprio token de volta.
  const full = orderWithDetails(o);
  const order = {
    id: full.id, status: full.status, type: full.type, total_cents: full.total_cents,
    created_at: full.created_at, customer_name: full.customer_name,
    customer_address: full.customer_address, payment_method: full.payment_method,
    delivery_confirmed: full.delivery_confirmed, rating: full.rating,
    estimated_minutes: full.estimated_minutes || null,
    items: full.items, history: full.history,
  };
  res.json({
    restaurant: { name: r.name, slug: r.slug, logo_url: r.logo_url, color_primary: r.color_primary, color_accent: r.color_accent, color_background: r.color_background, color_text: r.color_text, font_family: r.font_family, mode: r.mode },
    order,
  });
});

// ---------- confirmação de entrega e avaliação (só delivery) ----------
// POST /api/public/r/:slug/orders/:orderId/confirm?t=<track_token>
// POST /api/public/r/:slug/orders/:orderId/rate?t=<track_token>  {stars: 1-5, comment?}
// Só pedido delivery com status 'entregue' e com o token certo do link
// de acompanhamento. Pedido de mesa dá 404 (não tem acompanhamento);
// token errado dá 403; pedido ainda não entregue dá 400. Avaliar é só
// uma vez por pedido (segunda tentativa dá 409) e avaliar também marca
// a entrega como confirmada — a confirmação é a própria avaliação, mas
// o cliente pode confirmar primeiro e avaliar depois.
function trackOrderForRating(req, res) {
  const r = publicRestaurant(req.params.slug);
  if (!r) { res.status(404).json({ error: 'Restaurante não encontrado.' }); return null; }
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND restaurant_id=?').get(Number(req.params.orderId), r.id);
  if (!o || o.type !== 'delivery') { res.status(404).json({ error: 'Pedido não encontrado.' }); return null; }
  if (!trackTokenOk(o, req.query.t)) { res.status(403).json({ error: 'Link de acompanhamento inválido.' }); return null; }
  if (o.status !== 'entregue') { res.status(400).json({ error: 'Só dá para confirmar/avaliar depois que o pedido for entregue.' }); return null; }
  return o;
}
app.post('/api/public/r/:slug/orders/:orderId/confirm', (req, res) => {
  const o = trackOrderForRating(req, res);
  if (!o) return;
  db.prepare('UPDATE orders SET delivery_confirmed=1 WHERE id=?').run(o.id);
  res.json({ ok: true, delivery_confirmed: true });
});
app.post('/api/public/r/:slug/orders/:orderId/rate', (req, res) => {
  const o = trackOrderForRating(req, res);
  if (!o) return;
  const stars = Number((req.body || {}).stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return res.status(400).json({ error: 'Avalie de 1 a 5 estrelas.' });
  const comment = String((req.body || {}).comment || '').trim().slice(0, 500);
  const existing = db.prepare('SELECT id FROM order_ratings WHERE order_id=?').get(o.id);
  if (existing) return res.status(409).json({ error: 'Este pedido já foi avaliado.' });
  db.prepare('INSERT INTO order_ratings (order_id, restaurant_id, stars, comment) VALUES (?,?,?,?)').run(o.id, o.restaurant_id, stars, comment);
  db.prepare('UPDATE orders SET delivery_confirmed=1 WHERE id=?').run(o.id);
  res.json({ ok: true, stars, comment });
});

// ---------- admin (Nicolas, dono da plataforma) ----------
// Ações de verdade, TODAS atrás de authAdmin (login de dono + papel
// admin + ADMIN_EMAIL quando definido). Um dono comum recebe 403 em
// qualquer uma delas, mesmo chamando a API direto.
// Vendas = pedidos de comida (order/delivery) não cancelados; chamar
// garçom/pedir a conta não é venda. "No mês" usa o mês UTC de
// created_at, como os relatórios do dono.
const ADMIN_SALE = "o.type IN ('order','delivery') AND o.status <> 'cancelado'";
// Seções internas da página inicial (Nobre Smash, demonstração e área
// do administrador): o conteúdo NÃO vai no index.html público — só é
// entregue por esta rota, atrás de authAdmin. Sem login: 401; dono
// comum/cliente: 403; só o administrador recebe as seções.
app.get('/api/admin/home-sections', authAdmin, (req, res) => {
  res.json({ sections: [
    { title: 'Nobre Smash — delivery', text: 'Hamburgueria delivery. Veja o cardápio e faça seu pedido.', links: [
      { href: '/cardapio.html?r=nobre-smash', label: 'Ver cardápio delivery', primary: true },
      { href: '/painel.html?r=nobre-smash', label: 'Painel da equipe' },
    ] },
    { title: 'Ver demonstração', text: 'Bar do Rubinho — restaurante de demonstração, sem pedido real.', links: [
      { href: '/cardapio.html?r=bar-do-rubinho&mesa=01', label: 'Ver cardápio do cliente', primary: true },
      { href: '/painel.html?r=bar-do-rubinho', label: 'Painel da equipe' },
    ] },
    { title: 'Para o dono da plataforma', text: 'Nicolas: lista de todos os restaurantes cadastrados.', muted: true, links: [
      { href: '/admin.html', label: 'Área do administrador' },
    ] },
  ], note: 'Como funciona: QR na mesa → cliente abre o cardápio em vídeo → pede → cozinha/garçom recebe no painel → marca como atendido.' });
});
app.get('/api/admin/restaurants', authAdmin, (req, res) => {
  const rows = db.prepare(`SELECT r.id, r.slug, r.name, r.mode, r.blocked, r.created_at, u.email AS owner_email,
    (SELECT COUNT(*) FROM dishes WHERE restaurant_id=r.id) AS dishes,
    (SELECT COUNT(*) FROM orders o WHERE o.restaurant_id=r.id AND ${ADMIN_SALE}) AS orders_total,
    (SELECT COALESCE(SUM(o.total_cents),0) FROM orders o WHERE o.restaurant_id=r.id AND ${ADMIN_SALE}) AS revenue_total_cents,
    (SELECT COUNT(*) FROM orders o WHERE o.restaurant_id=r.id AND ${ADMIN_SALE} AND strftime('%Y-%m', o.created_at) = strftime('%Y-%m','now')) AS orders_month,
    (SELECT COALESCE(SUM(o.total_cents),0) FROM orders o WHERE o.restaurant_id=r.id AND ${ADMIN_SALE} AND strftime('%Y-%m', o.created_at) = strftime('%Y-%m','now')) AS revenue_month_cents
    FROM restaurants r JOIN users u ON u.id=r.owner_user_id ORDER BY r.id`).all();
  res.json({ restaurants: rows.map((r) => ({ ...r, blocked: !!r.blocked, orders: r.orders_total })) });
});
// Pedidos de um restaurante (visão do admin). Minimização: status,
// tipo, mesa, itens, total e data — sem telefone, endereço ou e-mail
// do cliente, que o admin da plataforma não precisa ver aqui.
app.get('/api/admin/restaurants/:id/orders', authAdmin, (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare('SELECT id, slug, name, blocked FROM restaurants WHERE id=?').get(id);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const rows = db.prepare('SELECT id, type, status, table_label, items_json, total_cents, created_at, archived FROM orders WHERE restaurant_id=? ORDER BY id DESC LIMIT ?').all(id, limit);
  res.json({
    restaurant: { ...r, blocked: !!r.blocked },
    orders: rows.map((o) => {
      let items = [];
      try { items = JSON.parse(o.items_json || '[]'); } catch { items = []; }
      return { id: o.id, type: o.type, status: o.status, table_label: o.table_label, total_cents: o.total_cents, created_at: o.created_at, archived: !!o.archived, items: items.map((i) => ({ name: i.name, qty: i.qty })) };
    }),
  });
});
// Bloquear/desbloquear: restaurante bloqueado não aceita pedido novo
// nem chamada (403 nas rotas públicas) e o cardápio mostra fechado/
// pausado. Nada é apagado; desbloquear volta ao normal na hora.
function setRestaurantBlocked(req, res, blocked) {
  const id = Number(req.params.id);
  const r = db.prepare('SELECT id, slug, name FROM restaurants WHERE id=?').get(id);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  db.prepare('UPDATE restaurants SET blocked=? WHERE id=?').run(blocked ? 1 : 0, id);
  res.json({ ok: true, restaurant: { ...r, blocked: !!blocked } });
}
app.post('/api/admin/restaurants/:id/block', authAdmin, (req, res) => {
  // Sem corpo = bloquear; {blocked:false} também desbloqueia por aqui.
  setRestaurantBlocked(req, res, !(req.body && req.body.blocked === false));
});
app.post('/api/admin/restaurants/:id/unblock', authAdmin, (req, res) => setRestaurantBlocked(req, res, false));
// Transferir restaurante para outra conta (dono novo), pelo e-mail da
// conta de destino. Só admin. Como pratos, pedidos, avaliações,
// visitas, campanhas, favoritos e push são ligados por restaurant_id,
// trocar owner_user_id move o restaurante INTEIRO de uma vez — nada
// fica para trás. O dono antigo perde o acesso de dono na hora (todas
// as consultas dele filtram por owner_user_id); o painel da equipe
// (PIN) continua o mesmo, e o admin continua vendo tudo aqui.
// E-mail sem conta NÃO move nada: a conta de destino precisa existir
// antes (criada em /auth.html), para não transferir para o vazio.
app.post('/api/admin/restaurants/:id/transfer', authAdmin, (req, res) => {
  if (rateGuard(req, res, 'admin-transfer', '', 30)) return;
  rateHit(req, 'admin-transfer', '');
  const id = Number(req.params.id);
  const r = db.prepare('SELECT r.id, r.slug, r.name, r.owner_user_id, u.email AS owner_email FROM restaurants r JOIN users u ON u.id=r.owner_user_id WHERE r.id=?').get(id);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Informe o e-mail da conta de destino.' });
  }
  const dest = db.prepare('SELECT id, email FROM users WHERE email=?').get(email);
  if (!dest) {
    return res.status(404).json({ error: 'Nenhuma conta com o e-mail ' + email + '. Crie a conta primeiro (Entrar / Criar conta) e tente de novo. Nada foi transferido.' });
  }
  if (dest.id === r.owner_user_id) {
    return res.status(400).json({ error: 'Este restaurante já pertence à conta ' + email + '.' });
  }
  db.prepare('UPDATE restaurants SET owner_user_id=? WHERE id=?').run(dest.id, id);
  res.json({ ok: true, restaurant: { id: r.id, slug: r.slug, name: r.name }, from_email: r.owner_email, to_email: dest.email });
});
// Apagar restaurante: confirmação forte — o corpo precisa trazer
// confirm_name EXATAMENTE igual ao nome do restaurante. Apaga em
// cascata pratos, mesas, pedidos, avaliações, visitas, campanhas,
// favoritos e inscrições push daquele restaurante (ON DELETE CASCADE).
app.delete('/api/admin/restaurants/:id', authAdmin, (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare('SELECT id, slug, name FROM restaurants WHERE id=?').get(id);
  if (!r) return res.status(404).json({ error: 'Restaurante não encontrado.' });
  const confirmName = String((req.body || {}).confirm_name || '').trim();
  if (confirmName !== r.name) {
    return res.status(400).json({ error: 'Confirmação incorreta: digite o nome exato do restaurante para apagar.' });
  }
  db.prepare('DELETE FROM restaurants WHERE id=?').run(id);
  try { fs.rmSync(uploadDirFor(id), { recursive: true, force: true }); } catch {}
  res.json({ ok: true, deleted: { id: r.id, slug: r.slug, name: r.name } });
});

app.get('/api/health', (req, res) => res.json({ ok: true, app: 'menuflixx' }));
app.listen(PORT, () => console.log(`MenuFlixx rodando em http://localhost:${PORT}`));
module.exports = app;
