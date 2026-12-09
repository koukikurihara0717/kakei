// 資産管理 Service Worker（オフライン起動・更新）
// 配達トラッカーと同じGitHub Pagesに置いてもぶつからないよう、キャッシュ名は必ず「kk-」で始め、消すのも「kk-」だけ
const VERSION = 'kk-v1.0.1';
const LIBS = ['https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js'];
const CORE = ['./', './index.html', './app.js', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE.map(u => new Request(u, { cache: 'reload' }))).then(() => c.addAll(LIBS.map(u => new Request(u, { mode: 'cors' }))).catch(() => { }))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('kk-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) {
    if (url.host === 'cdnjs.cloudflare.com') e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => { if (r.ok) caches.open(VERSION).then(c => c.put(req, r.clone())); return r; })));
    return; // GAS・Discord・フォントはそのまま
  }
  if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return; // 自分の範囲外（配達トラッカー・せどり管理）には触らない
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const net = fetch(req, { cache: 'no-cache' }).then(r => { if (r.ok) cache.put(req, r.clone()); return r; });
    const cached = await cache.match(req, { ignoreSearch: true });
    if (!cached) return net.catch(() => cache.match('./index.html'));
    return Promise.race([net.catch(() => cached), new Promise(res => setTimeout(() => res(cached), 3000))]);
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => { for (const c of list) if ('focus' in c) return c.focus(); return self.clients.openWindow('./index.html'); }));
});
