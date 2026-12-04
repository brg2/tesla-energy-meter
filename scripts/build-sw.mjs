import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'

const files = (await readdir('dist', { recursive: true, withFileTypes: true }))
  .filter(file => file.isFile() && !['sw.js', 'connectivity.html', 'connectivity.js'].includes(file.name))
  .map(file => file.parentPath.slice('dist'.length) + '/' + file.name)
  .sort()
const hash = createHash('sha256')
hash.update(await readFile(new URL(import.meta.url)))
for (const path of files) {
  hash.update(path)
  hash.update(await readFile('dist' + path))
}

const version = hash.digest('hex').slice(0, 16)
const worker = `
const prefix = 'tesla-energy-meter-' + self.registration.scope + '-'
const version = prefix + ${JSON.stringify(version)}
const paths = ${JSON.stringify(files)}
const urls = new Set(paths.map(path => new URL('.' + path, self.registration.scope).href))
const shell = new URL('./index.html', self.registration.scope).href
const assetPrefix = new URL('./assets/', self.registration.scope).pathname
const olderCaches = async () => (await caches.keys()).filter(key => key.startsWith(prefix) && key !== version)

self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache =>
    cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' }))))
    .then(() => self.skipWaiting()))
})

self.addEventListener('activate', event => {
  // Keep the previous release's assets for any pages that are still open.
  event.waitUntil(olderCaches().then(keys => Promise.all(keys.slice(0, -1)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()))
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return
  if (event.request.mode === 'navigate' &&
      (url.pathname === new URL(self.registration.scope).pathname || url.pathname === new URL(shell).pathname)) {
    event.respondWith(caches.open(version).then(async cache =>
      await cache.match(shell) ?? fetch(event.request)))
    return
  }
  const appAsset = url.pathname.startsWith(assetPrefix) && ['script', 'style'].includes(event.request.destination)
  if (!urls.has(url.href) && !appAsset) return
  event.respondWith(caches.open(version).then(async cache => {
    const match = await cache.match(url.href, { ignoreVary: true })
    if (match) return match
    if (appAsset) {
      for (const key of (await olderCaches()).reverse()) {
        const previous = await (await caches.open(key)).match(url.href, { ignoreVary: true })
        if (previous) return previous
      }
    }
    return fetch(event.request)
  }))
})
`
await writeFile('dist/sw.js', worker)
