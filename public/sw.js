/* Service Worker do JARVIS FV: notificações push e cache básico do app. */
// __BUILD_ID__ é substituído no build: cada deploy usa um cache novo e remove os antigos.
const CACHE = 'jarvis-__BUILD_ID__';

// No build, vira a lista de telas e estilos: o app abre sem internet mesmo em telas nunca visitadas.
const ASSETS = ['__ASSETS__'];
const SHELL = ['/index.html', '/icon.svg', '/icons/icon-192.png', '/icons/badge-96.png', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // A página e os arquivos guardados são sempre do mesmo build; sem ela, esta versão não é instalada.
    await cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' })));
    // Nome com hash = conteúdo igual: reaproveita o que a versão anterior já baixou. Uma falha isolada não derruba o resto.
    await Promise.allSettled(ASSETS.map(async (url) => {
      const kept = await caches.match(url);
      return kept ? cache.put(url, kept) : cache.add(url);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('jarvis-') && k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    // Página sempre da rede (versão mais nova). Sem internet, ou com sinal que não responde em 4 s, usa a cópia guardada.
    e.respondWith((async () => {
      const network = fetch(req);
      const slow = new Promise((resolve) => { setTimeout(resolve, 4000); });
      const res = await Promise.race([network, slow]).catch(() => null);
      return res || (await caches.match('/index.html')) || network;
    })());
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    // Arquivos com hash no nome são imutáveis: cache primeiro; só guarda respostas válidas.
    // ignoreVary: o navegador pede módulos com outros cabeçalhos, mas o conteúdo é o mesmo.
    e.respondWith(
      caches.match(req, { ignoreVary: true }).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })),
    );
  }
});

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { title: 'JARVIS', body: e.data && e.data.text() }; }
  const title = data.title || 'JARVIS';
  e.waitUntil(self.registration.showNotification(title, {
    body: data.body || 'Você tem um lembrete.',
    tag: data.tag || undefined,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { url: data.url || '/' },
    renotify: false,
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) { c.navigate(url); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
