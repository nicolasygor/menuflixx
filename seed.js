// seed.js — cria o restaurante de demonstração Bar do Rubinho.
// Uso: DEMO_EMAIL=... DEMO_PASSWORD=... ADMIN_EMAIL=... npm run seed
// Se DEMO_PASSWORD não for informado, gera uma senha aleatória e IMPRIME
// uma única vez no terminal (não há senha padrão no código).
'use strict';
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'menuflixx.db');
const db = new DatabaseSync(DB_PATH);

const email = (process.env.DEMO_EMAIL || 'demo@menuflixx.local').toLowerCase();
const password = process.env.DEMO_PASSWORD || crypto.randomBytes(9).toString('base64url');
const generated = !process.env.DEMO_PASSWORD;
const staffPin = process.env.DEMO_STAFF_PIN || String(Math.floor(1000 + Math.random() * 9000));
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
console.log(`Senha do dono: ${password}${generated ? '  (gerada agora — não está salva em nenhum arquivo)' : ''}`);
console.log(`PIN da equipe: ${staffPin}${pinGenerated ? '  (gerado agora)' : ''}`);
console.log('Cardápio do cliente: http://localhost:3000/cardapio.html?r=bar-do-rubinho&mesa=01');
console.log('Painel da equipe:  http://localhost:3000/painel.html?r=bar-do-rubinho');
console.log('------------------------------------------\n');
