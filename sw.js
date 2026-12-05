// Caches the app shell so it opens instantly and works offline; TMDB/YouTube always go to the network.
// VERSION must match the ?v= numbers in index.html (bump both on each release).
const VERSION = '26';
const CACHE = 'trailerfeed-v' + VERSION;
const SHELL = ['./', 'index.html', `style.css?v=${VERSION}`, `config.js?v=${VERSION}`, `app.js?v=${VERSION}`,
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/logo.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // Network first, and always check with the server (cache: 'no-cache') rather than trusting the phone's
  // ordinary browser cache, so a new page never runs with an old script. Falls back to our copy when offline.
  const fresh = e.request.mode === 'navigate' ? new Request(e.request.url, { cache: 'no-cache', credentials: 'same-origin' })
                                              : new Request(e.request, { cache: 'no-cache' });
  e.respondWith(
    fetch(fresh).then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return r; })
      .catch(() => caches.match(e.request).then((m) => m || caches.match(e.request, { ignoreSearch: true })))
  );
});
