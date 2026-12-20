/* Minimal service worker: enables installable PWA without caching API traffic. */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Network-only fetch handler; the browser default handles requests unchanged.
self.addEventListener('fetch', () => {});
