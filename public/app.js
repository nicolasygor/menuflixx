// helpers partilhados
const $ = (s) => document.querySelector(s);
const api = async (path, opts = {}) => {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}), ...(opts.headers || {}) }, method: opts.method || 'GET', body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || ('Erro ' + r.status)); e.status = r.status; throw e; }
  return data;
};
const BRL = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
// Sessão do DONO (mf_token) fica só na aba (sessionStorage), igual à
// Bella Agenda: fechou a aba/navegador, precisa entrar de novo — token
// de dono não fica salvo no aparelho. Token antigo em localStorage é
// apagado e não abre painel. Equipe (mf_staff_*) e cliente continuam
// no aparelho, com validade curta e revogação no servidor.
const getToken = (k = 'mf_token') => {
  if (k === 'mf_token') {
    try { localStorage.removeItem('mf_token'); } catch (e) {}
    try { return sessionStorage.getItem(k); } catch (e) { return null; }
  }
  return localStorage.getItem(k);
};
const setToken = (k, v) => {
  if (k === 'mf_token') {
    try { localStorage.removeItem('mf_token'); } catch (e) {}
    try { v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch (e) {}
    return;
  }
  v ? localStorage.setItem(k, v) : localStorage.removeItem(k);
};
// Sair de verdade: avisa o servidor (que revoga os tokens antigos) e
// limpa a aba. Sem rede, limpa local do mesmo jeito.
const mfOwnerLogout = async (destino) => {
  const t = getToken('mf_token');
  setToken('mf_token', null);
  if (t) { try { await api('/api/auth/logout', { method: 'POST', token: t }); } catch (e) {} }
  if (destino) location.href = destino; else location.reload();
};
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

// ---------- tema visual do restaurante (editor estilo Shopify) ----------
// O dono escolhe logo, cores e fonte no painel; a fonte é uma CHAVE de
// uma lista fechada (validada também no servidor) e aqui vira uma pilha
// de fontes do próprio aparelho — sem baixar fonte externa e sem CSS
// vindo do dono. Cada restaurante tem o seu tema: aplicar aqui mexe só
// nas variáveis desta página, nunca na identidade de outro restaurante.
const MF_FONTS = {
  padrao: "system-ui,-apple-system,'Segoe UI',Roboto,sans-serif",
  moderna: "'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif",
  classica: "Georgia,'Times New Roman',Times,serif",
  elegante: "'Palatino Linotype',Palatino,Georgia,serif",
  divertida: "'Comic Sans MS','Chalkboard SE','Segoe UI Rounded',system-ui,sans-serif",
};
const MF_FONT_LABELS = { padrao: 'Padrão', moderna: 'Moderna', classica: 'Clássica', elegante: 'Elegante', divertida: 'Divertida' };
const mfFontStack = (key) => MF_FONTS[String(key || 'padrao').toLowerCase()] || MF_FONTS.padrao;
const mfHex = (v, fallback) => (/^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? String(v) : fallback);
// Cores efetivas: o que o dono salvou no editor; sem salvar nada, o
// visual de sempre (delivery preto/areia/laranja, mesa escuro/dourado).
const mfThemeColors = (r) => {
  const delivery = r && r.mode === 'delivery';
  return {
    background: mfHex(r && r.color_background, delivery ? '#0d0b09' : '#0f1413'),
    text: mfHex(r && r.color_text, delivery ? '#efe6cf' : '#f5f2ea'),
    accent: mfHex(r && r.color_accent, delivery ? '#f97316' : '#c4a35a'),
    primary: mfHex(r && r.color_primary, delivery ? '#0d0b09' : '#1f6f5c'),
    font: mfFontStack(r && r.font_family),
  };
};
// Aplica o tema na página do cliente (cardápio/acompanhar): variáveis
// CSS que o style.css usa em body.mf-themed + fonte do corpo.
const mfApplyTheme = (r) => {
  const t = mfThemeColors(r);
  const root = document.documentElement;
  root.style.setProperty('--mf-bg', t.background);
  root.style.setProperty('--mf-text', t.text);
  root.style.setProperty('--mf-accent', t.accent);
  root.style.setProperty('--mf-primary', t.primary);
  root.style.setProperty('--mf-font', t.font);
  // Texto sobre a cor de destaque: preto ou branco, o que tiver contraste.
  const n = parseInt(t.accent.slice(1), 16);
  const lum = (0.299 * (n >> 16 & 255) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) / 255;
  root.style.setProperty('--mf-accent-text', lum > 0.55 ? '#1a1206' : '#ffffff');
  document.body.classList.add('mf-themed');
  document.body.style.fontFamily = t.font;
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.content = t.background;
  return t;
};
