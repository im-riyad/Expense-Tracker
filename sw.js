
'use strict';

const CACHE_NAME = 'expense-v7';

const APP_FILES = [
  './',
  './index.html',
  './styles.css',
  './theme.css',
  './app.js',

  './js/core.js',
  './js/crypto.js',
  './js/ui.js',
  './js/auth.js',
  './js/transactions.js',
  './js/history.js',
  './js/settings.js',
  './js/backup.js'
];

/* ---------- installation ---------- */

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_FILES))
      .then(() => self.skipWaiting())
  );
});

/* ---------- activation ---------- */

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys =>
        Promise.all(
          keys
            .filter(key => key !== CACHE_NAME)
            .map(key => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

/* ---------- request handling ---------- */

self.addEventListener('fetch', event => {
  const request = event.request;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async cache => {
      const cached = await cache.match(request, {
        ignoreSearch: true
      });

      if (cached) return cached;

      try {
        const response = await fetch(request);

        if (response.ok) {
          await cache.put(request, response.clone());
        }

        return response;

      } catch {
        if (request.mode === 'navigate') {
          return cache.match('./index.html');
        }

        return new Response('Offline', {
          status: 503,
          statusText: 'Service Unavailable'
        });
      }
    })
  );
});
