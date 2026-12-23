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

// Ready for server push later: shows whatever title and text a push message carries.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) { data = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'WashUp shift task', {
    body: data.body || 'You have a task to check.',
    icon: 'logo-transparent-6b1f29b6a1ca51.16320290.png',
    tag: data.tag || 'washup-task'
  }));
});
