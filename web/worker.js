// Výpočty běží tady, mimo hlavní vlákno, aby stránka zůstala plynulá.
import * as ort from './vendor/ort.webgpu.min.mjs';
import {
  isMonochrome, grayTensor, applyColor, tileStarts, tileTensor, tileToRgba, featherEdges, readExif,
} from './image-math.js';

const OVERLAP = 32;
const sessions = new Map();
let manifest, gpu = null, gpuName = '', cancelled = new Set();

ort.env.wasm.wasmPaths = new URL('./vendor/', import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;

const send = (m, transfer) => self.postMessage(m, transfer ?? []);

async function init() {
  manifest = await (await fetch('./models/manifest.json')).json();
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    // Softwarovou náhražku grafiky nebereme, procesor je napřímo rychlejší (?gpu=vzdy slouží k testování).
    const fake = adapter?.info?.isFallbackAdapter || adapter?.info?.architecture === 'swiftshader';
    if (adapter && (!fake || location.search.includes('gpu=vzdy'))) {
      gpu = adapter;
      const i = adapter.info ?? {};
      gpuName = i.description || [i.vendor, i.architecture].filter(Boolean).join(' ');
    }
  } catch { /* bez grafiky se počítá na procesoru */ }
  dropOldModels().catch(() => {});
  send({ type: 'ready', gpu: !!gpu, gpuName, threads: ort.env.wasm.numThreads });
}

const partUrl = (m, part) => new URL(`./models/${part}?v=${m.version}`, import.meta.url).href;

/** Po aktualizaci aplikace uvolní místo po starých verzích modelů. */
async function dropOldModels() {
  const current = new Set(Object.values(manifest).flatMap((m) => m.parts.map((p) => partUrl(m, p))));
  const cache = await caches.open('modely');
  for (const req of await cache.keys()) if (!current.has(req.url)) await cache.delete(req);
}

/** Stáhne model po částech; napodruhé ho vezme z paměti zařízení. */
async function loadModel(name, id) {
  const m = manifest[name];
  const cache = await caches.open('modely').catch(() => null);
  const buf = new Uint8Array(m.size);
  let got = 0;
  for (const part of m.parts) {
    const url = partUrl(m, part);
    const hit = await cache?.match(url);
    const res = hit ?? await fetch(url);
    if (!res.ok) throw new Error(`Model se nepodařilo stáhnout (${res.status}).`);
    const start = got, reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf.set(value, got);
      got += value.length;
      if (!hit) send({ type: 'progress', id, stage: 'download', done: got, total: m.size });
    }
    if (!hit) {
      await cache?.put(url, new Response(buf.slice(start, got))).catch(() => {});
    }
  }
  if (got !== m.size) throw new Error('Model se stáhl neúplný. Zkuste to prosím znovu.');
  return buf;
}

// Modely, které na zdejší grafice neběží (malý limit paměti, chyba ovladače), počítá procesor.
const cpuOnly = new Set();
const onGpu = (name) => gpu && !cpuOnly.has(name)
  && manifest[name].buffer <= gpu.limits.maxStorageBufferBindingSize;

async function getSession(name, id) {
  if (sessions.has(name)) return sessions.get(name);
  // V paměti grafiky drží jen jeden model.
  for (const [k, s] of sessions) { await s.release(); sessions.delete(k); }
  const bytes = await loadModel(name, id);
  send({ type: 'progress', id, stage: 'prepare' });
  const s = await ort.InferenceSession.create(bytes, {
    executionProviders: onGpu(name) ? ['webgpu', 'wasm'] : ['wasm'],
    graphOptimizationLevel: 'all',
  });
  sessions.set(name, s);
  return s;
}

/** Spustí model; když grafika selže nebo vrátí nesmysl, zopakuje výpočet na procesoru. */
async function run(name, data, dims, id, plausible) {
  if (onGpu(name)) {
    try {
      const out = await runOnce(name, data.slice(), dims, id);
      if (plausible(out)) return out;
      console.warn(name, 'grafika vrátila nesmyslný výsledek, přecházím na procesor');
    } catch (e) { console.warn(name, 'grafika selhala, přecházím na procesor:', e); }
    await sessions.get(name)?.release().catch(() => {});
    sessions.delete(name);
    cpuOnly.add(name);
    send({ type: 'slow' });
  }
  return runOnce(name, data, dims, id);
}

const average = (a) => { let s = 0; for (let i = 0; i < a.length; i += 7) s += a[i]; return s / Math.ceil(a.length / 7); };

async function runOnce(name, data, dims, id) {
  const s = await getSession(name, id);
  const x = new ort.Tensor('float32', data, dims);
  const res = (await s.run({ [s.inputNames[0]]: x }))[s.outputNames[0]];
  const out = await res.getData();
  res.dispose?.();
  x.dispose?.();
  return out;
}

const canvas = (w, h) => {
  const c = new OffscreenCanvas(w, h), ctx = c.getContext('2d', { willReadFrequently: false });
  if (!ctx) throw new Error('Na tak velký obraz nestačí paměť. Zvolte menší zvětšení.');
  ctx.imageSmoothingQuality = 'high';
  return [c, ctx];
};
const stop = (id) => { if (cancelled.has(id)) throw new Error('zrušeno'); };

async function colorize(src, w, h, name, saturation, id) {
  const S = manifest[name].input;
  const [, sctx] = canvas(S, S);
  sctx.drawImage(src, 0, 0, S, S);
  await getSession(name, id);
  send({ type: 'progress', id, stage: 'color' });
  const ab = await run(name, grayTensor(sctx.getImageData(0, 0, S, S).data), [1, 3, S, S], id,
    (o) => Math.abs(average(o)) < 60);
  stop(id);
  const [c, ctx] = canvas(w, h);
  ctx.drawImage(src, 0, 0);
  for (let y = 0; y < h; y += 256) {
    const rows = Math.min(256, h - y), part = ctx.getImageData(0, y, w, rows);
    applyColor(part.data, w, rows, y, h, ab, S, saturation);
    ctx.putImageData(part, 0, y);
  }
  return c;
}

// Zvětšená dlaždice musí mít zhruba stejný jas jako předloha (NaN neprojde nikdy).
const matches = (input) => (o) => Math.abs(average(o) - average(input)) < 0.2;

async function upscale(src, w, h, name, scale, id) {
  const { input: T, scale: K } = manifest[name], O = T * K;
  const [out, octx] = canvas(w * scale, h * scale);
  const [tc, tctx] = canvas(O, O);
  const [ic, ictx] = canvas(T, T);
  const xs = tileStarts(w, T, OVERLAP), ys = tileStarts(h, T, OVERLAP), total = xs.length * ys.length;
  await getSession(name, id);
  const t0 = performance.now();
  let done = 0;
  for (let j = 0; j < ys.length; j++) {
    for (let i = 0; i < xs.length; i++) {
      stop(id);
      const x = xs[i], y = ys[j], cw = Math.min(T, w), ch = Math.min(T, h);
      ictx.drawImage(src, x, y, cw, ch, 0, 0, cw, ch);
      const input = tileTensor(ictx.getImageData(0, 0, cw, ch).data, cw, ch, T);
      const rgba = tileToRgba(await run(name, input.slice(), [1, 3, T, T], id, matches(input)), input, T, K);
      featherEdges(rgba, O, i ? (xs[i - 1] + T - x) * K : 0, j ? (ys[j - 1] + T - y) * K : 0, K);
      tctx.putImageData(new ImageData(rgba, O, O), 0, 0);
      octx.drawImage(tc, 0, 0, cw * K, ch * K, x * scale, y * scale, cw * scale, ch * scale);
      done++;
      send({ type: 'progress', id, stage: 'upscale', done, total, ms: performance.now() - t0 });
      // Uvolní frontu, aby prošla případná žádost o zrušení.
      await new Promise((r) => setTimeout(r));
    }
  }
  ic.width = tc.width = 0;
  return out;
}

async function job({ id, file, opts }) {
  const t0 = performance.now();
  let img;
  try { img = await createImageBitmap(file); } catch {
    throw new Error('Tento formát prohlížeč neumí otevřít. Použijte JPG, PNG nebo WebP.');
  }
  const { width: w, height: h } = img;
  if (w * h * opts.scale ** 2 > opts.maxPixels || Math.max(w, h) * opts.scale > 16384) {
    throw new Error(`Výsledek ${w * opts.scale} × ${h * opts.scale} by se nevešel do paměti. Zvolte menší zvětšení.`);
  }
  const mono = checkMono(img);
  const wantColor = opts.color === 'all' || (opts.color === 'mono' && mono);
  let cur = img;
  if (wantColor) cur = await colorize(img, w, h, opts.colorModel, opts.saturation, id);
  if (opts.scale > 1) {
    const up = await upscale(cur, w, h, opts.model, opts.scale, id);
    if (cur !== img) cur.width = 0;
    cur = up;
  }
  stop(id);
  if (cur === img) { const [c, ctx] = canvas(w, h); ctx.drawImage(img, 0, 0); cur = c; }
  const ctx = cur.getContext('2d');
  if (opts.format === 'png' && /png|webp/.test(file.type)) {
    ctx.globalCompositeOperation = 'destination-in'; // zachová průhlednost předlohy
    ctx.drawImage(img, 0, 0, cur.width, cur.height);
  }
  send({ type: 'progress', id, stage: 'save' });
  let blob = await cur.convertToBlob(opts.format === 'png' ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.95 });
  if (opts.format === 'jpeg') {
    const exif = readExif(new Uint8Array(await file.slice(0, 262144).arrayBuffer()));
    if (exif) blob = new Blob([blob.slice(0, 2), exif, blob.slice(2)], { type: 'image/jpeg' });
  }
  const size = [cur.width, cur.height];
  cur.width = 0;
  img.close();
  send({ type: 'done', id, blob, size, colored: wantColor, ms: performance.now() - t0 });
}

function checkMono(img) {
  const [, ctx] = canvas(64, 64);
  ctx.drawImage(img, 0, 0, 64, 64);
  return isMonochrome(ctx.getImageData(0, 0, 64, 64).data);
}

let queue = init().catch((e) => send({ type: 'fatal', message: String(e.message ?? e) }));
self.onmessage = ({ data }) => {
  if (data.type === 'cancel') { cancelled.add(data.id); return; }
  if (data.type === 'job') {
    queue = queue.then(() => { stop(data.id); return job(data); }).catch(async (e) => {
      if (cancelled.has(data.id)) { send({ type: 'cancelled', id: data.id }); return; }
      // Po chybě grafiky je bezpečnější model příště načíst znovu.
      sessions.clear();
      send({ type: 'error', id: data.id, message: String(e.message ?? e) });
    });
  }
};
