// MenuFlixx — service worker simples.
// Só faz cache do app shell (páginas, CSS, JS, ícones). Nunca faz cache
// de chamadas de API (/api/*): pedidos, painel e login sempre vão à rede,
// para nunca mostrar pedido ou cardápio desatualizado.
const CACHE = 'menuflixx-v5';
const SHELL = [
  '/',
 '/index.html',
 '/auth.html',
 '/dashboard.html',
 '/cardapio.html',
 '/painel.html',
 '/acompanhar.html',
 '/style.css',
 '/app.js',
 '/manifest.json',
 '/assets/icon-192.png',
 '/assets/icon-512.png',
 '/offline.html'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // API e login: sempre rede, sem cache.
  if (url.pathname.startsWith('/api/')) return;
  // Só GET.
  if (e.request.method !== 'GET') return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // Guarda cópia do que é estático e veio do nosso próprio site.
        if (res.ok && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(e.request);
        if (cached) return cached;
        // Navegação sem rede: página offline mínima.
        if (e.request.mode === 'navigate') {
          return caches.match('/offline.html');
        }
        throw new Error('offline');
      })
  );
});

// ---------- notificação push (pedido novo) ----------
// O service worker é quem recebe o push e mostra a notificação — por
// isso ela chega mesmo com o painel minimizado ou fechado, desde que o
// navegador esteja rodando (no Android, com o app instalado na tela
// inicial, funciona com o app fechado; no iPhone, precisa do app
// instalado e do iOS 16.4 ou mais novo).
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data ? e.data.text() : '' }; }
  const title = data.title || 'MenuFlixx — novo pedido';
  const url = data.url || '/painel.html';
  e.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || 'Chegou um pedido novo.',
      icon: '/assets/icon-192.png',
      badge: '/assets/icon-192.png',
      tag: data.tag || 'menuflixx-order',
      renotify: true,
      data: { url },
    })
  );
});

// Tocar na notificação abre (ou foca) o painel do restaurante.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/painel.html';
  const target = new URL(url, self.location.origin).href;
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url === target || c.url.startsWith(target.split('?')[0])) { return c.focus(); }
      }
      return clients.openWindow(target);
    })
  );
});
