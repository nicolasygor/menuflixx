// helpers partilhados
const $ = (s) => document.querySelector(s);
const api = async (path, opts = {}) => {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}), ...(opts.headers || {}) }, method: opts.method || 'GET', body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || ('Erro ' + r.status)); e.status = r.status; throw e; }
  return data;
};
const BRL = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const getToken = (k = 'mf_token') => localStorage.getItem(k);
const setToken = (k, v) => v ? localStorage.setItem(k, v) : localStorage.removeItem(k);
// "Voltar" é voltar para a página anterior, como o botão voltar do
// navegador — NÃO é ir para a página inicial e NUNCA desloga (não
// apaga token de equipe, dono nem cliente; só o botão "Sair" desloga,
// e só daquela conta). Só quando não há página anterior (ex.: abriu o
// link direto numa aba nova) é que cai no destino seguro de reserva.
const mfGoBack = (fallback = '/') => {
  if (window.history.length > 1) window.history.back();
  else window.location.href = fallback;
};
// Sessão da equipe é POR restaurante (mf_staff_<slug>): entrar no
// painel de um restaurante não apaga nem troca a sessão do outro.
// A chave antiga, única (mf_staff), ainda é reconhecida e migrada
// para a chave do restaurante certo depois de validada no servidor.
const mfStaffKey = (slug) => 'mf_staff_' + slug;
const mfStaffEntries = () => {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key === 'mf_staff' || (key && key.startsWith('mf_staff_'))) {
        const token = localStorage.getItem(key);
        if (token) out.push({ key, token, slug: key === 'mf_staff' ? '' : key.slice('mf_staff_'.length) });
      }
    }
  } catch (e) { /* sem localStorage: sem sessões salvas */ }
  return out;
};
