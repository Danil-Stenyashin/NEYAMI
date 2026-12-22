import { AUDIO } from './offline.js';
import { partial } from './ranges.js';

const CACHE = 'neyami-shell-v15';
const SHELL = [
  '/', '/app.js', '/style.css', '/audio-features.js', '/crossfade.js', '/eq.js', '/icons.js', '/ui.js', '/session.js', '/manifest.webmanifest',
  '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png',
  '/offline.js', '/ranges.js', '/cloud.js', '/soundcloud-privacy.html',
];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(k => k.startsWith('neyami-shell-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (/^\/api\/tracks\/\d+\/stream$/.test(url.pathname) && url.searchParams.has('v')) {
    event.respondWith((async () => {
      const match = await caches.match(req.url, { cacheName: AUDIO });
      return match ? partial(match, req.headers.get('range')) : fetch(req);
    })());
    return;
  }
  if (!SHELL.includes(url.pathname) || url.search) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res.ok) await cache.put(req, res.clone()).catch(() => {});
      return res;
    } catch {
      return (await cache.match(req)) ?? new Response('Нет сети', { status: 503 });
    }
  })());
});
