// "Be the parent" demo (/demo/parent): lets Android show the run's alerts as
// real phone notifications. No fetch handler — it never touches page loads.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
      const c = cs.find((w) => w.url.includes('/demo/parent'));
      return c ? c.focus() : undefined;
    }),
  );
});
