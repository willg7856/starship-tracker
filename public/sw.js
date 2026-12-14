// Service worker so the site can be installed as an app. Deliberately simple: everything
// comes from the network, so it's always current. Only a small offline page is stored.
const CACHE = 'starship-offline-v1'
const OFFLINE = '/offline.html'

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll([OFFLINE])))
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  )
  self.clients.claim()
})

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return // data, scripts, images: straight to the network
  event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE)))
})
