// png-squeeze-01 entry: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy (own implementation, written from the PNG spec + the kit's checker
// decoder as the format reference; the form/filter search follows the same
// ideas the kit's scale compressor documents, extended here):
//   1. Decode the input PNG to RGBA (own decoder, node:zlib inflateSync).
//   2. Analyse: distinct colours (<=256 -> palette), all-grey, all-opaque,
//      single transparent key value (tRNS instead of an alpha channel).
//   3. Build candidate forms (palette in several index orderings; grey /
//      grey+alpha / RGB / RGBA) and, for each, candidate per-row filterings
//      (fixed 0-4, minsum, pairs, per-row brute force scored by a real
//      deflate of the row against the preceding 32 KiB).
//   4. Screen every candidate with a full zlib deflate (level 6) including
//      PLTE/tRNS chunk overhead; keep the best two.
//   5. Re-deflate the finalists at level 9 / memLevel 9 under several
//      strategies (default, filtered, RLE) plus level 8, keep the smallest.
//   6. Write one IDAT chunk, correct CRCs, mode 0644. Deterministic: no
//      randomness, no time, all orderings have deterministic tie-breaks.
//
// Only node: built-in modules. No installs, no shelling out, no network.
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC mismatch`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!header || idat.length === 0 || !ended) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error(`inflate gave ${raw.length}, expected ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette PNG without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- filters
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Entropy-ish cost: sum over bytes of a fixed per-value code length table
// derived from a rough byte-frequency prior (0 and small values cheap).
// Used only as a tie-breaker-free extra heuristic choice ('entropy').
const ENTROPY_LEN = (() => {
  const t = new Float64Array(256);
  for (let v = 0; v < 256; v++) {
    const s = v < 128 ? v : 256 - v; // signed magnitude
    t[v] = 1 + Math.log2(1 + s) * 0.9 + (s === 0 ? -0.6 : 0);
  }
  return t;
})();

function entropyCost(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += ENTROPY_LEN[row[i]];
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

type FilterChoice = number | 'minsum' | 'pairs' | 'entropy' | 'brute';

/**
 * Filter `samples` row by row into `raw`. `choice` is a fixed filter, a
 * heuristic, or brute force (each filter actually deflated at level 4 with
 * the preceding 32 KiB of filtered output as dictionary, smallest kept).
 */
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, raw: Uint8Array): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else if (choice === 'entropy') cost = entropyCost(trial[t].subarray(1));
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- analysis
interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number; // (r<<24)|(g<<16)|(b<<8)|a, signed 32-bit, deterministic key
  count: number;
  first: number; // first pixel index
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when >256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, Colour>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) | 0;
      const c = counts.get(word);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, { r, g, b, a, word, count: 1, first: i });
      } else {
        c.count++;
      }
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

/** The one fully-transparent value the image may key by tRNS, or null. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- palette
const lumOf = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;

/** Transparent entries first (by alpha), then by `order` within each group. */
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const arr = [...colours];
  const cmpGroup = (x: Colour, y: Colour): number => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    return 0;
  };
  if (order === 'luminance') {
    arr.sort((x, y) => cmpGroup(x, y) || lumOf(x) - lumOf(y) || x.word - y.word);
  } else if (order === 'rgb') {
    arr.sort((x, y) => cmpGroup(x, y) || x.r - y.r || x.g - y.g || x.b - y.b || x.word - y.word);
  } else if (order === 'first') {
    arr.sort((x, y) => cmpGroup(x, y) || x.first - y.first);
  } else if (order === 'greedy') {
    // Nearest-neighbour walk through RGB space (transparent group first,
    // then opaque), starting from the most frequent colour: neighbouring
    // palette indices then hold neighbouring colours, so Sub filtering
    // along a row yields small deltas.
    const groups: Colour[][] = [[], []];
    for (const c of arr) groups[c.a === 255 ? 1 : 0].push(c);
    const out: Colour[] = [];
    for (const g of groups) {
      g.sort((x, y) => y.count - x.count || x.word - y.word);
      const rest = [...g];
      let cur = rest.shift();
      if (cur === undefined) continue;
      out.push(cur);
      while (rest.length > 0) {
        let bi = 0;
        let bd = Infinity;
        for (let i = 0; i < rest.length; i++) {
          const c = rest[i];
          const dr = c.r - cur.r;
          const dg = c.g - cur.g;
          const db = c.b - cur.b;
          const da = (c.a - cur.a) * 2;
          const d = dr * dr + dg * dg + db * db + da * da;
          if (d < bd || (d === bd && c.word < rest[bi].word)) {
            bd = d;
            bi = i;
          }
        }
        cur = rest.splice(bi, 1)[0];
        out.push(cur);
      }
    }
    return out;
  } else {
    // 'count'
    arr.sort((x, y) => cmpGroup(x, y) || y.count - x.count || x.word - y.word);
  }
  return arr;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
  label: string;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string, filters: FilterChoice[]): Form {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) | 0;
    indices[i] = index.get(word) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters, label: `palette/${order}` };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    // Several index orderings, screened unfiltered first; the best ordering
    // also gets the heuristic/brute filter trials (see encode()).
    for (const order of ['count', 'luminance', 'rgb', 'first', 'greedy']) {
      forms.push(paletteForm(rgba, colours, order, [0]));
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'entropy', 'brute'],
    label: `type${ct}${trns !== null ? '/trns' : ''}`,
  });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

interface Candidate {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  bytes: number; // screened total: zlib stream + PLTE/tRNS chunk bytes
}

/** Screen all forms/filters at level 6; return the best two candidates. */
function screen(rgba: Uint8Array, width: number, height: number): Candidate[] {
  const forms = formsOf(rgba);
  const ranked: Candidate[] = [];
  const consider = (form: Form, choice: FilterChoice) => {
    const size = height * (width * form.bpp + 1);
    // Fresh buffer per candidate: reusing a ranked candidate's buffer would
    // corrupt its filtered data.
    const data = filtered(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
    const zlib = deflateSync(data, SCREEN);
    const bytes = zlib.length + chunkBytes(form);
    const cand: Candidate = { form, choice, data, bytes };
    ranked.push(cand);
    return cand;
  };

  // Pass 1: every form with its listed filters (palette orders: filter 0).
  for (const form of forms) {
    for (const choice of form.filters) consider(form, choice);
  }
  ranked.sort((a, b) => a.bytes - b.bytes);

  // Pass 2: the best palette form (if any palette candidate is the overall
  // best, or within 5% of it) also gets minsum/pairs/entropy/brute trials.
  const bestPalette = ranked.find((c) => c.form.colourType === 3);
  const bestOverall = ranked[0];
  if (bestPalette !== undefined && bestPalette.bytes <= bestOverall.bytes * 1.05) {
    const form = bestPalette.form;
    const size = height * (width * form.bpp + 1);
    for (const choice of ['minsum', 'pairs', 'entropy', 'brute'] as FilterChoice[]) {
      const data = filtered(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
      const zlib = deflateSync(data, SCREEN);
      ranked.push({ form, choice, data, bytes: zlib.length + chunkBytes(form) });
    }
    ranked.sort((a, b) => a.bytes - b.bytes);
  }
  // Note: every candidate owns its own filtered-data buffer (see consider()).
  const top = ranked.slice(0, 2);
  return top;
}

/** Final deflate trials on a candidate's filtered data; smallest stream wins. */
function finalDeflate(data: Uint8Array): Uint8Array {
  const trials = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: constants.Z_RLE },
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: constants.Z_RLE },
    { level: 8, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 8, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_HUFFMAN_ONLY },
    { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  ];
  let best: Uint8Array | null = null;
  for (const opts of trials) {
    const z = deflateSync(data, opts);
    if (best === null || z.length < best.length) best = new Uint8Array(z);
  }
  return best as Uint8Array;
}

function encode(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const finalists = screen(rgba, width, height);
  let best: { png: Uint8Array; bytes: number } | null = null;
  for (const cand of finalists) {
    const idat = finalDeflate(cand.data);
    const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, cand.form.colourType)]];
    if (cand.form.plte !== null) chunks.push(['PLTE', cand.form.plte]);
    if (cand.form.trns !== null) chunks.push(['tRNS', cand.form.trns]);
    chunks.push(['IDAT', idat]);
    chunks.push(['IEND', new Uint8Array(0)]);
    const png = pngOf(chunks);
    if (best === null || png.length < best.bytes) best = { png, bytes: png.length };
  }
  return (best as { png: Uint8Array }).png;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(I, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
for (const id of ids) {
  const t0 = Date.now();
  const input = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const image = decodePng(input);
  const out = encode(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out, { mode: 0o644 });
  chmodSync(join(O, id, 'image.png'), 0o644); // writeFileSync's mode is masked by umask; force 0644
  console.error(`${id}: ${out.length} bytes in ${Date.now() - t0} ms`);
}
