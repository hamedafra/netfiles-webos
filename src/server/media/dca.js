'use strict';
// DCA (Coherent Acoustics) core decoder in plain JavaScript (fixed-point path).
// A port of FFmpeg's libavcodec/dca_core.c, dcadsp.c, dcadct.c and
// synth_filter.c (LGPL-2.1-or-later, see LICENSE.LGPL). Decodes the core of
// DCA streams, including those with ES/HD extensions (the extensions are
// skipped), into up to 5.1 channels of 24-bit-range integer PCM.
const T = require('./dca-tables');

const SUBBANDS = 32, ADPCM = 4, LFE_HISTORY = 8, CODE_BOOKS = 10, ABITS_MAX = 26;
const SAMPLE_RATES = [0, 8000, 16000, 32000, 0, 0, 11025, 22050, 44100, 0, 0, 12000, 24000, 48000, 0, 0];
const CHANNELS = [1, 2, 2, 2, 2, 3, 3, 4, 4, 5, 6, 6, 6, 7, 8, 8];
const QUANT_SEL_NBITS = [1, 2, 2, 2, 2, 3, 3, 3, 3, 3];
const QUANT_GROUP = [1, 3, 3, 3, 3, 7, 7, 7, 7, 7];
const BITALLOC_SIZES = [3, 5, 7, 9, 13, 17, 25, 33, 65, 129];
const BITALLOC_OFFSETS = [-1, -2, -3, -4, -6, -8, -12, -16, -32, -64];
const BLOCK_CODE_NBITS = [7, 10, 12, 13, 15, 17, 19];
// Speakers: 0 C, 1 L, 2 R, 3 Ls, 4 Rs, 5 LFE, 6 Cs
const SPK = { C: 0, L: 1, R: 2, Ls: 3, Rs: 4, LFE: 5, Cs: 6 };
const PRM_TO_SPKR = [
  [0], [1, 2], [1, 2], [1, 2], [1, 2], [0, 1, 2], [1, 2, 6], [0, 1, 2, 6], [1, 2, 3, 4], [0, 1, 2, 3, 4],
];
const SYNC_CORE = 0x7ffe8001;

// ---------- integer helpers (all values stay below 2^53, so doubles are exact) ----------
function clip23(a) { return a < -8388608 ? -8388608 : a > 8388607 ? 8388607 : a; }
const POW2 = []; for (let i = 0; i < 64; i++) POW2.push(Math.pow(2, i));
function norm(a, bits) { return bits > 0 ? Math.floor((a + POW2[bits - 1]) / POW2[bits]) | 0 : a | 0; }
function norm13(a) { return Math.floor((a + 4096) / 8192) | 0; }
function norm21(a) { return Math.floor((a + 1048576) / 2097152) | 0; }
function norm23(a) { return Math.floor((a + 4194304) / 8388608) | 0; }
function mul23(a, b) { return norm23(a * b); }
function mul17(a, b) { return Math.floor((a * b + 65536) / 131072) | 0; }

// ---------- bit reader ----------
function Bits(buf, start, end) {
  this.b = buf; this.pos = start * 8; this.end = end * 8;
}
Bits.prototype.get = function (n) {
  let v = 0;
  while (n > 0) {
    const p = this.pos;
    if (p >= this.end) { this.pos += n; return v * Math.pow(2, n); }
    const avail = 8 - (p & 7), take = avail < n ? avail : n;
    v = v * (1 << take) + ((this.b[p >> 3] >> (avail - take)) & ((1 << take) - 1));
    this.pos += take;
    n -= take;
  }
  return v;
};
Bits.prototype.get1 = function () { const p = this.pos++; return p < this.end ? (this.b[p >> 3] >> (7 - (p & 7))) & 1 : 0; };
Bits.prototype.sget = function (n) { const v = this.get(n); return v >= Math.pow(2, n - 1) ? v - Math.pow(2, n) : v; };
Bits.prototype.skip = function (n) { this.pos += n; };
Bits.prototype.left = function () { return this.end - this.pos; };

// ---------- Huffman tables (canonical codes from code lengths, like ff_vlc_init_from_lengths) ----------
function Vlc(pairs, offset) {
  // tree: node i has children at tree[2i], tree[2i+1]; >= 0 = next node, < 0 = leaf (~value)
  this.tree = [0, 0];
  const leaves = [];
  let code = 0;
  for (const p of pairs) {
    const sym = p[0], len = p[1];
    if (len <= 0) continue;
    leaves.push({ code: Math.floor(code / Math.pow(2, 32 - len)), len, value: sym + offset });
    code += Math.pow(2, 32 - len);
  }
  const NONE = 0x7fffffff;
  this.tree = [NONE, NONE];
  for (const l of leaves) {
    let node = 0;
    for (let i = l.len - 1; i >= 0; i--) {
      const bit = Math.floor(l.code / Math.pow(2, i)) & 1;
      const slot = node * 2 + bit;
      if (i === 0) { this.tree[slot] = ~(l.value + 65536); break; }
      if (this.tree[slot] === NONE) { this.tree[slot] = this.tree.length / 2; this.tree.push(NONE, NONE); }
      node = this.tree[slot];
    }
  }
  this.tree = Int32Array.from(this.tree);
}
Vlc.prototype.read = function (bits) {
  const tree = this.tree;
  let node = 0;
  for (let guard = 0; guard < 32; guard++) {
    const v = tree[node * 2 + bits.get1()];
    if (v < 0) return ~v - 65536;
    if (v === 0x7fffffff) throw new Error('bad Huffman code');
    node = v;
  }
  throw new Error('bad Huffman code');
};

let VLC = null;
function vlcs() {
  if (VLC) return VLC;
  const src = T.vlcSrc;
  let o = 0;
  const take = (n, offset) => {
    const pairs = [];
    for (let i = 0; i < n; i++, o += 2) pairs.push([src[o], src[o + 1]]);
    return new Vlc(pairs, offset);
  };
  const quant = [];
  for (let i = 0; i < CODE_BOOKS; i++) {
    quant.push([]);
    for (let j = 0; j < QUANT_GROUP[i]; j++) quant[i].push(take(BITALLOC_SIZES[i], BITALLOC_OFFSETS[i]));
  }
  const bitAlloc = [], scale = [], tmode = [];
  for (let i = 0; i < 5; i++) bitAlloc.push(take(12, 1));
  for (let i = 0; i < 5; i++) scale.push(take(129, -64));
  for (let i = 0; i < 4; i++) tmode.push(take(4, 0));
  VLC = { quant, bitAlloc, scale, tmode };
  return VLC;
}

// ---------- fixed-point 32-band synthesis (dcadct.c imdct_half_32 + synth_filter_fixed) ----------
const COS_A = [
  [8348215, 8027397, 7398092, 6484482, 5321677, 3954362, 2435084, 822227],
  [8027397, 5321677, 822227, -3954362, -7398092, -8348215, -6484482, -2435084],
  [7398092, 822227, -6484482, -8027397, -2435084, 5321677, 8348215, 3954362],
  [6484482, -3954362, -8027397, 822227, 8348215, 2435084, -7398092, -5321677],
  [5321677, -7398092, -2435084, 8348215, -822227, -8027397, 3954362, 6484482],
  [3954362, -8348215, 5321677, 2435084, -8027397, 6484482, 822227, -7398092],
  [2435084, -6484482, 8348215, -7398092, 3954362, 822227, -5321677, 8027397],
  [822227, -2435084, 3954362, -5321677, 6484482, -7398092, 8027397, -8348215],
];
const COS_B = [
  [8227423, 7750063, 6974873, 5931642, 4660461, 3210181, 1636536],
  [6974873, 3210181, -1636536, -5931642, -8227423, -7750063, -4660461],
  [4660461, -3210181, -8227423, -5931642, 1636536, 7750063, 6974873],
  [1636536, -7750063, -4660461, 5931642, 6974873, -3210181, -8227423],
  [-1636536, -7750063, 4660461, 5931642, -6974873, -3210181, 8227423],
  [-4660461, -3210181, 8227423, -5931642, -1636536, 7750063, -6974873],
  [-6974873, 3210181, 1636536, -5931642, 8227423, -7750063, 4660461],
  [-8227423, 7750063, -6974873, 5931642, -4660461, 3210181, -1636536],
];
const MOD_A = [4199362, 4240198, 4323885, 4454708, 4639772, 4890013, 5221943, 5660703,
  -6245623, -7040975, -8158494, -9809974, -12450076, -17261920, -28585092, -85479984];
const MOD_B = [4214598, 4383036, 4755871, 5425934, 6611520, 8897610, 14448934, 42791536];
const MOD_C = [1048892, 1051425, 1056522, 1064244, 1074689, 1087987, 1104313, 1123884,
  1146975, 1173922, 1205139, 1241133, 1282529, 1330095, 1384791, 1447815,
  -1520688, -1605358, -1704360, -1821051, -1959964, -2127368, -2332183, -2587535,
  -2913561, -3342802, -3931480, -4785806, -6133390, -8566050, -14253820, -42727120];

function sumA(i, io, o, oo, len) { for (let k = 0; k < len; k++) o[oo + k] = i[io + 2 * k] + i[io + 2 * k + 1]; }
function sumB(i, io, o, oo, len) { o[oo] = i[io]; for (let k = 1; k < len; k++) o[oo + k] = i[io + 2 * k] + i[io + 2 * k - 1]; }
function sumC(i, io, o, oo, len) { for (let k = 0; k < len; k++) o[oo + k] = i[io + 2 * k]; }
function sumD(i, io, o, oo, len) { o[oo] = i[io + 1]; for (let k = 1; k < len; k++) o[oo + k] = i[io + 2 * k - 1] + i[io + 2 * k + 1]; }
function clpV(a, len) { for (let k = 0; k < len; k++) a[k] = clip23(a[k]); }
function dctA(i, io, o, oo) {
  for (let r = 0; r < 8; r++) { let s = 0; const c = COS_A[r]; for (let j = 0; j < 8; j++) s += c[j] * i[io + j]; o[oo + r] = norm23(s); }
}
function dctB(i, io, o, oo) {
  for (let r = 0; r < 8; r++) { let s = i[io] * 8388608; const c = COS_B[r]; for (let j = 0; j < 7; j++) s += c[j] * i[io + 1 + j]; o[oo + r] = norm23(s); }
}

const bufA = new Array(32).fill(0), bufB = new Array(32).fill(0);
function imdctHalf32(out, oo, input) {
  let mag = 0;
  for (let i = 0; i < 32; i++) mag += Math.abs(input[i]);
  const shift = mag > 0x400000 ? 2 : 0, round = shift ? 2 : 0;
  const a = bufA, b = bufB;
  for (let i = 0; i < 32; i++) a[i] = (input[i] + round) >> shift;
  sumA(a, 0, b, 0, 16); sumB(a, 0, b, 16, 16); clpV(b, 32);
  sumA(b, 0, a, 0, 8); sumB(b, 0, a, 8, 8); sumC(b, 16, a, 16, 8); sumD(b, 16, a, 24, 8); clpV(a, 32);
  dctA(a, 0, b, 0); dctB(a, 8, b, 8); dctB(a, 16, b, 16); dctB(a, 24, b, 24); clpV(b, 32);
  // mod_a (b[0..15] -> a[0..15])
  for (let i = 0; i < 8; i++) a[i] = mul23(MOD_A[i], b[i] + b[8 + i]);
  for (let i = 8, k = 7; i < 16; i++, k--) a[i] = mul23(MOD_A[i], b[k] - b[8 + k]);
  // mod_b (b[16..31] -> a[16..31]); modifies its input like the C code
  for (let i = 0; i < 8; i++) b[24 + i] = mul23(MOD_B[i], b[24 + i]);
  for (let i = 0; i < 8; i++) a[16 + i] = b[16 + i] + b[24 + i];
  for (let i = 8, k = 7; i < 16; i++, k--) a[16 + i] = b[16 + k] - b[24 + k];
  clpV(a, 32);
  // mod_c (a -> b)
  for (let i = 0; i < 16; i++) b[i] = mul23(MOD_C[i], a[i] + a[16 + i]);
  for (let i = 16, k = 15; i < 32; i++, k--) b[i] = mul23(MOD_C[i], a[k] - a[16 + k]);
  for (let i = 0; i < 32; i++) b[i] = clip23(b[i] * (1 << shift));
  for (let i = 0, k = 31; i < 16; i++, k--) {
    out[oo + i] = clip23(b[i] - b[k]);
    out[oo + 16 + i] = clip23(b[i] + b[k]);
  }
}

// One channel's synthesis state.
function Synth() { this.hist1 = new Int32Array(512); this.hist2 = new Float64Array(32); this.offset = 0; }
Synth.prototype.run = function (win, out, oo, input) {
  const h = this.hist1, h2 = this.hist2, off = this.offset;
  imdctHalf32(h, off, input);
  const lim = 512 - off;
  for (let i = 0; i < 16; i++) {
    let a = h2[i] * 2097152, b = h2[i + 16] * 2097152, c = 0, d = 0, j = 0;
    for (; j < lim; j += 64) {
      a += win[i + j] * h[off + i + j];
      b += win[i + j + 16] * h[off + 15 - i + j];
      c += win[i + j + 32] * h[off + 16 + i + j];
      d += win[i + j + 48] * h[off + 31 - i + j];
    }
    for (; j < 512; j += 64) {
      a += win[i + j] * h[off + i + j - 512];
      b += win[i + j + 16] * h[off + 15 - i + j - 512];
      c += win[i + j + 32] * h[off + 16 + i + j - 512];
      d += win[i + j + 48] * h[off + 31 - i + j - 512];
    }
    out[oo + i] = clip23(norm21(a));
    out[oo + i + 16] = clip23(norm21(b));
    h2[i] = norm21(c);
    h2[i + 16] = norm21(d);
  }
  this.offset = (off - 32) & 511;
};

// ---------- decoder ----------
function DcaDecoder() {
  this.sub = []; // [ch][band] Int32Array(ADPCM + 128): history first
  for (let ch = 0; ch < 7; ch++) { const bands = []; for (let b = 0; b < SUBBANDS; b++) bands.push(new Int32Array(ADPCM + 128)); this.sub.push(bands); }
  this.lfe = new Int32Array(LFE_HISTORY + 64);
  this.synth = [];
  for (let ch = 0; ch < 7; ch++) this.synth.push(new Synth());
  this.filterPerfect = -1;
}

// Header only: { sampleRate, channels (speaker list), lfe, frameSize, samples } or null.
DcaDecoder.parseHeader = function (buf, o) {
  o = o || 0;
  if (buf.length < o + 16 || buf.readUInt32BE(o) !== SYNC_CORE) return null;
  const g = new Bits(buf, o + 4, buf.length);
  g.get1(); // normal frame
  if (g.get(5) + 1 !== 32) return null; // deficit samples
  g.get1();
  const npcmblocks = g.get(7) + 1;
  const frameSize = g.get(14) + 1;
  const amode = g.get(6);
  const rate = SAMPLE_RATES[g.get(4)];
  g.get(5); g.skip(1 + 1 + 1 + 1 + 1 + 3 + 1 + 1);
  const lfe = g.get(2);
  if (amode > 9 || !rate || lfe === 3 || npcmblocks & 7) return null;
  return { sampleRate: rate, amode, speakers: PRM_TO_SPKR[amode].concat(lfe ? [SPK.LFE] : []), lfe: lfe > 0, frameSize, samples: npcmblocks * 32 };
};

DcaDecoder.prototype.reset = function () {
  for (const ch of this.sub) for (const b of ch) b.fill(0);
  this.lfe.fill(0);
  for (const s of this.synth) { s.hist1.fill(0); s.hist2.fill(0); s.offset = 0; }
};

// Decodes the core frame at buf[o..]. Returns { sampleRate, samples, pcm: { speaker: Int32Array } }.
DcaDecoder.prototype.decode = function (buf, o) {
  o = o || 0;
  const V = vlcs();
  if (buf.readUInt32BE(o) !== SYNC_CORE) throw new Error('no DCA core sync');
  const g = new Bits(buf, o + 4, buf.length);
  // 5.3.1 frame header
  g.get1();
  if (g.get(5) + 1 !== 32) throw new Error('deficit samples not supported');
  const crc = g.get1();
  const npcmblocks = g.get(7) + 1;
  if (npcmblocks & 7 || npcmblocks > 128) throw new Error('bad PCM block count');
  const frameSize = g.get(14) + 1;
  g.pos = Math.min(g.end, g.pos); // keep
  const amode = g.get(6);
  const rate = SAMPLE_RATES[g.get(4)];
  const bitRate = T.bitRates[g.get(5)];
  if (amode > 9 || !rate) throw new Error('unsupported DCA channel mode ' + amode);
  g.skip(1); // reserved
  const drc = g.get1();
  g.get1(); // timestamp
  g.get1(); // aux
  g.get1(); // hdcd
  g.get(3); // ext audio type
  g.get1(); // ext audio present
  const syncSsf = g.get1();
  const lfePresent = g.get(2);
  const predHistory = g.get1();
  if (crc) g.skip(16);
  const filterPerfect = g.get1();
  g.get(4); g.get(2); g.get(3); // encoder rev, copy history, pcm resolution
  const sumdiffFront = g.get1(), sumdiffSurround = g.get1();
  g.get(4); // dialog normalization
  g.end = Math.min(g.end, (o + frameSize) * 8);

  if (!predHistory) for (const ch of this.sub) for (const b of ch) b.fill(0, 0, ADPCM);
  if (filterPerfect !== this.filterPerfect) {
    for (const s of this.synth) { s.hist1.fill(0); s.hist2.fill(0); s.offset = 0; }
    this.filterPerfect = filterPerfect;
  }

  // 5.3.2 primary audio coding header
  const nsubframes = g.get(4) + 1;
  const nch = g.get(3) + 1;
  if (nch !== CHANNELS[amode]) throw new Error('bad channel count');
  const nsub = [], vqStart = [], joint = [], tmodeSel = [], scaleSel = [], baSel = [], qSel = [], sfAdj = [];
  for (let ch = 0; ch < nch; ch++) { nsub[ch] = g.get(5) + 2; if (nsub[ch] > SUBBANDS) throw new Error('bad subband count'); }
  for (let ch = 0; ch < nch; ch++) vqStart[ch] = g.get(5) + 1;
  for (let ch = 0; ch < nch; ch++) { joint[ch] = g.get(3); if (joint[ch] > nch) throw new Error('bad joint index'); }
  for (let ch = 0; ch < nch; ch++) tmodeSel[ch] = g.get(2);
  for (let ch = 0; ch < nch; ch++) { scaleSel[ch] = g.get(3); if (scaleSel[ch] === 7) throw new Error('bad scale codebook'); }
  for (let ch = 0; ch < nch; ch++) { baSel[ch] = g.get(3); if (baSel[ch] === 7) throw new Error('bad bit allocation codebook'); }
  for (let ch = 0; ch < nch; ch++) { qSel[ch] = []; sfAdj[ch] = []; }
  for (let n = 0; n < CODE_BOOKS; n++) for (let ch = 0; ch < nch; ch++) qSel[ch][n] = g.get(QUANT_SEL_NBITS[n]);
  for (let n = 0; n < CODE_BOOKS; n++) for (let ch = 0; ch < nch; ch++) if (qSel[ch][n] < QUANT_GROUP[n]) sfAdj[ch][n] = T.scaleAdj[g.get(2)];
  if (crc) g.skip(16);

  const sub = this.sub, lfeBuf = this.lfe;
  const predMode = [], predVq = [], bitAlloc = [], scales = [], jointScales = [], jointSel = [];
  for (let ch = 0; ch < nch; ch++) {
    predMode[ch] = new Int8Array(SUBBANDS); predVq[ch] = new Int16Array(SUBBANDS); bitAlloc[ch] = new Int8Array(SUBBANDS);
    scales[ch] = []; for (let b = 0; b < SUBBANDS; b++) scales[ch].push([0, 0]);
    jointScales[ch] = new Int32Array(SUBBANDS);
  }
  const audio = new Int32Array(16);
  let subPos = 0, lfePos = LFE_HISTORY;

  for (let sf = 0; sf < nsubframes; sf++) {
    // 5.4.1 subframe side information
    const nssf = g.get(2) + 1;
    g.skip(3);
    const tmode = [];
    for (let ch = 0; ch < nch; ch++) for (let b = 0; b < nsub[ch]; b++) predMode[ch][b] = g.get1();
    for (let ch = 0; ch < nch; ch++) for (let b = 0; b < nsub[ch]; b++) if (predMode[ch][b]) predVq[ch][b] = g.get(12);
    for (let ch = 0; ch < nch; ch++) {
      const sel = baSel[ch];
      for (let b = 0; b < vqStart[ch]; b++) {
        const ab = sel < 5 ? V.bitAlloc[sel].read(g) : g.get(sel - 1);
        if (ab > ABITS_MAX) throw new Error('bad bit allocation');
        bitAlloc[ch][b] = ab;
      }
    }
    for (let ch = 0; ch < nch; ch++) {
      tmode[ch] = new Int8Array(SUBBANDS);
      if (nssf > 1) for (let b = 0; b < vqStart[ch]; b++) if (bitAlloc[ch][b]) tmode[ch][b] = V.tmode[tmodeSel[ch]].read(g);
    }
    for (let ch = 0; ch < nch; ch++) {
      const sel = scaleSel[ch];
      const table = sel > 5 ? T.scaleQuant7 : T.scaleQuant6;
      let idx = 0;
      const next = () => {
        if (sel < 5) idx += V.scale[sel].read(g); else idx = g.get(sel + 1);
        if (idx < 0 || idx >= table.length) throw new Error('bad scale index');
        return table[idx];
      };
      for (let b = 0; b < vqStart[ch]; b++) {
        if (bitAlloc[ch][b]) {
          scales[ch][b][0] = next();
          if (tmode[ch][b]) scales[ch][b][1] = next();
        } else scales[ch][b][0] = 0;
      }
      for (let b = vqStart[ch]; b < nsub[ch]; b++) scales[ch][b][0] = next();
    }
    for (let ch = 0; ch < nch; ch++) if (joint[ch]) { jointSel[ch] = g.get(3); if (jointSel[ch] === 7) throw new Error('bad joint codebook'); }
    for (let ch = 0; ch < nch; ch++) {
      const src = joint[ch] - 1;
      if (src < 0) continue;
      const sel = jointSel[ch];
      for (let b = nsub[ch]; b < nsub[src]; b++) {
        let idx = sel < 5 ? V.scale[sel].read(g) : g.get(sel + 1);
        idx += 64;
        if (idx < 0 || idx >= T.jointScale.length) throw new Error('bad joint scale');
        jointScales[ch][b] = T.jointScale[idx];
      }
    }
    if (drc) g.skip(8);
    if (crc) g.skip(16);

    // 5.5 audio data
    const nsamples = nssf * 8;
    if (subPos + nsamples > npcmblocks) throw new Error('subband buffer overflow');
    for (let ch = 0; ch < nch; ch++) {
      if (vqStart[ch] >= nsub[ch]) continue;
      const vqi = [];
      for (let b = vqStart[ch]; b < nsub[ch]; b++) vqi[b] = g.get(10);
      for (let b = vqStart[ch]; b < nsub[ch]; b++) {
        const base = vqi[b] * 32, scale = scales[ch][b][0], dst = sub[ch][b];
        for (let j = 0; j < nsamples; j++) dst[ADPCM + subPos + j] = clip23((T.highFreqVq[base + j] * scale + 8) >> 4);
      }
    }
    if (lfePresent) {
      const nlfe = 2 * lfePresent * nssf;
      for (let n = 0; n < nlfe; n++) audio[n] = g.sget(8);
      const index = g.get(8);
      if (index >= 128) throw new Error('bad LFE scale');
      const scale = mul23(4697620, T.scaleQuant7[index]);
      for (let n = 0; n < nlfe; n++) lfeBuf[lfePos++] = clip23((audio[n] * scale) >> 4);
    }
    for (let ssf = 0, ofs = subPos; ssf < nssf; ssf++, ofs += 8) {
      for (let ch = 0; ch < nch; ch++) {
        for (let b = 0; b < vqStart[ch]; b++) {
          const ab = bitAlloc[ch][b];
          let huff = false;
          if (ab === 0) audio.fill(0, 0, 8);
          else {
            let done = false;
            if (ab <= CODE_BOOKS) {
              const sel = qSel[ch][ab - 1];
              if (sel < QUANT_GROUP[ab - 1]) {
                const v = V.quant[ab - 1][sel];
                for (let i = 0; i < 8; i++) audio[i] = v.read(g);
                huff = true; done = true;
              } else if (ab <= 7) {
                const nb = BLOCK_CODE_NBITS[ab - 1];
                let c1 = g.get(nb), c2 = g.get(nb);
                const levels = T.quantLevels[ab], off = (levels - 1) >> 1;
                for (let n = 0; n < 4; n++) { const d = Math.floor(c1 / levels); audio[n] = c1 - d * levels - off; c1 = d; }
                for (let n = 4; n < 8; n++) { const d = Math.floor(c2 / levels); audio[n] = c2 - d * levels - off; c2 = d; }
                if (c1 || c2) throw new Error('bad block code');
                done = true;
              }
            }
            if (!done) for (let i = 0; i < 8; i++) audio[i] = g.sget(ab - 3);
          }
          const step = bitRate === 3 ? T.losslessQuant[ab] : T.lossyQuant[ab];
          const ts = tmode[ch][b];
          let scale = ts === 0 || ssf < ts ? scales[ch][b][0] : scales[ch][b][1];
          if (huff) scale = clip23(Math.floor(sfAdj[ch][ab - 1] * scale / 4194304));
          // ff_dca_core_dequantize
          let stepScale = step * scale, shift = 0;
          if (stepScale > 8388608) {
            shift = Math.floor(Math.log2(Math.floor(stepScale / 8388608))) + 1;
            stepScale = Math.floor(stepScale / Math.pow(2, shift));
          }
          const dst = sub[ch][b];
          for (let n = 0; n < 8; n++) dst[ADPCM + ofs + n] = clip23(norm(audio[n] * stepScale, 22 - shift));
        }
      }
      if ((ssf === nssf - 1 || syncSsf) && g.get(16) !== 0xffff) throw new Error('DSYNC check failed');
    }
    // inverse ADPCM
    for (let ch = 0; ch < nch; ch++) {
      for (let b = 0; b < nsub[ch]; b++) {
        if (!predMode[ch][b]) continue;
        const cf = predVq[ch][b] * 4, d = sub[ch][b];
        const c0 = T.adpcmVb[cf], c1 = T.adpcmVb[cf + 1], c2 = T.adpcmVb[cf + 2], c3 = T.adpcmVb[cf + 3];
        for (let j = 0; j < nsamples; j++) {
          const p = ADPCM + subPos + j;
          const x = clip23(norm13(d[p - 1] * c0 + d[p - 2] * c1 + d[p - 3] * c2 + d[p - 4] * c3));
          d[p] = clip23(d[p] + x);
        }
      }
    }
    // joint subband coding
    for (let ch = 0; ch < nch; ch++) {
      const src = joint[ch] - 1;
      if (src < 0) continue;
      for (let b = nsub[ch]; b < nsub[src]; b++) {
        const s = sub[src][b], d = sub[ch][b], sc = jointScales[ch][b];
        for (let j = 0; j < nsamples; j++) d[ADPCM + subPos + j] = clip23(mul17(s[ADPCM + subPos + j], sc));
      }
    }
    subPos += nsamples;
  }

  // history for the next frame, clear inactive subbands
  for (let ch = 0; ch < nch; ch++) {
    let active = nsub[ch];
    if (joint[ch]) active = Math.max(active, nsub[joint[ch] - 1]);
    for (let b = 0; b < active; b++) { const d = sub[ch][b]; d.copyWithin(0, npcmblocks, npcmblocks + ADPCM); }
    for (let b = active; b < SUBBANDS; b++) sub[ch][b].fill(0);
  }

  // filter banks
  const nsamples = npcmblocks * 32;
  const win = filterPerfect ? T.firPerfect : T.firNonperfect;
  const pcm = {};
  const input = new Int32Array(32);
  for (let ch = 0; ch < nch; ch++) {
    const spk = PRM_TO_SPKR[amode][ch];
    const out = new Int32Array(nsamples);
    const bands = sub[ch], syn = this.synth[ch];
    for (let j = 0; j < npcmblocks; j++) {
      for (let i = 0; i < 32; i++) input[i] = bands[i][ADPCM + j];
      syn.run(win, out, j * 32, input);
    }
    pcm[spk] = out;
  }
  if (lfePresent) {
    const out = new Int32Array(nsamples);
    const nlfe = npcmblocks >> 1;
    if (lfePresent === 2) {
      const c = T.lfeFir64;
      for (let i = 0; i < nlfe; i++) {
        const base = LFE_HISTORY + i;
        for (let j = 0; j < 32; j++) {
          let a = 0, b = 0;
          for (let k = 0; k < 8; k++) {
            a += c[j * 8 + k] * lfeBuf[base - k];
            b += c[255 - j * 8 - k] * lfeBuf[base - k];
          }
          out[i * 64 + j] = clip23(norm23(a));
          out[i * 64 + 32 + j] = clip23(norm23(b));
        }
      }
    } else {
      // 128x interpolation (rare): linear between decimated samples
      const n128 = npcmblocks >> 2;
      for (let i = 0; i < n128; i++) {
        const a = lfeBuf[LFE_HISTORY + i - 1], b = lfeBuf[LFE_HISTORY + i];
        for (let j = 0; j < 128; j++) out[i * 128 + j] = a + ((b - a) * j >> 7);
      }
    }
    const used = lfePresent === 2 ? nlfe : npcmblocks >> 2;
    for (let n = LFE_HISTORY - 1; n >= 0; n--) lfeBuf[n] = lfeBuf[used + n];
    pcm[SPK.LFE] = out;
  }
  // sum/difference decoding
  const bf = (x, y) => { for (let i = 0; i < nsamples; i++) { const a = x[i], b = y[i]; x[i] = a + b; y[i] = a - b; } };
  if ((sumdiffFront && amode > 0) || amode === 3) bf(pcm[SPK.L], pcm[SPK.R]);
  if (sumdiffSurround && amode >= 8) bf(pcm[SPK.Ls], pcm[SPK.Rs]);
  return { sampleRate: rate, samples: nsamples, amode, frameSize, pcm };
};

module.exports = { DcaDecoder, SPK };
