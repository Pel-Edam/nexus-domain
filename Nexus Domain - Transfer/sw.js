// Nexus Domain service worker: every page load goes to the network first and
// the cache is only a fallback, so an update is never held back by the cache.
// The API is never cached - a stale door is worse than no door.
// The server fills __NEXUS_VERSION__ from version.txt when it sends this file,
// so an updated program gets a fresh cache name and old cached files are dropped.
const CACHE = 'nexus-shell-__NEXUS_VERSION__'
const SHELL = ['/', '/app.js', '/ui-utils.mjs', '/ui-help.mjs', '/style.css', '/favicon.svg', '/icon.png', '/manifest.webmanifest']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone()
          caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {})
        }
        return response
      })
      .catch(() => caches.match(event.request).then((hit) => hit || Response.error()))
  )
})
