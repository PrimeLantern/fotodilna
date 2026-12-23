// Čisté výpočty nad pixely (bez závislosti na prohlížeči), aby šly testovat i v Node.

const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const GAMMA = new Uint8ClampedArray(4097);
for (let i = 0; i <= 4096; i++) {
  const c = i / 4096;
  GAMMA[i] = Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
}
const toGamma = (v) => {
  // V tmavých tónech je krok tabulky moc hrubý, proto se tam počítá přesně.
  if (v <= 0) return 0;
  if (v >= 1) return 255;
  if (v < 0.05) return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  return GAMMA[(v * 4096 + 0.5) | 0];
};
const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
const finv = (t) => (t > 0.206893 ? t * t * t : (t - 16 / 116) / 7.787);

export function lightness(r, g, b) {
  const y = 0.212671 * LIN[r] + 0.71516 * LIN[g] + 0.072169 * LIN[b];
  return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
}

export function labToRgb(L, a, b, out, o) {
  const fy = (L + 16) / 116;
  const X = 0.950456 * finv(fy + a / 500);
  const Y = L > 7.9996 ? fy * fy * fy : L / 903.3;
  const Z = 1.088754 * finv(fy - b / 200);
  out[o] = toGamma(3.240479 * X - 1.53715 * Y - 0.498535 * Z);
  out[o + 1] = toGamma(-0.969256 * X + 1.875991 * Y + 0.041556 * Z);
  out[o + 2] = toGamma(0.055648 * X - 0.204043 * Y + 1.057311 * Z);
}

/** Je fotka černobílá (i zažloutlá nebo sépiová)? Rozhoduje rozptyl barevného odstínu, ne jeho posun. */
export function isMonochrome(rgba) {
  const n = rgba.length / 4;
  let sa = 0, sb = 0, saa = 0, sbb = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = LIN[rgba[i]], g = LIN[rgba[i + 1]], b = LIN[rgba[i + 2]];
    const x = f((0.412453 * r + 0.35758 * g + 0.180423 * b) / 0.950456);
    const y = f(0.212671 * r + 0.71516 * g + 0.072169 * b);
    const z = f((0.019334 * r + 0.119193 * g + 0.950227 * b) / 1.088754);
    const A = 500 * (x - y), B = 200 * (y - z);
    sa += A; sb += B; saa += A * A; sbb += B * B;
  }
  const spread = Math.sqrt(Math.max(0, saa / n - (sa / n) ** 2) + Math.max(0, sbb / n - (sb / n) ** 2));
  return spread < 6;
}

/** Vstup kolorovacího modelu: šedý obraz (jen jas) jako RGB v rozsahu 0–1, uspořádání NCHW. */
export function grayTensor(rgba) {
  const n = rgba.length / 4, t = new Float32Array(3 * n), px = new Uint8ClampedArray(3);
  for (let i = 0; i < n; i++) {
    labToRgb(lightness(rgba[4 * i], rgba[4 * i + 1], rgba[4 * i + 2]), 0, 0, px, 0);
    t[i] = px[0] / 255; t[n + i] = px[1] / 255; t[2 * n + i] = px[2] / 255;
  }
  return t;
}

/** Přidá barvu (kanály ab v malém rozlišení S×S) k původnímu jasu. Pracuje po řádcích od y0. */
export function applyColor(rgba, w, h, y0, fullH, ab, S, saturation) {
  const N = S * S;
  const X0 = new Int32Array(w), X1 = new Int32Array(w), FX = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const sx = Math.min(S - 1, Math.max(0, ((x + 0.5) * S) / w - 0.5));
    X0[x] = sx | 0; X1[x] = Math.min(S - 1, X0[x] + 1); FX[x] = sx - X0[x];
  }
  for (let y = 0; y < h; y++) {
    const sy = Math.min(S - 1, Math.max(0, ((y + y0 + 0.5) * S) / fullH - 0.5));
    const r0 = (sy | 0) * S, r1 = Math.min(S - 1, (sy | 0) + 1) * S, fy = sy - (sy | 0);
    for (let x = 0; x < w; x++) {
      const o = 4 * (y * w + x), fx = FX[x];
      const p = r0 + X0[x], q = r0 + X1[x], r = r1 + X0[x], s = r1 + X1[x];
      const a = (ab[p] * (1 - fx) + ab[q] * fx) * (1 - fy) + (ab[r] * (1 - fx) + ab[s] * fx) * fy;
      const b = (ab[N + p] * (1 - fx) + ab[N + q] * fx) * (1 - fy) + (ab[N + r] * (1 - fx) + ab[N + s] * fx) * fy;
      labToRgb(lightness(rgba[o], rgba[o + 1], rgba[o + 2]), a * saturation, b * saturation, rgba, o);
    }
  }
}

/** Začátky dlaždic tak, aby pokryly celou délku a překrývaly se aspoň o `overlap`. */
export function tileStarts(len, tile, overlap) {
  if (len <= tile) return [0];
  const out = [];
  for (let p = 0; p < len - tile; p += tile - overlap) out.push(p);
  out.push(len - tile);
  return out;
}

const mirror = (i, n) => {
  if (n === 1) return 0;
  const m = 2 * (n - 1), k = i % m;
  return k < n ? k : m - k;
};

/** RGBA výřez → NCHW tenzor T×T; co přesahuje okraj, se doplní zrcadlením. */
export function tileTensor(rgba, w, h, T) {
  const t = new Float32Array(3 * T * T);
  for (let y = 0; y < T; y++) {
    const sy = mirror(y, h) * w;
    for (let x = 0; x < T; x++) {
      const s = 4 * (sy + mirror(x, w)), d = y * T + x;
      t[d] = rgba[s] / 255; t[T * T + d] = rgba[s + 1] / 255; t[2 * T * T + d] = rgba[s + 2] / 255;
    }
  }
  return t;
}

function boxBlur(a, n, r) {
  const tmp = new Float32Array(n * n), w = 1 / (2 * r + 1);
  const pass = (src, dst, step, line) => {
    for (let l = 0; l < n; l++) {
      const b = l * line, at = (i) => src[b + Math.min(n - 1, Math.max(0, i)) * step];
      let s = 0;
      for (let i = -r; i <= r; i++) s += at(i);
      for (let i = 0; i < n; i++) {
        dst[b + i * step] = s * w;
        s += at(i + r + 1) - at(i - r);
      }
    }
  };
  pass(a, tmp, 1, n);
  pass(tmp, a, n, 1);
}

/**
 * Výstup modelu (NCHW, T·K) → RGBA. Modely občas posunou barvy, proto se z výstupu odečte
 * rozdíl hrubých tónů proti předloze: detail zůstane z modelu, barvy a jas z originálu.
 */
export function tileToRgba(out, input, T, K) {
  const O = T * K, rgba = new Uint8ClampedArray(4 * O * O);
  const drift = new Float32Array(T * T);
  for (let c = 0; c < 3; c++) {
    const co = c * O * O, ci = c * T * T;
    drift.fill(0);
    for (let y = 0; y < O; y++) {
      const row = ((y / K) | 0) * T;
      for (let x = 0; x < O; x++) drift[row + ((x / K) | 0)] += out[co + y * O + x];
    }
    for (let i = 0; i < T * T; i++) drift[i] = drift[i] / (K * K) - input[ci + i];
    boxBlur(drift, T, 6);
    boxBlur(drift, T, 6);
    for (let y = 0; y < O; y++) {
      const sy = Math.min(T - 1, Math.max(0, (y + 0.5) / K - 0.5)), y0 = sy | 0, fy = sy - y0;
      const r0 = y0 * T, r1 = Math.min(T - 1, y0 + 1) * T;
      for (let x = 0; x < O; x++) {
        const sx = Math.min(T - 1, Math.max(0, (x + 0.5) / K - 0.5)), x0 = sx | 0, fx = sx - x0;
        const x1 = Math.min(T - 1, x0 + 1);
        const d = (drift[r0 + x0] * (1 - fx) + drift[r0 + x1] * fx) * (1 - fy)
                + (drift[r1 + x0] * (1 - fx) + drift[r1 + x1] * fx) * fy;
        rgba[4 * (y * O + x) + c] = 255 * (out[co + y * O + x] - d);
      }
    }
  }
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return rgba;
}

/**
 * Prolnutí s už hotovou částí obrazu: u levého a horního okraje dlaždice průhlednost plynule roste.
 * `left`/`top` je skutečná šířka překryvu ve výstupních bodech (0 = dlaždice nemá souseda).
 */
export function featherEdges(rgba, O, left, top, K) {
  const ramp = (i, ov) => {
    if (!ov) return 1;
    const width = Math.min(ov, 32 * K), skip = width / 4;
    return Math.min(1, Math.max(0, (i + 0.5 - (ov - width) - skip) / (width / 2)));
  };
  const L = Float32Array.from({ length: O }, (_, i) => ramp(i, left));
  for (let y = 0; y < Math.max(top, left ? O : 0); y++) {
    const ay = ramp(y, top);
    const lim = ay < 1 ? O : left;
    for (let x = 0; x < lim; x++) rgba[4 * (y * O + x) + 3] = 255 * ay * L[x];
  }
}

/** Najde v JPEGu blok EXIF (datum, fotoaparát, poloha) a vrátí jeho kopii s otočením nastaveným na „normální“. */
export function readExif(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 < bytes.length && bytes[p] === 0xff && bytes[p + 1] !== 0xda) {
    const len = (bytes[p + 2] << 8) | bytes[p + 3];
    if (bytes[p + 1] === 0xe1 && String.fromCharCode(...bytes.subarray(p + 4, p + 8)) === 'Exif') {
      const seg = bytes.slice(p, p + 2 + len), v = new DataView(seg.buffer), t = 10;
      try {
        const le = v.getUint16(t) === 0x4949;
        const ifd = t + v.getUint32(t + 4, le), n = v.getUint16(ifd, le);
        for (let i = 0; i < n; i++) {
          const e = ifd + 2 + 12 * i;
          if (v.getUint16(e, le) === 0x0112) v.setUint16(e + 8, 1, le);
        }
        // Odpojí vložený náhled: ukazoval by starou (nekolorovanou) fotku.
        const next = ifd + 2 + 12 * n;
        if (next + 4 <= seg.length) v.setUint32(next, 0, le);
        return seg;
      } catch { return null; }
    }
    p += 2 + len;
  }
  return null;
}

let CRC;
function crc32(bytes, crc = 0) {
  CRC ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  crc = ~crc;
  for (let i = 0; i < bytes.length; i++) crc = CRC[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/** ZIP bez komprese (fotky už komprimované jsou). Soubory se čtou postupně, aby stačila paměť telefonu. */
export async function makeZip(files) {
  const parts = [], central = [], enc = new TextEncoder();
  let offset = 0;
  for (const { name, blob } of files) {
    let crc = 0;
    for (let p = 0; p < blob.size; p += 1 << 23) {
      crc = crc32(new Uint8Array(await blob.slice(p, p + (1 << 23)).arrayBuffer()), crc);
    }
    const nm = enc.encode(name);
    const head = (sig, extra) => {
      const v = new DataView(new ArrayBuffer(extra ? 46 : 30));
      v.setUint32(0, sig, true);
      let o = 4;
      if (extra) { v.setUint16(o, 20, true); o += 2; }
      v.setUint16(o, 20, true); v.setUint16(o + 2, 0x0800, true);
      v.setUint16(o + 8, 0x21, true); // datum 1. 1. 1980
      v.setUint32(o + 10, crc, true); v.setUint32(o + 14, blob.size, true); v.setUint32(o + 18, blob.size, true);
      v.setUint16(o + 22, nm.length, true);
      if (extra) v.setUint32(42, offset, true);
      return new Uint8Array(v.buffer);
    };
    parts.push(head(0x04034b50, false), nm, blob);
    central.push(head(0x02014b50, true), nm);
    offset += 30 + nm.length + blob.size;
  }
  const size = central.reduce((s, c) => s + c.length, 0);
  if (offset + size > 0xffffffff) throw new Error('Výsledky mají dohromady přes 4 GB. Uložte je prosím po částech.');
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}
