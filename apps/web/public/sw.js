// Astra web: app-shell cache so the SaaS opens with no network. Data lives in IndexedDB (RemoteClient).
const CACHE = 'astra-shell-v3'

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(['/', '/index.html', '/manifest.webmanifest', '/favicon.svg', '/icon-192.png'])),
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  )
  self.clients.claim()
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/v1/')) return
  // What the deployed build is (checked for updates): always the server's answer, never a kept copy.
  if (url.pathname === '/version.json') return
  if (req.mode === 'navigate') {
    // Network first for pages, falling back to the cached shell (SPA routes).
    event.respondWith(fetch(req).catch(() => caches.match('/index.html')))
    return
  }
  // Hashed assets: cache first, fill on miss.
  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone()
            caches.open(CACHE).then((c) => c.put(req, copy))
          }
          return res
        }),
    ),
  )
})
