const CACHE_NAME = 'rundrop-pwa-v2';
const SHELL = ['/customer_orders.html', '/driver.html', '/driver-register.html', '/track.html', '/loading.js', '/logo.jpg', '/manifest.webmanifest', '/driver-manifest.webmanifest', '/admin-manifest.webmanifest'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== self.location.origin) return;
  if (new URL(event.request.url).pathname === '/loading.js') {
    event.respondWith(caches.match('/loading.js').then(cached => cached || fetch(event.request)));
    return;
  }
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).then(response => {
      const copy = response.clone(); caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)); return response;
    }).catch(async () => (await caches.match(event.request)) || (await caches.match('/customer_orders.html'))));
  }
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data?.text() || '' }; }
  const target = new URL(data.url || '/customer_orders.html', self.location.origin);
  if (target.origin !== self.location.origin) target.href = self.location.origin + '/customer_orders.html';
  event.waitUntil(self.registration.showNotification(data.title || 'RunDrop', {
    body: data.body || 'มีรายการอัปเดต', icon: '/logo.jpg', badge: '/logo.jpg', tag: data.tag || undefined,
    data: { url: target.pathname + target.search }, renotify: Boolean(data.renotify)
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const destination = new URL(event.notification.data?.url || '/customer_orders.html', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
    const sameOrigin = clients.find(client => new URL(client.url).origin === self.location.origin);
    if (sameOrigin) return sameOrigin.navigate(destination).then(client => client?.focus());
    return self.clients.openWindow(destination);
  }));
});
