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

self.addEventListener('install', event => {
  event.waitUntil(caches.open(version).then(cache =>
    cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' })))))
})

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(prefix) && key !== version)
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
  if (urls.has(url.href)) event.respondWith(caches.open(version).then(async cache =>
    await cache.match(url.href, { ignoreVary: true }) ?? fetch(event.request)))
})
`
await writeFile('dist/sw.js', worker)
