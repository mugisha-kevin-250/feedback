const CACHE_NAME = 'avera-feedback-v20';
const APP_SHELL = ['/', '/index.html', '/admin.html', '/server.html', '/avera-device-sdk.js', '/menu.html', '/order.html', '/manifest.webmanifest', '/server.webmanifest', '/icon.svg'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('avera-feedback-') && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
    // Replace any tab that was displaying HTML from the previous worker.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    await Promise.all(windows.map(client => client.navigate(client.url).catch(() => null)));
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  event.respondWith((async () => {
    try {
      const response = await fetch(request, { cache: request.mode === 'navigate' ? 'no-store' : 'default' });
      if (response && response.ok) {
        // Clone while the response body is still untouched. Cache writes are
        // attached to this fetch event so they cannot race with page consumption.
        const responseForCache = response.clone();
        event.waitUntil(
          caches.open(CACHE_NAME).then(cache => cache.put(request, responseForCache)).catch(error => {
            console.warn('Avera cache update skipped:', error);
          })
        );
      }
      return response;
    } catch (error) {
      const cached = await caches.match(request);
      if (cached) return cached;
      if (request.mode === 'navigate') {
        const appShell = await caches.match('/index.html');
        if (appShell) return appShell;
      }
      throw error;
    }
  })());
});