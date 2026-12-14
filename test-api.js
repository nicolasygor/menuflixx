// test-api.js — teste ponta a ponta da API (roda com `npm test`).
// Fluxo: signup dono -> login -> criar restaurante -> criar prato ->
// cardápio público -> pedido do cliente -> painel da equipe vê o pedido ->
// marcar atendido -> isolamento (outro restaurante não vê o pedido).
// Usa um banco temporário (DB_PATH) e porta 3456. Não precisa de navegador.
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
process.env.DB_PATH = '/tmp/menuflixx-test.db';
process.env.PORT = '3456';
try { fs.unlinkSync('/tmp/menuflixx-test.db'); } catch {}
const app = require('./server.js');
const BASE = 'http://localhost:3456';
async function call(path, opts = {}) {
  const r = await fetch(BASE + path, { headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}) }, method: opts.method || 'GET', body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${r.status} ${JSON.stringify(data)}`);
  return data;
}
(async () => {
  await new Promise((res) => setTimeout(res, 300));
  const s1 = await call('/api/auth/signup', { method: 'POST', body: { email: 'dono@teste.local', password: 'senha-forte-123', terms_accepted: true } });
  assert.ok(s1.token, 'signup devolve token');
  const rest = await call('/api/restaurants', { method: 'POST', token: s1.token, body: { name: 'Bar do Rubinho', slug: 'bar-do-rubinho', staff_pin: '482916' } });
  assert.ok(rest.restaurant.id, 'restaurante criado');
  const dish = await call(`/api/restaurants/${rest.restaurant.id}/dishes`, { method: 'POST', token: s1.token, body: { name: 'Espetinho de Picanha', description: 'Completo', price_cents: 3600, photo_url: 'https://exemplo.com/foto.jpg' } });
  assert.equal(dish.dish.price_cents, 3600);
  const pub = await call('/api/public/r/bar-do-rubinho');
  assert.equal(pub.dishes.length, 1, 'cardápio público mostra o prato');
  const order = await call('/api/public/r/bar-do-rubinho/orders', { method: 'POST', body: { table_label: 'Mesa 01', items: [{ dish_id: dish.dish.id, qty: 2 }] } });
  assert.equal(order.total_cents, 7200, 'total 2x R$36 = R$72');
  const staff = await call('/api/public/r/bar-do-rubinho/staff-login', { method: 'POST', body: { pin: '482916' } });
  assert.ok(staff.token, 'PIN da equipe funciona');
  const panel = await call('/api/staff/orders', { token: staff.token });
  assert.equal(panel.orders.length, 1, 'painel vê o pedido');
  assert.equal(panel.orders[0].total_cents, 7200);
  await call(`/api/staff/orders/${panel.orders[0].id}`, { method: 'PATCH', token: staff.token, body: { status: 'attended' } });
  const panel2 = await call('/api/staff/orders', { token: staff.token });
  assert.equal(panel2.orders[0].status, 'attended', 'pedido marcado como atendido');
  // Isolamento: segundo restaurante não vê o pedido do primeiro
  const s2 = await call('/api/auth/signup', { method: 'POST', body: { email: 'outro@teste.local', password: 'senha-forte-123', terms_accepted: true } });
  const rest2 = await call('/api/restaurants', { method: 'POST', token: s2.token, body: { name: 'Outro Bar', slug: 'outro-bar', staff_pin: '739204' } });
  const staff2 = await call('/api/public/r/outro-bar/staff-login', { method: 'POST', body: { pin: '739204' } });
  const panelOther = await call('/api/staff/orders', { token: staff2.token });
  assert.equal(panelOther.orders.length, 0, 'outro restaurante não vê pedidos alheios');
  // PIN errado é recusado
  try { await call('/api/public/r/bar-do-rubinho/staff-login', { method: 'POST', body: { pin: '000000' } }); assert.fail('PIN errado deveria falhar'); } catch (e) { assert.match(e.message, /401/); }
  // Sem aceite dos Termos, cadastro é recusado (dono e cliente)
  try { await call('/api/auth/signup', { method: 'POST', body: { email: 'semaceite@teste.local', password: 'senha-forte-123' } }); assert.fail('signup sem aceite deveria falhar'); } catch (e) { assert.match(e.message, /400/); }
  try { await call('/api/customers/signup', { method: 'POST', body: { name: 'Cliente', email: 'cli@teste.local', password: 'senha-forte-123' } }); assert.fail('cliente sem aceite deveria falhar'); } catch (e) { assert.match(e.message, /400/); }
  const cli = await call('/api/customers/signup', { method: 'POST', body: { name: 'Cliente', email: 'cli@teste.local', password: 'senha-forte-123', terms_accepted: true } });
  assert.ok(cli.token, 'cliente com aceite cria conta');
  // Sair revoga o token antigo (cliente e dono), mesmo dentro da validade
  await call('/api/customers/logout', { method: 'POST', token: cli.token });
  try { await call('/api/customers/me', { token: cli.token }); assert.fail('token de cliente revogado deveria falhar'); } catch (e) { assert.match(e.message, /401/); }
  // Trocar o PIN derruba a sessão da equipe já aberta
  await call(`/api/restaurants/${rest.restaurant.id}`, { method: 'PUT', token: s1.token, body: { staff_pin: '905173' } });
  try { await call('/api/staff/orders', { token: staff.token }); assert.fail('token de equipe antigo deveria falhar após troca de PIN'); } catch (e) { assert.match(e.message, /401/); }
  const staffNovo = await call('/api/public/r/bar-do-rubinho/staff-login', { method: 'POST', body: { pin: '905173' } });
  assert.ok(staffNovo.token, 'PIN novo entra');
  await call('/api/auth/logout', { method: 'POST', token: s2.token });
  try { await call('/api/auth/me', { token: s2.token }); assert.fail('token de dono revogado deveria falhar'); } catch (e) { assert.match(e.message, /401/); }
  console.log('✓ Todos os testes passaram: signup → restaurante → prato → pedido → painel → atendido → isolamento multi-tenant.');
  process.exit(0);
})().catch((e) => { console.error('✗ Teste falhou:', e.message); process.exit(1); });
