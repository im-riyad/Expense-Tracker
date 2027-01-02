'use strict';

const CACHE_NAME = 'expensetracker-v75';

const LEGACY_CACHE_NAMES = [
  'expense-v7',
  'expense-v6',
  'expense-v5',
  'expense-v4',
  'expense-v3',
  'expense-v2',
  'expense-v1'
];

const APP_FILES = [
  './',
  './index.html',
  './styles.css',
  './theme.css',
  './manifest.json',
  './app.js',

  './icons/favicon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',

  './js/core.js',
  './js/crypto.js',
  './js/ui.js',
  './js/auth.js',
  './js/pin-recovery.js',
  './js/password-visibility.js',
  './js/account-deletion.js',
  './js/cloud-auth.js',
  './js/key-manager.js',
  './js/transactions.js',
  './js/history.js',
  './js/settings.js',
  './js/backup.js',
  './js/supabase.js',
  './js/monitoring.js',
  './js/vendor/supabase.js',

  './js/storage/database.js',
  './js/storage/repositories.js',
  './js/storage/migration.js',
  './js/storage/reset.js',
  './js/storage/key-store.js',
  './js/storage/transaction-store.js',
  './js/storage/cloud-sync.js',
  './js/storage/cloud-archive.js'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key =>
            key !== CACHE_NAME
            && (
              LEGACY_CACHE_NAMES.includes(key)
              || key.startsWith('expensetracker-v')
            )
          )
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      try {
        const response = await fetch(request);

        if (response.ok) {
          try {
            await cache.put(request, response.clone());
          } catch {
            // A cache write failure must not block a successful network response.
          }
        }

        return response;

      } catch {
        const cached = await cache.match(request, {
          ignoreSearch: true
        });

        if (cached) return cached;

        if (request.mode === 'navigate') {
          return cache.match('./index.html');
        }

        return new Response('Offline', {
          status: 503,
          statusText: 'Service Unavailable'
        });
      }
    })()
  );
});
