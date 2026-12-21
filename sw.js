/* Vitrum Glass ERP Service Worker — Web Push & Defect Deep-Link Handler */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch (_err) {
      payload = {
        title: 'Vitrum Glass Defect Alert',
        body: event.data.text(),
      };
    }
  }

  const title = payload.title || 'Vitrum Glass Defect Alert';
  const scopeUrl = self.registration ? self.registration.scope : self.location.origin + '/';
  const options = {
    body: payload.body || 'New Hot & Cold End defect reported.',
    icon: payload.icon ? new URL(payload.icon, scopeUrl).toString() : new URL('icon-192.png', scopeUrl).toString(),
    badge: payload.badge ? new URL(payload.badge, scopeUrl).toString() : new URL('notification-badge.png', scopeUrl).toString(),
    tag: payload.tag || 'vitrum-defect-alert',
    renotify: Boolean(payload.renotify),
    data: payload.data || {},
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const rawUrl = (event.notification.data && event.notification.data.url) || '#/hot-cold-inspection?tab=machine-view';
  const scopeUrl = self.registration ? self.registration.scope : self.location.origin + '/';
  const targetUrl = new URL(rawUrl, scopeUrl).toString();

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          client.postMessage({
            type: 'VITRUM_OPEN_DEEP_LINK',
            url: rawUrl,
          });
          if ('navigate' in client && !client.url.startsWith(targetUrl)) {
            return client.navigate(targetUrl).then((navClient) => (navClient || client).focus()).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
