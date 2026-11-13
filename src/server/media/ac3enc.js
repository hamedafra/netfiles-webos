'use strict';
// AC-3 (Dolby Digital) encoder in plain JavaScript. A port of the parts of
// FFmpeg's libavcodec/ac3enc*.c, ac3.c, ac3tab.c and kbdwin.c that a plain
// CBR encoder needs (LGPL-2.1-or-later, see LICENSE.LGPL): long blocks only,
// no coupling, no rematrixing, constant bit allocation parameters.

const BLOCK = 256, BLOCKS = 6, FRAME_SAMPLES = 1536;
const EXP_REUSE = 0, EXP_D15 = 1, EXP_D25 = 2, EXP_D45 = 3;
const BITRATES = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
const BAND_START = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 31,
  34, 37, 40, 43, 46, 49, 55, 61, 67, 73, 79, 85, 97, 109, 121, 133, 157, 181, 205, 229, 253];
const BIN_TO_BAND = new Uint8Array(253);
for (let b = 0; b < 50; b++) for (let i = BAND_START[b]; i < BAND_START[b + 1]; i++) BIN_TO_BAND[i] = b;
const LOG_ADD = [0x40, 0x3f, 0x3e, 0x3d, 0x3c, 0x3b, 0x3a, 0x39, 0x38, 0x37, 0x36, 0x35, 0x34, 0x34, 0x33, 0x32, 0x31, 0x30, 0x2f, 0x2f,
  0x2e, 0x2d, 0x2c, 0x2c, 0x2b, 0x2a, 0x29, 0x29, 0x28, 0x27, 0x26, 0x26, 0x25, 0x24, 0x24, 0x23, 0x23, 0x22, 0x21, 0x21,
  0x20, 0x20, 0x1f, 0x1e, 0x1e, 0x1d, 0x1d, 0x1c, 0x1c, 0x1b, 0x1b, 0x1a, 0x1a, 0x19, 0x19, 0x18, 0x18, 0x17, 0x17, 0x16,
  0x16, 0x15, 0x15, 0x15, 0x14, 0x14, 0x13, 0x13, 0x13, 0x12, 0x12, 0x12, 0x11, 0x11, 0x11, 0x10, 0x10, 0x10, 0x0f, 0x0f,
  0x0f, 0x0e, 0x0e, 0x0e, 0x0d, 0x0d, 0x0d, 0x0d, 0x0c, 0x0c, 0x0c, 0x0c, 0x0b, 0x0b, 0x0b, 0x0b, 0x0a, 0x0a, 0x0a, 0x0a,
  0x0a, 0x09, 0x09, 0x09, 0x09, 0x09, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08, 0x07, 0x07, 0x07, 0x07, 0x07, 0x07, 0x06, 0x06,
  0x06, 0x06, 0x06, 0x06, 0x06, 0x06, 0x05, 0x05, 0x05, 0x05, 0x05, 0x05, 0x05, 0x05, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04,
  0x04, 0x04, 0x04, 0x04, 0x04, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x03, 0x02,
  0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x02, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01];
while (LOG_ADD.length < 260) LOG_ADD.push(0);
// hearing threshold for 48 kHz (first column of ac3_hearing_threshold_tab)
const HTH = [0x04d0, 0x04d0, 0x0440, 0x0400, 0x03e0, 0x03c0, 0x03b0, 0x03b0, 0x03a0, 0x03a0, 0x03a0, 0x03a0, 0x03a0, 0x0390, 0x0390, 0x0390,
  0x0380, 0x0380, 0x0370, 0x0370, 0x0360, 0x0360, 0x0350, 0x0350, 0x0340, 0x0340, 0x0330, 0x0320, 0x0310, 0x0300, 0x02f0, 0x02f0,
  0x02f0, 0x02f0, 0x0300, 0x0310, 0x0340, 0x0390, 0x03e0, 0x0420, 0x0460, 0x0490, 0x04a0, 0x0460, 0x0440, 0x0440, 0x0520, 0x0800,
  0x0840, 0x0840];
const BAP_TAB = [0, 1, 1, 1, 1, 1, 2, 2, 3, 3, 3, 4, 4, 5, 5, 6, 6, 6, 6, 7, 7, 7, 7, 8, 8, 8, 8, 9, 9, 9, 9, 10, 10, 10, 10, 11, 11, 11, 11, 12,
  12, 12, 12, 13, 13, 13, 13, 14, 14, 14, 14, 14, 14, 14, 14, 15, 15, 15, 15, 15, 15, 15, 15, 15];
const BAP_BITS = [0, 0, 0, 3, 0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16];
const REUSE_TAB = [EXP_D15, EXP_D15, EXP_D15, EXP_D15, EXP_D15, EXP_D15]; // 6 blocks: ffmpeg's row for num_blks_code 3
REUSE_TAB.splice(0, 6, EXP_D45, EXP_D25, EXP_D25, EXP_D15, EXP_D15, EXP_D15);
// bit allocation parameters (ffmpeg defaults): sdcycod 2, fdcycod 1, sgaincod 1, dbpbcod 3, floorcod 7, fgaincod 4
const SLOW_DECAY = 0x13, FAST_DECAY = 0x53, SLOW_GAIN = 0x4d8, DB_PER_BIT = 0xb00, FLOOR = -2048, FAST_GAIN = 0x280;
const CODES = { sdcy: 2, fdcy: 1, sgain: 1, dbpb: 3, floor: 7, fgain: 4 };
// acmod by DTS-style speaker set; order inside the AC-3 frame
const LAYOUTS = {
  1: { acmod: 1, order: ['C'] },
  2: { acmod: 2, order: ['L', 'R'] },
  3: { acmod: 3, order: ['L', 'C', 'R'] },
  4: { acmod: 4, order: ['L', 'R', 'S'] },
  5: { acmod: 5, order: ['L', 'C', 'R', 'S'] },
  6: { acmod: 6, order: ['L', 'R', 'Ls', 'Rs'] },
  7: { acmod: 7, order: ['L', 'C', 'R', 'Ls', 'Rs'] },
};

function groupCount(nb, strategy, lfe) {
  if (lfe) return 2;
  const g = 3 << (strategy - 1);
  return Math.floor((nb + g - 4) / g);
}

// ---------- KBD window (alpha 5, 256) ----------
function besselI0(x) {
  let v = 1, t = 1;
  for (let k = 1; k < 50; k++) { t *= (x / (2 * k)) * (x / (2 * k)); v += t; if (t < v * 1e-17) break; }
  return v;
}
function kbdWindow(alpha, n) {
  const a2 = 4 * (alpha * Math.PI / n) * (alpha * Math.PI / n);
  const temp = [];
  let scale = 0;
  for (let i = 0; i <= n / 2; i++) { temp[i] = besselI0(Math.sqrt(i * (n - i) * a2)); scale += temp[i] * (1 + (i && i < n / 2 ? 1 : 0)); }
  scale = 1 / (scale + 1);
  const w = new Float64Array(n);
  let sum = 0, i = 0;
  for (; i <= n / 2; i++) { sum += temp[i]; w[i] = Math.sqrt(sum * scale); }
  for (; i < n; i++) { sum += temp[n - i]; w[i] = Math.sqrt(sum * scale); }
  return w;
}
const WINDOW = kbdWindow(5, BLOCK);

// ---------- MDCT 512 -> 256 via a 128-point complex FFT ----------
const M = 256, H = 128;
const PRE_C = new Float64Array(H), PRE_S = new Float64Array(H), POST_C = new Float64Array(H), POST_S = new Float64Array(H);
for (let n = 0; n < H; n++) {
  const a = -Math.PI * (n + 0.25) / M;
  PRE_C[n] = Math.cos(a); PRE_S[n] = Math.sin(a);
  const b = -Math.PI * n / M;
  POST_C[n] = Math.cos(b); POST_S[n] = Math.sin(b);
}
const REV = new Uint8Array(H);
for (let i = 0; i < H; i++) { let r = 0; for (let b = 0; b < 7; b++) if (i & (1 << b)) r |= 1 << (6 - b); REV[i] = r; }
const TW_C = new Float64Array(H / 2), TW_S = new Float64Array(H / 2);
for (let i = 0; i < H / 2; i++) { TW_C[i] = Math.cos(-2 * Math.PI * i / H); TW_S[i] = Math.sin(-2 * Math.PI * i / H); }
function fft(re, im) {
  for (let i = 0; i < H; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= H; size <<= 1) {
    const half = size >> 1, step = H / size;
    for (let s = 0; s < H; s += size) {
      for (let k = 0; k < half; k++) {
        const wc = TW_C[k * step], ws = TW_S[k * step];
        const a = s + k, b = a + half;
        const tr = re[b] * wc - im[b] * ws, ti = re[b] * ws + im[b] * wc;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
}
const V = new Float64Array(M), FR = new Float64Array(H), FI = new Float64Array(H);
// out[k] = scale * sum_{n<512} x[n] cos(pi/256 (n + 0.5 + 128)(k + 0.5)), scale = -2/512
function mdct(x, out) {
  const N = 512, Q = N / 4;
  for (let n = 0; n < Q; n++) {
    V[n] = -x[3 * Q + n] - x[3 * Q - 1 - n];
    V[Q + n] = x[n] - x[2 * Q - 1 - n];
  }
  // DCT-IV of V (size 256)
  for (let n = 0; n < H; n++) {
    const re = V[2 * n], im = V[M - 1 - 2 * n];
    FR[n] = re * PRE_C[n] - im * PRE_S[n];
    FI[n] = re * PRE_S[n] + im * PRE_C[n];
  }
  fft(FR, FI);
  const sc = -2 / 512;
  for (let k = 0; k < H; k++) {
    const re = FR[k] * POST_C[k] - FI[k] * POST_S[k];
    const im = FR[k] * POST_S[k] + FI[k] * POST_C[k];
    out[2 * k] = re * sc;
    out[M - 1 - 2 * k] = -im * sc;
  }
}

// ---------- bit allocation (ac3.c) ----------
function calcPsd(exp, end, psd, bandPsd) {
  for (let bin = 0; bin < end; bin++) psd[bin] = 3072 - (exp[bin] << 7);
  let bin = 0;
  for (; bin < Math.min(end, 28); bin++) bandPsd[bin] = psd[bin];
  if (bin >= end) return;
  let band = BIN_TO_BAND[bin];
  do {
    let v = psd[bin++];
    const bandEnd = Math.min(BAND_START[band + 1], end);
    for (; bin < bandEnd; bin++) {
      const max = Math.max(v, psd[bin]);
      const adr = Math.min(max - ((v + psd[bin] + 1) >> 1), 255);
      v = max + LOG_ADD[adr];
    }
    bandPsd[band++] = v;
  } while (end > BAND_START[band]);
}
function lowcomp1(a, b0, b1, c) { if (b0 + 256 === b1) return c; if (b0 > b1) return Math.max(a - 64, 0); return a; }
function lowcomp(a, b0, b1, bin) { if (bin < 7) return lowcomp1(a, b0, b1, 384); if (bin < 20) return lowcomp1(a, b0, b1, 320); return Math.max(a - 128, 0); }
const EXCITE = new Int32Array(50);
function calcMask(bandPsd, end, isLfe, mask) {
  const bandEnd = BIN_TO_BAND[end - 1] + 1;
  const e = EXCITE;
  let lc = 0, fastleak = 0, slowleak = 0, begin = 7;
  lc = lowcomp1(lc, bandPsd[0], bandPsd[1], 384);
  e[0] = bandPsd[0] - FAST_GAIN - lc;
  lc = lowcomp1(lc, bandPsd[1], bandPsd[2], 384);
  e[1] = bandPsd[1] - FAST_GAIN - lc;
  for (let band = 2; band < 7; band++) {
    if (!(isLfe && band === 6)) lc = lowcomp1(lc, bandPsd[band], bandPsd[band + 1], 384);
    fastleak = bandPsd[band] - FAST_GAIN;
    slowleak = bandPsd[band] - SLOW_GAIN;
    e[band] = fastleak - lc;
    if (!(isLfe && band === 6) && bandPsd[band] <= bandPsd[band + 1]) { begin = band + 1; break; }
  }
  const end1 = Math.min(bandEnd, 22);
  for (let band = begin; band < end1; band++) {
    if (!(isLfe && band === 6)) lc = lowcomp(lc, bandPsd[band], bandPsd[band + 1], band);
    fastleak = Math.max(fastleak - FAST_DECAY, bandPsd[band] - FAST_GAIN);
    slowleak = Math.max(slowleak - SLOW_DECAY, bandPsd[band] - SLOW_GAIN);
    e[band] = Math.max(fastleak - lc, slowleak);
  }
  for (let band = 22; band < bandEnd; band++) {
    fastleak = Math.max(fastleak - FAST_DECAY, bandPsd[band] - FAST_GAIN);
    slowleak = Math.max(slowleak - SLOW_DECAY, bandPsd[band] - SLOW_GAIN);
    e[band] = Math.max(fastleak, slowleak);
  }
  for (let band = 0; band < bandEnd; band++) {
    const tmp = DB_PER_BIT - bandPsd[band];
    if (tmp > 0) e[band] += tmp >> 2;
    mask[band] = Math.max(HTH[band], e[band]);
  }
}
function calcBap(mask, psd, end, snr, bap) {
  if (snr === -960) { bap.fill(0); return; }
  let bin = 0;
  for (; bin < Math.min(end, 28); bin++) {
    const m = (Math.max(mask[bin] - snr - FLOOR, 0) & 0x1fe0) + FLOOR;
    const adr = (psd[bin] - m) >> 5;
    bap[bin] = BAP_TAB[adr < 0 ? 0 : adr > 63 ? 63 : adr];
  }
  if (bin >= end) return;
  let band = BIN_TO_BAND[bin], bandEnd;
  do {
    const m = (Math.max(mask[band] - snr - FLOOR, 0) & 0x1fe0) + FLOOR;
    bandEnd = Math.min(BAND_START[++band], end);
    for (; bin < bandEnd; bin++) {
      const adr = (psd[bin] - m) >> 5;
      bap[bin] = BAP_TAB[adr < 0 ? 0 : adr > 63 ? 63 : adr];
    }
  } while (end > bandEnd);
}

// ---------- bit writer and CRC ----------
function Writer(size) { this.b = Buffer.alloc(size); this.pos = 0; }
Writer.prototype.put = function (n, v) {
  while (n > 0) {
    const free = 8 - (this.pos & 7), take = free < n ? free : n;
    const bits = (v >>> (n - take)) & ((1 << take) - 1);
    this.b[this.pos >> 3] |= bits << (free - take);
    this.pos += take;
    n -= take;
  }
};
Writer.prototype.sput = function (n, v) { this.put(n, v & ((1 << n) - 1)); };

const CRC_TAB = new Uint16Array(256);
for (let i = 0; i < 256; i++) { let c = i << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff; CRC_TAB[i] = c; }
function crc16(b, s, e) { let c = 0; for (let i = s; i < e; i++) c = ((c << 8) & 0xffff) ^ CRC_TAB[(c >> 8) ^ b[i]]; return c; }
const POLY = 0x18005;
function mulPoly(a, b) { let c = 0; while (a) { if (a & 1) c ^= b; a >>>= 1; b <<= 1; if (b & 0x10000) b ^= POLY; } return c; }
function powPoly(a, n) { let r = 1; while (n) { if (n & 1) r = mulPoly(r, a); a = mulPoly(a, a); n >>>= 1; } return r; }

// ---------- encoder ----------
// opts: { speakers: ['L','C','R','Ls','Rs'], lfe: bool, bitrate: 448 (kbps), sampleRate: 48000 }
function Ac3Encoder(opts) {
  const fbw = opts.speakers.length;
  this.acmod = 0;
  for (const k of Object.keys(LAYOUTS)) {
    const l = LAYOUTS[k];
    if (l.order.length === fbw && l.order.every((s) => opts.speakers.indexOf(s) >= 0)) { this.acmod = l.acmod; this.order = l.order; }
  }
  if (!this.acmod) throw new Error('unsupported channel layout ' + opts.speakers.join(','));
  if ((opts.sampleRate || 48000) !== 48000) throw new Error('AC-3 encoder supports 48 kHz only');
  this.fbw = fbw;
  this.lfe = !!opts.lfe;
  this.channels = fbw + (this.lfe ? 1 : 0);
  const br = opts.bitrate || 448;
  this.brIndex = BITRATES.indexOf(br);
  if (this.brIndex < 0) throw new Error('bad AC-3 bitrate ' + br);
  this.frameSize = br * 4; // bytes at 48 kHz
  const perCh = br / fbw;
  this.bwCode = perCh >= 110 ? 60 : perCh >= 85 ? 48 : perCh >= 64 ? 40 : 28;
  this.endFreq = [];
  for (let ch = 0; ch < this.channels; ch++) this.endFreq[ch] = ch < fbw ? this.bwCode * 3 + 73 : 7;
  this.prev = []; // last 256 input samples per channel
  for (let ch = 0; ch < this.channels; ch++) this.prev.push(new Float64Array(BLOCK));
  this.coarse = 40;
  this.fine = 0;
  // fixed frame bits (count_frame_bits_fixed + count_frame_bits for our constant choices)
  const inc = [0, 0, 2, 2, 2, 4, 2, 4][this.acmod];
  let bits = 16 + 49 + inc;
  for (let blk = 0; blk < BLOCKS; blk++) {
    bits += fbw + fbw + 1 + 1 + 2 * fbw + (this.lfe ? 1 : 0) + 1 + (blk ? 0 : 11) + 1 + 1 + 1;
    if (blk === 0) bits += 1; // cplinu
    if (this.acmod === 2) bits += 1 + (blk === 0 ? 4 : 0); // rematstr (+ 4 flags in block 0)
  }
  bits += 1 + 1 + 16; // auxdatae, crcrsv, crc2
  bits += 6 + this.channels * 7; // snr offsets in block 0
  this.fixedBits = bits;
  const fs58 = ((this.frameSize >> 2) + (this.frameSize >> 4)) << 1;
  this.fs58 = fs58;
  this.crcInv = powPoly(POLY >> 1, 8 * fs58 - 16);
  // work buffers
  this.coef = []; this.fixed = []; this.exp = []; this.bap = []; this.psd = []; this.mask = []; this.bandPsd = []; this.qmant = [];
  for (let blk = 0; blk < BLOCKS; blk++) {
    this.coef.push([]); this.fixed.push([]); this.exp.push([]); this.bap.push([]); this.psd.push([]); this.mask.push([]); this.bandPsd.push([]); this.qmant.push([]);
    for (let ch = 0; ch < this.channels; ch++) {
      this.coef[blk].push(new Float64Array(BLOCK)); this.fixed[blk].push(new Int32Array(BLOCK)); this.exp[blk].push(new Uint8Array(BLOCK));
      this.bap[blk].push(new Uint8Array(BLOCK)); this.psd[blk].push(new Int32Array(BLOCK)); this.mask[blk].push(new Int32Array(50));
      this.bandPsd[blk].push(new Int32Array(50)); this.qmant[blk].push(new Int32Array(BLOCK));
    }
  }
  this.win = new Float64Array(512);
}

Ac3Encoder.prototype.reset = function () { for (const p of this.prev) p.fill(0); };

// input: array of Float32Array/Float64Array per channel in AC-3 order (fbw channels in
// this.order, then LFE), 1536 samples each, range [-1, 1). Returns a Buffer frame.
Ac3Encoder.prototype.encode = function (input) {
  const C = this.channels, fbw = this.fbw;
  // MDCT
  for (let ch = 0; ch < C; ch++) {
    const src = input[ch], prev = this.prev[ch], w = this.win;
    for (let blk = 0; blk < BLOCKS; blk++) {
      const off = blk * BLOCK;
      for (let i = 0; i < BLOCK; i++) {
        w[i] = (blk ? src[off - BLOCK + i] : prev[i]) * WINDOW[i];
        w[BLOCK + i] = src[off + i] * WINDOW[BLOCK - 1 - i];
      }
      mdct(w, this.coef[blk][ch]);
      const fx = this.fixed[blk][ch], cf = this.coef[blk][ch], ex = this.exp[blk][ch];
      for (let i = 0; i < BLOCK; i++) {
        let v = Math.round(cf[i] * 16777216);
        if (v > 16777215) v = 16777215; else if (v < -16777215) v = -16777215;
        fx[i] = v;
        const a = v < 0 ? -v : v;
        ex[i] = a ? 23 - Math.floor(Math.log2(a)) : 24;
      }
    }
    for (let i = 0; i < BLOCK; i++) prev[i] = src[5 * BLOCK + i];
  }
  // exponent strategies
  const strat = [], ref = [];
  for (let ch = 0; ch < C; ch++) {
    const s = new Uint8Array(BLOCKS);
    if (ch >= fbw) { s[0] = EXP_D15; }
    else {
      s[0] = 1;
      for (let blk = 1; blk < BLOCKS; blk++) {
        let sad = 0;
        const a = this.exp[blk][ch], b = this.exp[blk - 1][ch];
        for (let i = 0; i < BLOCK; i++) sad += Math.abs(a[i] - b[i]);
        s[blk] = sad > 500 ? 1 : EXP_REUSE;
      }
      let blk = 0;
      while (blk < BLOCKS) {
        let b1 = blk + 1;
        while (b1 < BLOCKS && s[b1] === EXP_REUSE) b1++;
        s[blk] = REUSE_TAB[b1 - blk - 1];
        blk = b1;
      }
    }
    strat.push(s);
    // encode exponents (min over reused blocks, group, limit deltas)
    const r = new Uint8Array(BLOCKS);
    let blk = 0;
    while (blk < BLOCKS) {
      let b1 = blk + 1;
      r[blk] = blk;
      while (b1 < BLOCKS && s[b1] === EXP_REUSE) { r[b1] = blk; b1++; }
      const e = this.exp[blk][ch];
      for (let k = blk + 1; k < b1; k++) { const o = this.exp[k][ch]; for (let i = 0; i < BLOCK; i++) if (o[i] < e[i]) e[i] = o[i]; }
      encodeExps(e, this.endFreq[ch], s[blk], ch >= fbw);
      blk = b1;
    }
    ref.push(r);
  }
  // exponent bits
  let expBits = 0;
  for (let ch = 0; ch < C; ch++) for (let blk = 0; blk < BLOCKS; blk++) {
    if (strat[ch][blk] === EXP_REUSE) continue;
    expBits += 4 + 7 * groupCount(this.endFreq[ch], strat[ch][blk], ch >= fbw);
    if (ch < fbw) expBits += 6 + 2; // bandwidth code + gain range
  }
  // masking
  for (let ch = 0; ch < C; ch++) for (let blk = 0; blk < BLOCKS; blk++) {
    if (strat[ch][blk] === EXP_REUSE) continue;
    calcPsd(this.exp[blk][ch], this.endFreq[ch], this.psd[blk][ch], this.bandPsd[blk][ch]);
    calcMask(this.bandPsd[blk][ch], this.endFreq[ch], ch >= fbw, this.mask[blk][ch]);
  }
  // CBR search for the SNR offset
  const bitsLeft = 8 * this.frameSize - (this.fixedBits + expBits);
  const alloc = (snr) => {
    const off = (snr - 240) * 4;
    for (let ch = 0; ch < C; ch++) for (let blk = 0; blk < BLOCKS; blk++) {
      if (strat[ch][blk] !== EXP_REUSE) calcBap(this.mask[blk][ch], this.psd[blk][ch], this.endFreq[ch], off, this.bap[blk][ch]);
    }
    let bits = 0;
    for (let blk = 0; blk < BLOCKS; blk++) {
      const cnt = new Int32Array(16);
      cnt[1] = cnt[2] = 2; cnt[4] = 1;
      for (let ch = 0; ch < C; ch++) {
        const b = this.bap[ref[ch][blk]][ch];
        for (let i = 0; i < this.endFreq[ch]; i++) cnt[b[i]]++;
      }
      bits += Math.floor(cnt[1] / 3) * 5 + (Math.floor(cnt[2] / 3) + (cnt[4] >> 1)) * 7 + cnt[3] * 3;
      for (let k = 5; k < 16; k++) bits += cnt[k] * BAP_BITS[k];
    }
    return bits;
  };
  let snr = this.coarse << 4;
  while (snr >= 0 && alloc(snr) > bitsLeft) snr -= 64;
  if (snr < 0) snr = 0;
  for (let incr = 64; incr > 0; incr >>= 2) {
    while (snr + incr <= 1023 && alloc(snr + incr) <= bitsLeft) snr += incr;
  }
  alloc(snr);
  this.coarse = snr >> 4;
  this.fine = snr & 15;

  // quantize mantissas (groups run across channels within a block)
  for (let blk = 0; blk < BLOCKS; blk++) {
    let m1 = 0, m2 = 0, m4 = 0, p1 = null, p2 = null, p4 = null;
    for (let ch = 0; ch < C; ch++) {
      const fx = this.fixed[blk][ch], e = this.exp[ref[ch][blk]][ch], b = this.bap[ref[ch][blk]][ch], q = this.qmant[blk][ch];
      for (let i = 0; i < this.endFreq[ch]; i++) {
        const c = fx[i], ex = e[i];
        let v = b[i];
        switch (v) {
          case 0: v = 0; break;
          case 1: v = symQ(c, ex, 3);
            if (m1 === 0) { p1 = [q, i]; v *= 9; m1 = 1; } else if (m1 === 1) { p1[0][p1[1]] += 3 * v; m1 = 2; v = 128; } else { p1[0][p1[1]] += v; m1 = 0; v = 128; }
            break;
          case 2: v = symQ(c, ex, 5);
            if (m2 === 0) { p2 = [q, i]; v *= 25; m2 = 1; } else if (m2 === 1) { p2[0][p2[1]] += 5 * v; m2 = 2; v = 128; } else { p2[0][p2[1]] += v; m2 = 0; v = 128; }
            break;
          case 3: v = symQ(c, ex, 7); break;
          case 4: v = symQ(c, ex, 11);
            if (m4 === 0) { p4 = [q, i]; v *= 11; m4 = 1; } else { p4[0][p4[1]] += v; m4 = 0; v = 128; }
            break;
          case 5: v = symQ(c, ex, 15); break;
          case 14: v = asymQ(c, ex, 14); break;
          case 15: v = asymQ(c, ex, 16); break;
          default: v = asymQ(c, ex, v - 1);
        }
        q[i] = v;
      }
    }
  }
  return this._output(strat, ref);
};

function symQ(c, e, levels) {
  const v = (Math.floor(levels * c / Math.pow(2, 24 - e)) + levels) >> 1;
  return v < 0 ? 0 : v >= levels ? levels - 1 : v;
}
function asymQ(c, e, qbits) {
  let v = (Math.floor(c * Math.pow(2, e) / Math.pow(2, 24 - qbits)) + 1) >> 1;
  const m = 1 << (qbits - 1);
  if (v >= m) v = m - 1;
  if (v < -m) v = -m;
  return v;
}

function encodeExps(exp, nb, strategy, lfe) {
  const groups = groupCount(nb, strategy, lfe) * 3;
  if (strategy === EXP_D25) {
    for (let i = 1, k = 1; i <= groups; i++, k += 2) exp[i] = Math.min(exp[k], exp[k + 1]);
  } else if (strategy === EXP_D45) {
    for (let i = 1, k = 1; i <= groups; i++, k += 4) exp[i] = Math.min(exp[k], exp[k + 1], exp[k + 2], exp[k + 3]);
  }
  if (exp[0] > 15) exp[0] = 15;
  let i = 1;
  for (; i <= groups; i++) exp[i] = Math.min(exp[i], exp[i - 1] + 2);
  i--;
  while (--i >= 0) exp[i] = Math.min(exp[i], exp[i + 1] + 2);
  if (strategy === EXP_D25) {
    for (let g = groups, k = groups * 2; g > 0; g--) { const v = exp[g]; exp[k--] = v; exp[k--] = v; }
  } else if (strategy === EXP_D45) {
    for (let g = groups, k = groups * 4; g > 0; g--, k -= 4) exp[k] = exp[k - 1] = exp[k - 2] = exp[k - 3] = exp[g];
  }
}

Ac3Encoder.prototype._output = function (strat, ref) {
  const C = this.channels, fbw = this.fbw;
  const w = new Writer(this.frameSize);
  // syncinfo + BSI
  w.put(16, 0x0b77); w.put(16, 0);
  w.put(2, 0); // 48 kHz
  w.put(6, this.brIndex * 2);
  w.put(5, 8); w.put(3, 0); w.put(3, this.acmod);
  if ((this.acmod & 1) && this.acmod !== 1) w.put(2, 0); // center mix -3 dB
  if (this.acmod & 4) w.put(2, 0); // surround mix -3 dB
  if (this.acmod === 2) w.put(2, 0); // dolby surround mode
  w.put(1, this.lfe ? 1 : 0);
  w.put(5, 31); // dialnorm -31 dB (no attenuation)
  w.put(1, 0); w.put(1, 0); w.put(1, 0); // compre, langcode, audprodie
  w.put(1, 0); w.put(1, 1); // copyright, original
  w.put(1, 0); w.put(1, 0); // timecodes
  w.put(1, 0); // addbsie
  for (let blk = 0; blk < BLOCKS; blk++) {
    for (let ch = 0; ch < fbw; ch++) w.put(1, 0); // blksw
    for (let ch = 0; ch < fbw; ch++) w.put(1, 1); // dithflag
    w.put(1, 0); // dynrnge
    w.put(1, blk === 0 ? 1 : 0); // cplstre
    if (blk === 0) w.put(1, 0); // cplinu
    if (this.acmod === 2) { w.put(1, blk === 0 ? 1 : 0); if (blk === 0) w.put(4, 0); }
    for (let ch = 0; ch < fbw; ch++) w.put(2, strat[ch][blk]);
    if (this.lfe) w.put(1, strat[fbw][blk] ? 1 : 0);
    for (let ch = 0; ch < fbw; ch++) if (strat[ch][blk] !== EXP_REUSE) w.put(6, this.bwCode);
    for (let ch = 0; ch < C; ch++) {
      const s = strat[ch][blk];
      if (s === EXP_REUSE) continue;
      const e = this.exp[blk][ch], lfe = ch >= fbw;
      const gs = s + (s === EXP_D45 ? 1 : 0);
      const n = groupCount(this.endFreq[ch], s, lfe);
      w.put(4, e[0]);
      let p = 1, e1 = e[0];
      for (let g = 0; g < n; g++) {
        const d = [];
        for (let k = 0; k < 3; k++) { const e0 = e1; e1 = e[p]; p += gs; d.push(e1 - e0 + 2); }
        w.put(7, (d[0] * 5 + d[1]) * 5 + d[2]);
      }
      if (!lfe) w.put(2, 0); // gainrng
    }
    w.put(1, blk === 0 ? 1 : 0); // baie
    if (blk === 0) { w.put(2, CODES.sdcy); w.put(2, CODES.fdcy); w.put(2, CODES.sgain); w.put(2, CODES.dbpb); w.put(3, CODES.floor); }
    w.put(1, blk === 0 ? 1 : 0); // snroffste
    if (blk === 0) { w.put(6, this.coarse); for (let ch = 0; ch < C; ch++) { w.put(4, this.fine); w.put(3, CODES.fgain); } }
    w.put(1, 0); w.put(1, 0); // deltbaie, skiple
    for (let ch = 0; ch < C; ch++) {
      const q = this.qmant[blk][ch], b = this.bap[ref[ch][blk]][ch];
      for (let i = 0; i < this.endFreq[ch]; i++) {
        const bb = b[i], v = q[i];
        if (bb === 0) continue;
        if (bb === 1) { if (v !== 128) w.put(5, v); } else if (bb === 2 || bb === 4) { if (v !== 128) w.put(7, v); } else w.sput(BAP_BITS[bb], v);
      }
    }
  }
  if (w.pos > this.frameSize * 8 - 18) throw new Error('AC-3 frame overflow');
  const f = w.b;
  // CRCs
  const c1 = crc16(f, 4, this.fs58);
  const crc1 = mulPoly(this.crcInv, c1);
  f.writeUInt16BE(crc1, 2);
  let crc2 = crc16(f, this.fs58, this.frameSize - 2);
  if (crc2 === 0x0b77) { f[this.frameSize - 3] ^= 1; crc2 ^= 0x8005; }
  f.writeUInt16BE(crc2, this.frameSize - 2);
  return f;
};

module.exports = { Ac3Encoder, FRAME_SAMPLES, _test: { mdct, WINDOW } };
