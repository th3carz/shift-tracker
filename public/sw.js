// Service worker: keeps Punchcard working with no internet, and shows
// notifications when a boss replies to a text.
// Bump CACHE when you change any file so phones pick up the new version.
const CACHE = 'punchcard-v2';
const AUTH_CACHE = 'punchcard-auth'; // holds your sign-in for notifications; never deleted here
const FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== AUTH_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Try the network first so updates show up, fall back to the saved copy when offline.
// Server calls (/api/...) are never cached.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});

// The server sends an empty "you have a reply" push; we fetch the reply here and show it.
self.addEventListener('push', (e) => {
  e.waitUntil(showReplyNotification());
});

async function showReplyNotification() {
  let title = 'Punchcard';
  let body = 'Notifications are working ✓';
  try {
    const cache = await caches.open(AUTH_CACHE);
    const saved = await cache.match('/__token');
    const token = saved && (await saved.text());
    if (token) {
      const res = await fetch('/api/inbox', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
      const { inbox = [] } = await res.json();
      const m = inbox[inbox.length - 1];
      if (m && Date.now() - m.at < 10 * 60 * 1000) {
        title = m.paid ? `💵 ${m.name} says you got paid` : `💬 ${m.name}`;
        body = m.paid ? `“${m.body}” Tap to confirm.` : m.body;
      }
    }
  } catch (err) {
    title = 'Punchcard';
    body = 'You have a new reply from a boss';
  }
  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach((c) => c.postMessage('inbox'));
  return self.registration.showNotification(title, { body, icon: 'icons/icon-192.png', tag: 'punchcard-reply' });
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      if (list.length) {
        list[0].postMessage('inbox');
        return list[0].focus();
      }
      return self.clients.openWindow('./');
    })
  );
});
