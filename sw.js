// Drží aplikaci v zařízení, aby fungovala bez internetu. Modely ukládá worker.js zvlášť.
const VERSION = 'app-1';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'worker.js', 'image-math.js', 'manifest.webmanifest',
  'models/manifest.json', 'icons/icon-192.png', 'icons/icon-512.png', 'vendor/ort.webgpu.min.mjs',
  'vendor/ort-wasm-simd-threaded.asyncify.mjs', 'vendor/ort-wasm-simd-threaded.asyncify.wasm'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION && k !== 'modely') await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const kept = await cache.match(e.request, { ignoreSearch: true });
    // Velké knihovny z paměti, ostatní nejdřív ze sítě, aby se nová verze aplikace projevila hned.
    let res = /\/(vendor|icons)\//.test(url.pathname) ? kept : null;
    if (!res) {
      try {
        res = await fetch(e.request, kept ? { cache: 'no-cache', signal: AbortSignal.timeout(4000) } : {});
        if (kept && res.ok) await cache.put(url.href.split('?')[0], res.clone());
      } catch (err) {
        if (!kept) throw err;
        res = kept;
      }
    }
    // Tyto hlavičky odemknou výpočet na více vláknech.
    const h = new Headers(res.headers);
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Cross-Origin-Embedder-Policy', 'require-corp');
    h.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  })());
});
