// WashUp Staff portal service worker: shows task alerts and opens the portal when one is tapped.
// It caches nothing, so staff always get the newest portal.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find(c => c.url.includes('staff.html'));
    if (open) return open.focus();
    return self.clients.openWindow('staff.html');
  })());
});

// Alerts sent by the WashUp Push script through Firebase, when the portal may be closed.
self.addEventListener('push', (event) => {
  let raw = {};
  try { raw = event.data ? event.data.json() : {}; } catch (_) { raw = { body: event.data && event.data.text() }; }
  const d = raw.data || raw.notification || raw;
  event.waitUntil(self.registration.showNotification(d.title || 'WashUp shift task', {
    body: d.body || 'You have a task to check.',
    icon: 'logo-transparent-6b1f29b6a1ca51.16320290.png',
    badge: 'logo-transparent-6b1f29b6a1ca51.16320290.png',
    tag: d.tag || 'washup-task',
    renotify: true,
    vibrate: [200, 100, 200]
  }));
});
