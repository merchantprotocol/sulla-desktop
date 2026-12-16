// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const CACHE_NAME = 'sulla-remote-shell-v37';
const SHELL_ASSETS = ['/', '/index.html', '/styles.css?v=37', '/api.js?v=37', '/decisions.js?v=37', '/heartbeat.js?v=37', '/scroller.js?v=37', '/stateIcons.js?v=37', '/sync.js?v=37', '/transcript.js?v=37', '/views.js?v=37', '/app.js?v=37', '/icon-180.png', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'];

class RemotePwaServiceWorker {
  register(scope) {
    scope.addEventListener('install', (event) => {
      event.waitUntil(
        caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL_ASSETS)).then(() => scope.skipWaiting()),
      );
    });

    scope.addEventListener('activate', (event) => {
      event.waitUntil(
        caches.keys().then(keys =>
          Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))),
        ).then(() => scope.clients.claim()),
      );
    });

    scope.addEventListener('fetch', (event) => {
      const url = new URL(event.request.url);
      if (event.request.method !== 'GET' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) {
        return;
      }
      event.respondWith(
        fetch(event.request, { cache: 'no-store' })
          .then((response) => {
            if (response.ok && url.origin === scope.location.origin) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy)).catch(() => undefined);
            }
            return response;
          })
          .catch(() => caches.match(event.request)),
      );
    });
  }
}

new RemotePwaServiceWorker().register(self);
