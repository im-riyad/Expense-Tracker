// Optional offline cache for Taka Tracker. Keep next to index.html.
const C = 'taka-v2';

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(C)
      .then(c => c.addAll(['./', './index.html', './style.css', './app.js']))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;

  e.respondWith(
    caches.open(C).then(async c => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      const net = fetch(e.request)
        .then(n => {
          if (n.ok) c.put(e.request, n.clone());
          return n;
        })
        .catch(() => null);

      return hit || (await net) || c.match('./index.html');
    })
  );
});
