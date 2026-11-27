// png-squeeze-01 entry: a lossless PNG re-encoder.
// For each 1280x720 screenshot it picks the smallest exact PNG among several
// colour-type forms (palette / grey / grey+alpha / RGB / RGBA, with a tRNS
// key where the image allows it) and per-row filter choices (fixed filters,
// minimum-sum, fewest-pairs, and a brute-force search that weighs each row
// by actually compressing it), then writes the winner with the smallest of
// zlib level 9 and a custom lazy-match + dynamic-Huffman DEFLATE.
// Pure Node.js standard library, no network, no clock, no randomness:
// two runs on the same input write byte-identical outputs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

// ---------- PNG container ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngFile(chunks) {
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])];
  for (const [type, data] of chunks) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 4, 'ascii');
    const crcIn = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(crcIn, 0, crcIn.length), 0);
    parts.push(head, data, crc);
  }
  return Buffer.concat(parts);
}
function ihdr(w, h, ct) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(w, 0);
  d.writeUInt32BE(h, 4);
  d[8] = 8;
  d[9] = ct;
  return d;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function unfilterRow(type, row, prev, bpp, out) {
  const n = row.length;
  if (type === 0) { out.set(row); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = (row[i] + (i >= bpp ? out[i - bpp] : 0)) & 255; return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = (row[i] + (prev ? prev[i] : 0)) & 255; return; }
  if (type === 3) { for (let i = 0; i < n; i++) out[i] = (row[i] + (((i >= bpp ? out[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1)) & 255; return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = (row[i] + paeth(a, b, c)) & 255;
  }
}
function decodePng(buf) {
  let at = 8, width = 0, height = 0, ct = 0, palette = null, trns = null;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('ascii', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); ct = data[9]; }
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const ch = CHANNELS[ct], stride = width * ch;
  const samples = new Uint8Array(width * height * ch);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    unfilterRow(raw[y * (stride + 1)], row, prev, ch, out);
    prev = out;
  }
  const rgba = new Uint8Array(width * height * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) { for (let i = 0, d = 0; i < samples.length; i += 3, d += 4) { rgba[d] = samples[i]; rgba[d + 1] = samples[i + 1]; rgba[d + 2] = samples[i + 2]; rgba[d + 3] = 255; } }
  else if (ct === 0) { for (let i = 0, d = 0; i < samples.length; i++, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i]; rgba[d + 3] = 255; } }
  else if (ct === 4) { for (let i = 0, d = 0; i < samples.length; i += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i]; rgba[d + 3] = samples[i + 1]; } }
  else if (ct === 3) {
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      const p = samples[i] * 3;
      rgba[d] = palette[p]; rgba[d + 1] = palette[p + 1]; rgba[d + 2] = palette[p + 2];
      rgba[d + 3] = trns && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  if (trns && (ct === 0 || ct === 2)) {
    if (ct === 0) {
      const key = trns[1];
      for (let d = 0; d < rgba.length; d += 4) if (rgba[d] === key) rgba[d + 3] = 0;
    } else {
      const kr = trns[1], kg = trns[3], kb = trns[5];
      for (let d = 0; d < rgba.length; d += 4) if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
    }
  }
  return { rgba, width, height };
}

// ---------- image analysis and forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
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
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------- filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); }
  else if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); }
  else if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); }
  else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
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
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { bytes, data, form, choice };
    }
  }
  return best;
}

// ---------- custom DEFLATE: lazy LZ77 with hash chains + dynamic Huffman ----------
// Written from RFC 1951. The stream it emits is a raw deflate stream; the
// caller wraps it in a zlib header and Adler-32. Deterministic: fixed
// chain limit, fixed block size, no clock, no randomness.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (LEN_BASE[m] <= len) lo = m; else hi = m - 1; }
  return lo;
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return lo;
}
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  let count = 0, one = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { count++; one = i; }
  if (count === 0) return lens;
  if (count === 1) { lens[one] = 1; return lens; }
  const heap = [];
  const cmp = (a, b) => a.f - b.f;
  const push = (it) => { heap.push(it); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (cmp(heap[p], heap[i]) <= 0) break; const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p; } };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let s = i;
        if (l < heap.length && cmp(heap[l], heap[s]) < 0) s = l;
        if (r < heap.length && cmp(heap[r], heap[s]) < 0) s = r;
        if (s === i) break;
        const t = heap[s]; heap[s] = heap[i]; heap[i] = t; i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push({ f: freq[i], syms: [i] });
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, syms: a.syms.concat(b.syms), l: a, r: b });
  }
  const depth = new Uint16Array(n);
  const walk = (node, d) => {
    if (node.syms.length === 1) { depth[node.syms[0]] = d; return; }
    walk(node.l, d + 1); walk(node.r, d + 1);
  };
  walk(heap[0], 0);
  const blCount = new Uint16Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    const d = depth[i];
    if (d === 0) continue;
    if (d > maxBits) { blCount[maxBits]++; overflow++; }
    else blCount[d]++;
  }
  while (overflow > 0) {
    let m = maxBits - 1;
    while (blCount[m] === 0) m--;
    blCount[m]--; blCount[m + 1] += 2; blCount[maxBits]--;
    overflow -= 2;
  }
  const order = [...Array(n).keys()].filter((i) => freq[i] > 0).sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let len = 1; len <= maxBits; len++) for (let j = 0; j < blCount[len]; j++) lens[order[k++]] = len;
  return lens;
}
function codesFromLengths(lens) {
  let maxBits = 0;
  for (const l of lens) if (l > maxBits) maxBits = l;
  const blCount = new Uint16Array(maxBits + 1);
  for (const l of lens) if (l) blCount[l]++;
  const next = new Uint16Array(maxBits + 2);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint16Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i]) codes[i] = next[lens[i]]++;
  return { codes, maxBits };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeCode(code, len) { this.write(reverseBits(code, len), len); }
  bits() { return this.bytes.length * 8 + this.nbits; }
  result() {
    if (this.nbits > 0) this.bytes.push(this.acc & 255);
    return new Uint8Array(this.bytes);
  }
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_LIT = codesFromLengths(FIXED_LIT_LEN);
const FIXED_DIST = codesFromLengths(FIXED_DIST_LEN);
const DEFLATE_CHAIN = 1024;
const DEFLATE_BLOCK = 200000;
const DEFLATE_WINDOW = 32768;
function lzParse(data, start, end) {
  const n = end - start;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lit = [], len = [], dist = [];
  const hashAt = (p) => (((data[start + p] << 10) ^ (data[start + p + 1] << 5) ^ data[start + p + 2]) & 32767);
  const insert = (pos) => {
    if (pos + 2 >= n) return;
    const h = hashAt(pos);
    prev[pos] = head[h];
    head[h] = pos;
  };
  const bestAt = (p) => {
    let bestLen = 0, bestDist = 0;
    let cand = head[hashAt(p)];
    let tries = 0;
    const maxDist = Math.min(p, DEFLATE_WINDOW);
    while (cand >= 0 && tries++ < DEFLATE_CHAIN) {
      const d = p - cand;
      if (d > maxDist) break;
      let l = 0;
      const ml = Math.min(258, n - p);
      while (l < ml && data[start + cand + l] === data[start + p + l]) l++;
      if (l >= 3 && l > bestLen) {
        bestLen = l; bestDist = d;
        if (l === ml) break;
      }
      cand = prev[cand];
    }
    return [bestLen, bestDist];
  };
  let p = 0;
  while (p < n) {
    if (p + 2 >= n) { lit.push(data[start + p]); len.push(0); dist.push(0); p++; continue; }
    const [bl, bd] = bestAt(p);
    if (bl >= 3 && p + 3 < n) {
      const [nl] = bestAt(p + 1);
      if (nl > bl + 1) {
        lit.push(data[start + p]); len.push(0); dist.push(0);
        insert(p); p++;
        continue;
      }
    }
    if (bl >= 3) {
      lit.push(257 + lenCode(bl)); len.push(bl); dist.push(bd);
      for (let k = 0; k < bl; k++) insert(p + k);
      p += bl;
    } else {
      lit.push(data[start + p]); len.push(0); dist.push(0);
      insert(p); p++;
    }
  }
  return { lit, len, dist };
}
function dynamicPlan(seq) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < seq.lit.length; i++) {
    litFreq[seq.lit[i]]++;
    if (seq.len[i]) distFreq[distCode(seq.dist[i])]++;
  }
  litFreq[256]++;
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  let hlit = 288, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const seqLen = hlit + hdist;
  const rleSyms = [], rleExtra = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seqLen) {
    const v = all[i];
    let run = 1;
    while (i + run < seqLen && all[i + run] === v && run < 138) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rleSyms.push(18); rleExtra.push(take - 11); clFreq[18]++; r -= take; }
      if (r >= 3) { rleSyms.push(17); rleExtra.push(r - 3); clFreq[17]++; r = 0; }
      while (r-- > 0) { rleSyms.push(0); rleExtra.push(0); clFreq[0]++; }
    } else {
      rleSyms.push(v); rleExtra.push(0); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rleSyms.push(16); rleExtra.push(take - 3); clFreq[16]++; r -= take; }
      while (r-- > 0) { rleSyms.push(v); rleExtra.push(0); clFreq[v]++; }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  return { litLen, distLen, hlit, hdist, hclen, clLen, rleSyms, rleExtra };
}
function emitData(w, seq, litCodes, litLen, distCodes, distLen) {
  for (let i = 0; i < seq.lit.length; i++) {
    const s = seq.lit[i];
    w.writeCode(litCodes[s], litLen[s]);
    if (seq.len[i]) {
      const lc = s - 257;
      const eb = LEN_EXTRA[lc];
      if (eb) w.write(seq.len[i] - LEN_BASE[lc], eb);
      const dc = distCode(seq.dist[i]);
      w.writeCode(distCodes[dc], distLen[dc]);
      const ed = DIST_EXTRA[dc];
      if (ed) w.write(seq.dist[i] - DIST_BASE[dc], ed);
    }
  }
  w.writeCode(litCodes[256], litLen[256]);
}
function emitDynamic(w, seq, isLast, plan) {
  const litCodes = codesFromLengths(plan.litLen).codes;
  const distCodes = codesFromLengths(plan.distLen).codes;
  const clCodes = codesFromLengths(plan.clLen).codes;
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2);
  w.write(plan.hlit - 257, 5);
  w.write(plan.hdist - 1, 5);
  w.write(plan.hclen - 4, 4);
  for (let k = 0; k < plan.hclen; k++) w.write(plan.clLen[CLEN_ORDER[k]], 3);
  for (let k = 0; k < plan.rleSyms.length; k++) {
    const s = plan.rleSyms[k];
    w.writeCode(clCodes[s], plan.clLen[s]);
    if (s === 16) w.write(plan.rleExtra[k], 2);
    else if (s === 17) w.write(plan.rleExtra[k], 3);
    else if (s === 18) w.write(plan.rleExtra[k], 7);
  }
  emitData(w, seq, litCodes, plan.litLen, distCodes, plan.distLen);
}
function emitFixed(w, seq, isLast) {
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2);
  emitData(w, seq, FIXED_LIT.codes, FIXED_LIT_LEN, FIXED_DIST.codes, FIXED_DIST_LEN);
}
function dataBitsFixed(seq) {
  let bits = 3;
  for (let i = 0; i < seq.lit.length; i++) {
    const s = seq.lit[i];
    bits += FIXED_LIT_LEN[s];
    if (seq.len[i]) {
      const lc = s - 257;
      bits += LEN_EXTRA[lc] + 5 + DIST_EXTRA[distCode(seq.dist[i])];
    }
  }
  return bits + FIXED_LIT_LEN[256];
}
function dataBitsDynamic(seq, plan) {
  let bits = 3 + 5 + 5 + 4 + 3 * plan.hclen;
  for (let k = 0; k < plan.rleSyms.length; k++) {
    const s = plan.rleSyms[k];
    bits += plan.clLen[s];
    if (s === 16) bits += 2; else if (s === 17) bits += 3; else if (s === 18) bits += 7;
  }
  for (let i = 0; i < seq.lit.length; i++) {
    const s = seq.lit[i];
    bits += plan.litLen[s];
    if (seq.len[i]) {
      const lc = s - 257;
      bits += LEN_EXTRA[lc] + plan.distLen[distCode(seq.dist[i])] + DIST_EXTRA[distCode(seq.dist[i])];
    }
  }
  return bits + plan.litLen[256];
}
function deflateCustom(data) {
  const w = new BitWriter();
  const seq = lzParse(data, 0, data.length);
  const blocks = [];
  let cur = { lit: [], len: [], dist: [] };
  let bytes = 0;
  for (let i = 0; i < seq.lit.length; i++) {
    const b = seq.len[i] || 1;
    if (bytes + b > DEFLATE_BLOCK && cur.lit.length > 0) {
      blocks.push(cur);
      cur = { lit: [], len: [], dist: [] };
      bytes = 0;
    }
    cur.lit.push(seq.lit[i]); cur.len.push(seq.len[i]); cur.dist.push(seq.dist[i]);
    bytes += b;
  }
  if (cur.lit.length > 0) blocks.push(cur);
  for (let bi = 0; bi < blocks.length; bi++) {
    const blk = blocks[bi];
    const isLast = bi === blocks.length - 1;
    const hasDist = blk.dist.some((d, i) => blk.len[i] > 0);
    if (!hasDist) {
      emitFixed(w, blk, isLast);
    } else {
      const plan = dynamicPlan(blk);
      const dynBits = dataBitsDynamic(blk, plan);
      const fixBits = dataBitsFixed(blk);
      const rawBytes = blk.lit.reduce((a, _, i) => a + (blk.len[i] || 1), 0);
      const storedBits = ((w.bits() + 7) >> 3) * 8 + 40 + rawBytes * 8;
      if (dynBits <= fixBits && dynBits < storedBits) emitDynamic(w, blk, isLast, plan);
      else if (fixBits < storedBits) emitFixed(w, blk, isLast);
      else {
        w.write(isLast ? 1 : 0, 1);
        w.write(0, 2);
        const cur2 = w.bits();
        const pad = (8 - (cur2 % 8)) % 8;
        if (pad) w.write(0, pad);
        const raw = [];
        for (let i = 0; i < blk.lit.length; i++) {
          if (blk.len[i]) {
            const d = blk.dist[i];
            for (let k = 0; k < blk.len[i]; k++) raw.push(raw[raw.length - d]);
          } else raw.push(blk.lit[i]);
        }
        const len = raw.length;
        w.bytes.push(len & 255, (len >> 8) & 255, (~len) & 255, ((~len) >> 8) & 255);
        for (const b of raw) w.bytes.push(b);
      }
    }
  }
  return w.result();
}

// ---------- final encoding ----------
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function zlibWrap(rawDeflate, rawData) {
  const out = new Uint8Array(rawDeflate.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(rawDeflate, 2);
  const ad = adler32(rawData);
  out[out.length - 4] = (ad >>> 24) & 255;
  out[out.length - 3] = (ad >>> 16) & 255;
  out[out.length - 2] = (ad >>> 8) & 255;
  out[out.length - 1] = ad & 255;
  return out;
}
function encode(rgba, width, height) {
  const best = screen(rgba, width, height);
  let zlib = deflateSync(best.data, { level: 9, memLevel: 9 });
  const alt = deflateSync(best.data, { level: 9, memLevel: 9, strategy: 1 });
  if (alt.length < zlib.length) zlib = alt;
  const custom = zlibWrap(deflateCustom(best.data), best.data);
  if (custom.length < zlib.length) zlib = custom;
  const chunks = [['IHDR', ihdr(width, height, best.form.colourType)]];
  if (best.form.plte) chunks.push(['PLTE', Buffer.from(best.form.plte)]);
  if (best.form.trns) chunks.push(['tRNS', Buffer.from(best.form.trns)]);
  chunks.push(['IDAT', zlib], ['IEND', Buffer.alloc(0)]);
  return pngFile(chunks);
}

// ---------- driver ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
