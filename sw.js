// Planit Pro's service worker. Its only job is notifications: showing them, and opening the app when one is pressed.
// It doesn't store any pages, so people always get the newest version of the app.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = (e.data && e.data.json().data) || {}; } catch (x) {}
  // Phones expect every message to show something, so there is always a title
  e.waitUntil(self.registration.showNotification(d.title || 'Planit Pro', {
    body: d.body || 'Open your week.', icon: '/icons/icon-192.png', tag: d.tag || 'planit', renotify: true, data: { go: d.go || 'week' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const go = String((e.notification.data || {}).go || 'week').replace(/[^a-z]/g, '');
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (open.length) {
      try { const c = await open[0].focus(); c.postMessage({ planitGo: go }); return; } catch (x) {}
    }
    await self.clients.openWindow('/#' + go);
  })());
});
