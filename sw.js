/* Service worker: caches the app shell (HTML/CSS/JS) so it loads fast. It never touches data — all records come live from Supabase
   (cross-origin requests are ignored below). */

const CACHE = 'comsca-chs-v62';
const FONTS = 'comsca-fonts-v1';
const PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './css/premium.css',
  './css/dark.css',
  './js/fx.js',
  './js/pwa.js',
  './js/crypto.js',
  './icons/logo-128.png',
  './icons/favicon-32.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './js/notify.js',
  './js/statement.js',
  './js/loanform.js',
  './js/loanchange.js',
  './js/cyclesoa.js',
  './js/shareupdate.js',
  './js/theme.js',
  './js/theme-init.js',
  './js/xlsx.js',
  './js/biometric.js',
  './js/receipt.js',
  './js/workbook.js',
  './js/membercleanup.js',
  './js/yearend.js',
  './js/importer.js',
  './js/views/assembly.js',
  './js/analytics.js',
  './js/backup.js',
  './js/views/twostep.js',
  './icons/logo.png',
  './icons/logo-flat.png',
  './icons/favicon-16.png',
  './icons/apple-touch-icon.png',
  './js/main.js',
  './js/icons.js',
  './js/ui.js',
  './js/queries.js',
  './js/db.js',
  './js/config.js',
  './js/supa.js',
  './js/auth.js',
  './js/ledger.js',
  './js/domain.js',
  './js/views/auth.js',
  './js/views/dashboard.js',
  './js/views/portal.js',
  './js/views/members.js',
  './js/views/collections.js',
  './js/views/loans.js',
  './js/views/reports.js',
  './js/views/audit.js',
  './js/views/settings.js',
  './js/views/account.js',
  './js/views/social.js',
];

self.addEventListener('install', event => {
  event.waitUntil(
    // cache:'reload' skips the browser's HTTP cache (GitHub Pages sends max-age=600), so a new version never re-caches stale files.
    caches.open(CACHE).then(cache => cache.addAll(PRECACHE.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== FONTS).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    // Web fonts: serve from cache instantly, refresh in the background, so the brand type also works offline.
    event.respondWith(caches.open(FONTS).then(async c => {
      const hit = await c.match(request);
      const net = fetch(request).then(r => { if (r.ok || r.type === 'opaque') c.put(request, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }));
    return;
  }
  if (url.origin !== self.location.origin) return;     // Supabase and everything else: never touched

  event.respondWith(
    caches.match(request).then(cached => {
      if (cached) {
        // Refresh the cache in the background (stale-while-revalidate).
        fetch(request, { cache: 'no-cache' }).then(fresh => {
          if (fresh.ok) caches.open(CACHE).then(c => c.put(request, fresh.clone()));
        }).catch(() => {});
        return cached;
      }
      return fetch(request)
        .then(response => {
          if (response.ok && response.type === 'basic') {
            const clone = response.clone();
            caches.open(CACHE).then(c => c.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match('./index.html')); // SPA offline fallback
    })
  );
});
/* Web Push: the server sends { title, body, tag, url }. The same tag as the in-app alert, so a transaction is never shown twice. */
self.addEventListener('push', event => {
  let d = {}; try { d = event.data ? event.data.json() : {}; } catch { /* plain-text payload */ }
  event.waitUntil(self.registration.showNotification(d.title || 'CoMSCA', {
    body: d.body || '', tag: d.tag || undefined, icon: 'icons/icon-192.png', badge: 'icons/favicon-32.png', data: { href: d.url || '#/' },
  }));
});
/* Tapping a device alert opens (or focuses) the app at the relevant screen. */
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const href = (event.notification.data && event.notification.data.href) || '#/';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) { if ('focus' in w) { await w.focus(); w.postMessage({ type: 'goto', href }); return; } }
    await self.clients.openWindow(new URL('./' + href, self.registration.scope).href);
  })());
});
