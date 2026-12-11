// MenuFlixx — service worker simples.
// Só faz cache do app shell (páginas, CSS, JS, ícones). Nunca faz cache
// de chamadas de API (/api/*): pedidos, painel e login sempre vão à rede,
// para nunca mostrar pedido ou cardápio desatualizado.
const CACHE = 'menuflixx-v3';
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
