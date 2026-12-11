// seed.js — cria o restaurante de demonstração Bar do Rubinho.
// Uso: DEMO_EMAIL=... DEMO_PASSWORD=... ADMIN_EMAIL=... npm run seed
// Se DEMO_PASSWORD não for informado, gera uma senha aleatória e IMPRIME
// uma única vez no terminal (não há senha padrão no código).
'use strict';
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DB_PATH = (() => {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) return path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'menuflixx.db');
  return path.join(__dirname, 'menuflixx.db');
})();
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
// Cria as tabelas se o banco estiver vazio (ex.: primeiro uso do volume
// no Railway, antes do servidor ter subido). Mesma estrutura do server.js.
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
`);

const email = (process.env.DEMO_EMAIL || 'demo@menuflixx.local').toLowerCase();
const password = process.env.DEMO_PASSWORD || crypto.randomBytes(9).toString('base64url');
const generated = !process.env.DEMO_PASSWORD;
const staffPin = process.env.DEMO_STAFF_PIN || String(crypto.randomInt(100000, 1000000));
const pinGenerated = !process.env.DEMO_STAFF_PIN;

let user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
if (!user) {
  const role = (process.env.ADMIN_EMAIL && email === process.env.ADMIN_EMAIL.toLowerCase()) ? 'admin' : 'owner';
  const info = db.prepare('INSERT INTO users (email, password_hash, role) VALUES (?,?,?)')
    .run(email, bcrypt.hashSync(password, 10), role);
  user = { id: Number(info.lastInsertRowid), email, role };
  console.log(`Usuário demo criado: ${email} (papel: ${role})`);
} else {
  console.log(`Usuário demo já existe: ${email}`);
}

let rest = db.prepare('SELECT * FROM restaurants WHERE slug=?').get('bar-do-rubinho');
if (!rest) {
  const info = db.prepare('INSERT INTO restaurants (owner_user_id, slug, name, color_primary, color_accent, staff_pin_hash) VALUES (?,?,?,?,?,?)')
    .run(user.id, 'bar-do-rubinho', 'Bar do Rubinho', '#1f6f5c', '#c4a35a', bcrypt.hashSync(staffPin, 10));
  const rid = Number(info.lastInsertRowid);
  const dishes = [
    ['Espetinho de Picanha', 'Espetinho de picanha completo, com farofa e vinagrete.', 3600, 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=900&q=80', '', 'Espetinhos', 0],
    ['Mexidão', 'Carne de panela com guarnição da casa.', 2990, 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=900&q=80', '', 'Pratos', 1],
    ['Pastéis 6 un.', 'Pastéis mistos, 6 unidades, com molho da casa.', 4190, 'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=900&q=80', '', 'Porções', 2],
    ['Mix do Rubinho', 'Mix 10 anos — campeão de vendas da casa.', 5990, 'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?w=900&q=80', '', 'Pratos', 3],
  ];
  for (const [name, desc, price, photo, video, cat, ord] of dishes) {
    db.prepare('INSERT INTO dishes (restaurant_id, name, description, price_cents, photo_url, video_url, category, sort_order) VALUES (?,?,?,?,?,?,?,?)')
      .run(rid, name, desc, price, photo, video, cat, ord);
  }
  for (let i = 1; i <= 5; i++) db.prepare('INSERT INTO tables_tbl (restaurant_id, label) VALUES (?,?)').run(rid, 'Mesa ' + String(i).padStart(2, '0'));
  console.log('Restaurante demo criado: Bar do Rubinho (slug: bar-do-rubinho), 4 pratos, Mesas 01–05.');
} else {
  console.log('Restaurante demo já existe: Bar do Rubinho.');
}

console.log('\n--- ACESSO DEMO (guarde e troque depois) ---');
console.log(`Login do dono: ${email}`);

// Nobre Smash — hamburgueria delivery (Nicolas e Carol, Araucária/PR).
// PIN da equipe: NOBRE_STAFF_PIN ou um PIN forte gerado agora e impresso
// no fim (nada de PIN fraco padrão tipo 1234 — quem recriar o banco
// define o PIN pela variável ou guarda o gerado e troca no painel).
const nobrePin = process.env.NOBRE_STAFF_PIN || String(crypto.randomInt(100000, 1000000));
let nobre = db.prepare('SELECT * FROM restaurants WHERE slug=?').get('nobre-smash');
if (!nobre) {
  const info = db.prepare('INSERT INTO restaurants (owner_user_id, slug, name, logo_url, color_primary, color_accent, staff_pin_hash, mode) VALUES (?,?,?,?,?,?,?,?)')
    .run(user.id, 'nobre-smash', 'Nobre Smash', '/assets/logo-nobre-smash.jpg', '#0d0b09', '#f97316', bcrypt.hashSync(nobrePin, 10), 'delivery');
  const rid = Number(info.lastInsertRowid);
  const dishes = [
    ['Smash da Casa', 'Dois smash de 90 g, queijo prato derretido, picles e molho especial da casa no pão brioche.', 2990, 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=900&q=80', '', 'Lanches', 0],
    ['Cheeseburger Clássico', 'Blend 160 g, cheddar cremoso, alface, tomate e maionese da casa.', 2490, 'https://images.unsplash.com/photo-1550547660-d9450f859349?w=900&q=80', '', 'Lanches', 1],
    ['Bacon Burger', 'Blend 160 g, cheddar, bacon crocante, tomate, alface e cebola roxa.', 3290, 'https://images.unsplash.com/photo-1553979459-d2229ba7433b?w=900&q=80', '', 'Lanches', 2],
    ['Frango Crocante', 'Peito de frango empanado crocante, queijo prato, alface e molho de alho.', 2690, 'https://images.unsplash.com/photo-1562967914-608f82629710?w=900&q=80', '', 'Lanches', 3],
    ['Combo Casal', '2 smash com cheddar, fritas com cheddar e farofa de bacon e 2 refrigerantes 200 ml.', 6990, 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?w=900&q=80', '', 'Combos', 4],
    ['Fritas Rústicas', 'Batatas rústicas douradas com sal grosso e alecrim, acompanha molho da casa.', 1690, 'https://images.unsplash.com/photo-1573080496219-bb080dd4f877?w=900&q=80', '', 'Acompanhamentos', 5],
    ['Milkshake de Chocolate', 'Milkshake cremoso de chocolate com chantilly e calda de chocolate, 400 ml.', 1890, 'https://images.unsplash.com/photo-1572490122747-3968b75cc699?w=900&q=80', '', 'Bebidas', 6],
  ];
  for (const [name, desc, price, photo, video, cat, ord] of dishes) {
    db.prepare('INSERT INTO dishes (restaurant_id, name, description, price_cents, photo_url, video_url, category, sort_order) VALUES (?,?,?,?,?,?,?,?)')
      .run(rid, name, desc, price, photo, video, cat, ord);
  }
  console.log('Nobre Smash criada (slug: nobre-smash, delivery, 7 itens, sem mesas).');
} else {
  console.log('Nobre Smash já existe.');
}
console.log('Cardápio delivery: http://localhost:3000/cardapio.html?r=nobre-smash');
console.log(`Painel da Nobre Smash: http://localhost:3000/painel.html?r=nobre-smash (PIN ${nobrePin})`);
console.log(`Senha do dono: ${password}${generated ? '  (gerada agora — não está salva em nenhum arquivo)' : ''}`);
console.log(`PIN da equipe: ${staffPin}${pinGenerated ? '  (gerado agora)' : ''}`);
console.log('Cardápio do cliente: http://localhost:3000/cardapio.html?r=bar-do-rubinho&mesa=01');
console.log('Painel da equipe:  http://localhost:3000/painel.html?r=bar-do-rubinho');
console.log('------------------------------------------\n');
