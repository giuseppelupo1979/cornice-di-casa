// Service worker minimo: serve solo a ricevere le foto da "Condividi" su Android.
// La foto condivisa viene parcheggiata in una cache e la pagina la riprende dal flusso normale.
const SHARE_CACHE = 'cornice-share';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'POST' || url.pathname !== '/cornice/share') return;
  e.respondWith((async () => {
    const form = await e.request.formData();
    const file = form.get('photo');
    if (file && file.size) {
      const cache = await caches.open(SHARE_CACHE);
      await cache.put('/cornice/__shared', new Response(file, { headers: { 'Content-Type': file.type || 'image/jpeg' } }));
    }
    return Response.redirect('/cornice/?share=1', 303);
  })());
});

// Notifiche dalla cornice (es. "❤️ A casa hanno visto la tua foto").
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Cornice', {
    body: d.body || '',
    tag: d.tag,
    icon: '/cornice/icon-192.png',
    badge: '/cornice/icon-192.png',
    data: { url: d.url || '/cornice/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/cornice/';
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find((c) => new URL(c.url).pathname.startsWith('/cornice/'));
    if (w) return w.focus();
    return self.clients.openWindow(url);
  })());
});
