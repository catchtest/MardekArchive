'use strict'

// Each hosted copy owns only its directory and the files in its build receipt.
const scope = self.registration.scope
const storage = caches.open('mardek:' + scope).catch(() => null)
const pending = new Map()
let revision = new URL(self.location).searchParams.get('v')
let manifest

function cacheable(response) {
  return response.ok && !response.redirected && !/\bno-store\b/i.test(response.headers.get('cache-control'))
}

// Share simultaneous requests, including multiple SVG views of the same NPC.
// A failed or quota-limited write must never interrupt reading.
async function cached(url) {
  const cache = await storage
  const hit = await cache?.match(url).catch(() => null)
  if (hit) return hit
  if (!pending.has(url)) {
    // These URLs change only when their bytes change. The HTTP cache may
    // already hold the exact response from the first, uncontrolled visit.
    const request = fetch(url, { cache: 'force-cache' }).then(async response => {
      // Some static hosts return their HTML fallback with status 200.
      if (cache && cacheable(response) && !/^text\/html/i.test(response.headers.get('content-type'))) {
        await cache.put(url, response.clone()).catch(() => {})
      }
      return response
    }).finally(() => pending.delete(url))
    pending.set(url, request)
  }
  return (await pending.get(url)).clone()
}

function versions() {
  if (!manifest) {
    manifest = cached(scope + 'archive-assets.json?v=' + revision)
      .then(response => response.ok ? response.json() : null)
      .catch(() => null)
  }
  return manifest
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim())
  event.waitUntil((async () => {
    const cache = await storage
    if (!cache) return
    const current = await versions()
    if (!current) return
    for (const request of await cache.keys()) {
      const [path, version] = request.url.slice(scope.length).split('?v=')
      if (version && version !== (path === 'archive-assets.json' ? revision : current[path])) {
        await cache.delete(request)
      }
    }
  })().catch(() => {}))
})

async function navigate(request, path) {
  const cache = await storage
  const key = scope + (path || 'index.html')
  try {
    // Recheck only the small shell. A deployment can change even within
    // a static server's one-second Last-Modified resolution.
    const response = await fetch(request, { cache: 'no-store' })
    if (!response.ok || response.redirected) return response
    const html = await response.clone().text()
    const next = html.match(/archive-sw\.js\?v=([a-f0-9]+)/)?.[1]
    if (next) {
      // The old worker can control the first navigation after an update.
      // Retry an unavailable manifest on the next visit, not on every image.
      revision = next
      manifest = null
    }
    if (cache && cacheable(response)) await cache.put(key, response.clone()).catch(() => {})
    return response
  } catch (error) {
    const offline = await cache?.match(key)
    if (offline) return offline
    throw error
  }
}

async function audioRange(response, [, start, end]) {
  const audio = await response.blob()
  const first = start ? Number(start) : Math.max(0, audio.size - Number(end))
  const last = start && end ? Math.min(Number(end), audio.size - 1) : audio.size - 1
  const headers = { 'Accept-Ranges': 'bytes' }
  if (first > last) {
    headers['Content-Range'] = 'bytes */' + audio.size
    return new Response(null, { status: 416, headers })
  }
  headers['Content-Type'] = audio.type || 'audio/mpeg'
  headers['Content-Range'] = `bytes ${first}-${last}/${audio.size}`
  headers['Content-Length'] = last - first + 1
  return new Response(audio.slice(first, last + 1), { status: 206, headers })
}

async function asset(request, path, search, range) {
  const files = await versions()
  if (!files) return fetch(request, { cache: 'reload' })
  const hash = files[path]
  if (!hash || (search && search !== '?v=' + hash)) return fetch(request)
  const response = await cached(scope + path + '?v=' + hash)
  if (range && response.status === 200 && !/^text\/html/i.test(response.headers.get('content-type'))) {
    return audioRange(response, range)
  }
  return response
}

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET' || !request.url.startsWith(scope)) return
  const path = request.url.slice(scope.length).split(/[?#]/, 1)[0]
  const requestedRange = request.headers.get('range')
  if (/^music\/[a-z0-9]+(?:-[a-z0-9]+)*\.mp3$/.test(path)) {
    const range = requestedRange && /^bytes=(\d*)-(\d*)$/i.exec(requestedRange)
    if (requestedRange && (!range || (!range[1] && !range[2]) || request.headers.has('if-range'))) return
    // Cache one complete track. Native playback and seeking read slices of the same bytes.
    event.respondWith(asset(request, path, new URL(request.url).search, range))
    return
  }
  if (requestedRange) return
  if (request.mode === 'navigate' && ['', 'index.html'].includes(path)) {
    event.respondWith(navigate(request, path))
  } else if (/\.(js|css|svg|webp|json|bin|woff2)$/.test(path) && !['archive-sw.js', 'archive-assets.json'].includes(path)) {
    event.respondWith(asset(request, path, new URL(request.url).search))
  }
})
