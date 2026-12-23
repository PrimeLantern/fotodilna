import { makeZip } from './image-math.js';

const $ = (id) => document.getElementById(id);
const phone = navigator.userAgentData?.mobile ?? /Android|iPhone/i.test(navigator.userAgent);
const items = [];
let manifest, nextId = 1, running = false, ready = false, wakeLock = null;

// ---------- Nastavení ----------
const saved = JSON.parse(localStorage.getItem('nastaveni') ?? '{}');
const radio = (name) => document.querySelector(`input[name="${name}"]:checked`)?.value;

function addChoices(box, name, kind) {
  for (const [key, m] of Object.entries(manifest).filter(([, m]) => m.kind === kind)) {
    const label = document.createElement('label'), input = document.createElement('input'), span = document.createElement('span');
    Object.assign(input, { type: 'radio', name, value: key, checked: !!(phone ? m.phoneDefault : m.pcDefault) });
    span.textContent = m.label;
    label.append(input, span);
    box.append(label);
  }
  box.hidden = box.children.length < 2;
}

function options() {
  return {
    scale: +radio('scale'), model: radio('model'), color: radio('color'), colorModel: radio('color-model'),
    saturation: $('saturation').value / 100, format: radio('format'),
    maxPixels: (phone ? 100 : 260) * 1e6,
  };
}

function syncSettings() {
  $('model-box').hidden = radio('scale') === '1';
  $('model-hint').textContent = manifest[radio('model')]?.hint ?? '';
  $('color-more').hidden = radio('color') === 'none';
  $('sat-out').textContent = `${$('saturation').value} %`;
  const s = { saturation: $('saturation').value };
  for (const n of ['scale', 'model', 'color', 'color-model', 'format']) s[n] = radio(n);
  try { localStorage.setItem('nastaveni', JSON.stringify(s)); } catch { /* soukromé okno */ }
  refresh();
}

// ---------- Fotky ----------
const mb = (n) => (n / 1e6).toLocaleString('cs', { maximumFractionDigits: 1 });
const time = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${Math.max(1, s)} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

function addFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith('image/') && !/\.(jpe?g|png|webp|avif|bmp|hei[cf])$/i.test(file.name)) continue;
    const it = { id: nextId++, file, url: URL.createObjectURL(file), state: 'waiting' };
    const li = document.createElement('li');
    li.innerHTML = `<img class="thumb" alt=""><div><div class="name"></div><p class="meta"></p><progress hidden></progress></div>
      <div class="acts"><button class="view" hidden>Porovnat</button><button class="save" hidden>Uložit</button><button class="remove">Odebrat</button></div>`;
    const q = (s) => li.querySelector(s);
    q('.name').textContent = file.name;
    q('.thumb').src = it.url;
    q('.thumb').onload = (e) => { it.w ??= e.target.naturalWidth; it.h ??= e.target.naturalHeight; draw(it); };
    q('.view').onclick = () => openViewer(it);
    q('.save').onclick = () => save([it]);
    q('.remove').onclick = () => (it.state === 'working' ? worker.postMessage({ type: 'cancel', id: it.id }) : remove(it));
    Object.assign(it, { li, q });
    items.push(it);
    $('list').append(li);
    draw(it);
  }
  refresh();
}

function remove(it) {
  if (it.state === 'queued') worker.postMessage({ type: 'cancel', id: it.id });
  URL.revokeObjectURL(it.url);
  if (it.outUrl) URL.revokeObjectURL(it.outUrl);
  it.li.remove();
  items.splice(items.indexOf(it), 1);
  settle();
}

const STAGES = { prepare: 'Připravuji model…', color: 'Koloruji…', save: 'Ukládám výsledek…' };
function draw(it) {
  const { q } = it, busy = it.state === 'working', done = it.state === 'done';
  const dims = it.w ? `${it.w} × ${it.h}` : '';
  let text = dims;
  if (it.state === 'queued') text = `${dims}, čeká ve frontě`;
  if (busy) {
    const p = it.progress ?? {};
    text = STAGES[p.stage] ?? 'Začínám…';
    if (p.stage === 'download') text = `Stahuji model (jen poprvé): ${mb(p.done)} z ${mb(p.total)} MB`;
    if (p.stage === 'upscale') text = `Zvětšuji, zbývá asi ${time((p.ms / p.done) * (p.total - p.done))}`;
    const bar = q('progress');
    if (p.total) { bar.max = p.total; bar.value = p.done; } else bar.removeAttribute('value');
  }
  if (done) text = `${dims} → ${it.size.join(' × ')}, ${mb(it.blob.size)} MB, ${time(it.ms)}${it.colored ? ', kolorováno' : ''}`;
  if (it.state === 'error') text = it.message;
  q('.meta').textContent = text;
  q('.meta').classList.toggle('bad', it.state === 'error');
  q('progress').hidden = !busy;
  q('.view').hidden = q('.save').hidden = !done;
  q('.remove').textContent = busy ? 'Zrušit' : 'Odebrat';
}

const pending = () => items.filter((i) => i.state === 'waiting' || i.state === 'error' || i.state === 'done');
function refresh() {
  $('bar').hidden = !items.length;
  const done = items.filter((i) => i.state === 'done').length;
  $('save-all').hidden = done < 2;
  $('start').disabled = !ready || running || !pending().length;
  $('start').textContent = running ? 'Pracuji…' : done && done === items.length ? 'Zpracovat znovu' : 'Spustit';
  $('clear').disabled = running;
  $('summary').textContent = running || done ? `Hotovo ${done} z ${items.length}` : '';
  document.title = running ? `(${done}/${items.length}) Fotodílna` : 'Fotodílna';
}

async function start() {
  const o = options();
  if (o.scale === 1 && o.color === 'none') { $('summary').textContent = 'Zvolte zvětšení nebo kolorování.'; return; }
  // Napoprvé vezme vše; když část zbývá, hotové fotky nepřepočítává.
  let todo = items.filter((i) => i.state !== 'done');
  if (!todo.length) todo = [...items];
  running = true;
  for (const it of todo) {
    if (it.outUrl) URL.revokeObjectURL(it.outUrl);
    // Nové číslo úlohy, aby na ni nepůsobilo dřívější zrušení.
    Object.assign(it, { id: nextId++, state: 'queued', outUrl: null, blob: null, progress: null });
    worker.postMessage({ type: 'job', id: it.id, file: it.file, opts: o });
    draw(it);
  }
  refresh();
  keepAwake();
}

function settle() {
  running = items.some((i) => i.state === 'queued' || i.state === 'working');
  if (!running) { wakeLock?.release(); wakeLock = null; }
  refresh();
}

// Telefon by při zhasnutém displeji výpočet pozastavil.
async function keepAwake() {
  if (!running || document.hidden) return;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* nevadí */ }
}
document.addEventListener('visibilitychange', keepAwake);

// ---------- Výpočet ----------
const worker = new Worker(`./worker.js${location.search}`, { type: 'module' });
worker.onerror = () => { $('device').textContent = 'Výpočetní část se nepodařilo spustit. Aktualizujte prosím prohlížeč.'; $('device').className = 'warn'; };
worker.onmessage = ({ data: m }) => {
  if (m.type === 'ready') {
    ready = true;
    $('device').textContent = m.gpu
      ? `Počítá přímo v tomto zařízení na grafice${m.gpuName ? ` (${m.gpuName})` : ''}. Fotky nikam neodesílá.`
      : 'Prohlížeč nezpřístupnil grafiku, počítá se na procesoru. Bude to výrazně pomalejší.';
    $('device').classList.toggle('warn', !m.gpu);
    return refresh();
  }
  if (m.type === 'fatal') { $('device').textContent = m.message; $('device').className = 'warn'; return; }
  if (m.type === 'slow') {
    $('device').textContent = 'Tento model na zdejší grafice neběží, počítá ho procesor. Potrvá to déle.';
    $('device').className = 'warn';
    return;
  }
  const it = items.find((i) => i.id === m.id);
  if (!it) return;
  if (m.type === 'progress') { it.state = 'working'; it.progress = m; }
  if (m.type === 'done') Object.assign(it, { state: 'done', blob: m.blob, size: m.size, colored: m.colored, ms: m.ms, outUrl: URL.createObjectURL(m.blob), ext: m.blob.type === 'image/png' ? 'png' : 'jpg' });
  if (m.type === 'error') Object.assign(it, { state: 'error', message: m.message });
  if (m.type === 'cancelled') it.state = 'waiting';
  draw(it);
  if (m.type !== 'progress') settle();
};

// ---------- Ukládání ----------
function outName(it, used) {
  const base = it.file.name.replace(/\.[^.]+$/, '');
  const tag = [it.size[0] > it.w && `${Math.round(it.size[0] / it.w)}x`, it.colored && 'barva'].filter(Boolean).join('-') || 'uprava';
  let name = `${base}_${tag}.${it.ext}`;
  for (let n = 2; used?.has(name); n++) name = `${base}_${tag} (${n}).${it.ext}`;
  used?.add(name);
  return name;
}
function download(blob, name) {
  const a = document.createElement('a'), url = URL.createObjectURL(blob);
  Object.assign(a, { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function save(list) {
  const used = new Set(), files = list.map((it) => ({ blob: it.blob, name: outName(it, used) }));
  if (files.length === 1) return download(files[0].blob, files[0].name);
  if (window.showDirectoryPicker && !phone) {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
      for (const f of files) {
        const w = await (await dir.getFileHandle(f.name, { create: true })).createWritable();
        await w.write(f.blob);
        await w.close();
      }
      $('summary').textContent = `Uloženo ${files.length} fotek do složky ${dir.name}.`;
    } catch (e) {
      if (e.name !== 'AbortError') $('summary').textContent = `Uložení se nepovedlo: ${e.message}`;
    }
    return;
  }
  $('save-all').disabled = true;
  try { download(await makeZip(files), 'fotodilna.zip'); } catch (e) { $('summary').textContent = e.message; }
  $('save-all').disabled = false;
}

// ---------- Porovnání ----------
let shown;
function fit(full) {
  const s = $('stage'), [w, h] = shown.size, d = devicePixelRatio;
  const k = full ? 1 / d : Math.min(s.clientWidth / w, s.clientHeight / h, 1 / d);
  $('after').style.width = `${w * k}px`;
  $('after').style.height = `${h * k}px`;
  $('zoom').textContent = full ? 'Celá fotka' : 'Detail 1:1';
  $('zoom').dataset.full = full ? '1' : '';
  if (full) s.scrollTo((w * k - s.clientWidth) / 2, (h * k - s.clientHeight) / 2);
}
const wipe = (v) => { $('wipe').value = v; $('frame').style.setProperty('--w', `${v}%`); };
function openViewer(it) {
  shown = it;
  $('after').src = it.outUrl;
  $('before').src = it.url;
  wipe(50);
  $('viewer').showModal();
  fit(false);
}
$('wipe').oninput = (e) => wipe(e.target.value);
$('frame').onpointermove = (e) => {
  if (e.pointerType !== 'mouse') return; // na telefonu prst posouvá fotku, dělicí čáru řídí jezdec
  const r = $('frame').getBoundingClientRect();
  wipe(((e.clientX - r.left) / r.width) * 100);
};
$('zoom').onclick = () => fit(!$('zoom').dataset.full);
$('close').onclick = () => $('viewer').close();
$('viewer').onclose = () => { $('after').removeAttribute('src'); $('before').removeAttribute('src'); };

// ---------- Ovládání ----------
$('files').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
for (const t of ['dragover', 'dragleave', 'drop']) {
  document.addEventListener(t, (e) => {
    e.preventDefault();
    $('drop').classList.toggle('over', t === 'dragover');
    if (t === 'drop') addFiles(e.dataTransfer.files);
  });
}
$('start').onclick = start;
$('save-all').onclick = () => save(items.filter((i) => i.state === 'done'));
$('clear').onclick = () => { for (const it of [...items]) remove(it); };
$('settings').oninput = syncSettings;
addEventListener('beforeunload', (e) => { if (running) e.preventDefault(); });

manifest = await (await fetch('./models/manifest.json')).json();
addChoices($('model'), 'model', 'upscale');
addChoices($('color-model'), 'color-model', 'color');
for (const [n, v] of Object.entries(saved)) {
  if (n === 'saturation') $('saturation').value = v;
  else { const el = document.querySelector(`input[name="${n}"][value="${CSS.escape(v ?? '')}"]`); if (el) el.checked = true; }
}
syncSettings();

// Provoz bez internetu a víc vláken procesoru. Po prvním spuštění se stránka jednou obnoví.
if ('serviceWorker' in navigator) {
  await navigator.serviceWorker.register('./sw.js').catch(() => {});
  if (!crossOriginIsolated && !sessionStorage.getItem('obnoveno')) {
    await navigator.serviceWorker.ready;
    sessionStorage.setItem('obnoveno', '1');
    if (!items.length) location.reload();
  }
}
