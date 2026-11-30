'use strict';
// Live DCA -> AC-3 audio conversion inside an MKV byte stream, for TVs whose
// player has no decoder for this surround format. The service decodes each DCA
// frame (dca.js), encodes the sound as AC-3 (ac3enc.js) and writes the AC-3
// frames into the space of the original blocks. Every element keeps its size
// and position, so the file size, the Cues index and every Range request stay
// valid: the TV sees an MKV with an AC-3 track. Video and all other tracks are
// passed through untouched.
const { ID, readHeader, uint, writeSize, writeVoid } = require('./ebml');
const { DcaDecoder, SPK } = require('./dca');
const { Ac3Encoder } = require('./ac3enc');

// Matroska codec ID of DCA (Coherent Acoustics) audio tracks.
const MKV_DCA = 'A_DTS';
const { readCues } = require('./mkv');

const NAME = { 0: 'C', 1: 'L', 2: 'R', 3: 'Ls', 4: 'Rs', 6: 'S' };
const AC3_RATES = [640, 576, 512, 448, 384, 320, 256, 224, 192, 160, 128, 96];
const SCAN_LIMIT = 32 * 1048576;

// DCA frames inside one block payload: [{ o, size }] (core + extension substream).
function framesIn(buf, start, end) {
  const out = [];
  let o = start;
  while (o + 16 <= end) {
    const h = DcaDecoder.parseHeader(buf, o);
    if (!h) break;
    let next = o + h.frameSize;
    // skip the extension substream (and anything else) up to the next core sync
    while (next + 4 <= end && buf.readUInt32BE(next) !== 0x7ffe8001) next++;
    out.push({ o, size: Math.min(next, end) - o, header: h });
    o = next;
  }
  return out;
}

// Block payload (after track/timestamp/flags), handling lacing by ignoring lace headers.
function blockParts(b, h) {
  let s = h.data, e = h.end;
  if (h.id === ID.BlockGroup) {
    let blk = null;
    for (let o = h.data; o < h.end;) {
      const c = readHeader(b, o);
      if (!c || c.end < 0 || c.end > h.end) break;
      if (c.id === ID.Block) blk = c;
      o = c.end;
    }
    if (!blk) return null;
    s = blk.data; e = blk.end;
  }
  const tn = b[s];
  let tl = 1;
  while (tl <= 8 && !(tn & (0x80 >> (tl - 1)))) tl++;
  let track = tn & (0xff >> tl);
  for (let i = 1; i < tl; i++) track = track * 256 + b[s + i];
  const rel = b.readInt16BE(s + tl);
  const flags = b[s + tl + 2];
  let p = s + tl + 3;
  if (flags & 0x06) { // laced: skip the lace header, frames are self-delimiting
    const n = b[p++];
    if ((flags & 0x06) === 0x02) { for (let i = 0; i < n; i++) { while (b[p] === 255) p++; p++; } } // Xiph
    else if ((flags & 0x06) === 0x06) { // EBML lacing
      for (let i = 0; i < n; i++) { const f = b[p]; let l = 1; while (l <= 8 && !(f & (0x80 >> (l - 1)))) l++; p += l; }
    }
  }
  return { track, trackLen: tl, rel, flags, payload: p, end: e };
}

// Per-file facts, read once: the DCA track, first DCA timestamp, bitrate choice, cluster index.
async function prepare(reader, info) {
  const t = info.tracks.find((x) => x.type === 'audio' && x.codec === MKV_DCA);
  if (!t || t.compression) return null;
  if (t.rate && Math.round(t.rate) !== 48000) return null;
  const k = info.timescale; // ns per timestamp unit
  // first DCA block: scan the start of the clusters
  const scanEnd = Math.min(reader.size, info.firstCluster + SCAN_LIMIT);
  let pos = info.firstCluster, clusterTs = 0, first = null;
  let buf = await reader.read(pos, Math.min(4 * 1048576, scanEnd - pos)), bufPos = pos;
  const ensure = async (p, n) => {
    if (p >= bufPos && p + n <= bufPos + buf.length) return p - bufPos;
    buf = await reader.read(p, Math.max(n, 4 * 1048576)); bufPos = p;
    return 0;
  };
  while (pos < scanEnd && !first) {
    let o = await ensure(pos, 16);
    const h = readHeader(buf, o);
    if (!h) break;
    if (h.id === ID.Cluster) { pos += h.hdr; continue; }
    if (h.size < 0) break;
    const total = h.hdr + h.size;
    if (h.id === ID.Timestamp) { o = await ensure(pos, total); clusterTs = uint(buf, o + h.hdr, o + total); }
    else if (h.id === ID.SimpleBlock || h.id === ID.BlockGroup) {
      o = await ensure(pos, total);
      const hh = readHeader(buf, o);
      const bp = blockParts(buf, hh);
      if (bp && bp.track === t.num) {
        const frames = framesIn(buf, bp.payload, bp.end);
        if (frames.length) first = { ts: clusterTs + bp.rel, frames, payload: bp.end - bp.payload };
      }
    }
    pos += total;
  }
  if (!first) return null;
  const h = first.frames[0].header;
  if (h.sampleRate !== 48000 || h.samples !== 512) return null;
  const frameDur = (512 / 48000) * 1e9 / k; // in timestamp units
  // bitrate: what fits in the space of the DCA frames (overflow moves to the next block)
  const perFrame = first.frames.length === 1 ? first.payload : h.frameSize * 2;
  let bitrate = 96;
  for (const r of AC3_RATES) if (r * 4 + 16 <= perFrame) { bitrate = r; break; }
  bitrate = Math.min(bitrate, first.frames.length === 1 && h.frameSize < 2500 ? 448 : 640);
  const speakers = h.speakers.filter((s) => s !== SPK.LFE).map((s) => NAME[s]);
  // cluster positions from the Cues (any track)
  const cues = await readCues(reader, info).catch(() => ({}));
  const clusters = new Set();
  Object.keys(cues).forEach((tn) => cues[tn].forEach((c) => clusters.add(c.cluster)));
  return {
    track: t.num, t0: first.ts, frameDur, bitrate, speakers, lfe: h.lfe,
    clusters: Array.from(clusters).sort((a, b) => a - b),
    tracksPos: info.tracksPos, tracksEnd: info.tracksEnd,
  };
}

// Header patch: the DCA TrackEntry becomes AC-3 (same sizes).
function patchTracks(buf, base, prep) {
  const tr = readHeader(buf, prep.tracksPos - base);
  if (!tr || tr.id !== ID.Tracks) return;
  for (let o = tr.data; o < tr.end;) {
    const te = readHeader(buf, o);
    if (!te || te.end < 0) break;
    if (te.id === ID.TrackEntry) {
      let num = 0;
      for (let c = te.data; c < te.end;) { const x = readHeader(buf, c); if (!x || x.end < 0) break; if (x.id === ID.TrackNumber) num = uint(buf, x.data, x.end); c = x.end; }
      if (num === prep.track) {
        for (let c = te.data; c < te.end;) {
          const x = readHeader(buf, c);
          if (!x || x.end < 0) break;
          if (x.id === ID.CodecID && x.size === 5) buf.write('A_AC3', x.data, 'latin1');
          else if (x.id === ID.CodecPrivate || x.id === ID.ContentEncodings) writeVoid(buf, x.start, x.end - x.start);
          else if (x.id === ID.Audio) {
            for (let a = x.data; a < x.end;) {
              const y = readHeader(buf, a);
              if (!y || y.end < 0) break;
              if (y.id === ID.Channels) { const n = prep.speakers.length + (prep.lfe ? 1 : 0); buf.fill(0, y.data, y.end); buf[y.end - 1] = n; }
              else if (y.id === ID.BitDepth) writeVoid(buf, y.start, y.end - y.start);
              a = y.end;
            }
          }
          c = x.end;
        }
      }
    }
    o = te.end;
  }
}

// Streaming transformer. Feed bytes from `start` (0 or a cluster start) in order;
// emit(buf) receives the transformed bytes in the same order and length.
function Transformer(prep, start, emit) {
  this.prep = prep;
  this.pos = start; // absolute position of the next unconsumed input byte
  this.in = Buffer.alloc(0);
  this.emitOut = emit;
  this.held = []; // chunks waiting for AC-3 frames: { buf }
  this.slots = []; // audio blocks inside held: { chunk, n0, k, clusterTs, trackLen, flags, frames: [] , cap }
  this.clusterTs = 0;
  this.pass = 0; // bytes to pass through unchanged
  this.dec = new DcaDecoder();
  this.enc = new Ac3Encoder({ speakers: prep.speakers, lfe: prep.lfe, bitrate: prep.bitrate });
  this.order = this.enc.order.map((n) => +Object.keys(NAME).find((x) => NAME[x] === n)).concat(prep.lfe ? [SPK.LFE] : []);
  this.pcm = this.order.map(() => new Float32Array(1536));
  this.fill = 0; // samples in pcm
  this.nextFrame = -1; // DCA frame index expected next (for gaps)
  this.failed = false;
}

Transformer.prototype._out = function (buf) {
  if (!this.held.length) { this.emitOut(buf); return; }
  this.held.push({ buf });
  this.heldBytes = (this.heldBytes || 0) + buf.length;
  // never hold the rest of the file hostage: if audio stops coming, finish the
  // waiting blocks with what they have (normally they wait for ~20 ms of stream)
  if (this.heldBytes > 16 * 1048576) {
    for (const s of this.slots) if (!s.done) { this._write(s); s.done = true; }
    this.pending = [];
    this._release(false);
  }
};

Transformer.prototype.push = function (chunk) {
  if (this.failed) { this._out(chunk); return; }
  this.in = this.in.length ? Buffer.concat([this.in, chunk]) : chunk;
  try { this._run(false); } catch (e) { this._fail(e); }
};

Transformer.prototype.end = function () {
  if (!this.failed) { try { this._run(true); } catch (e) { this._fail(e); } }
  this._flushSlots(true);
  if (this.in.length) { this._out(this.in); this.in = Buffer.alloc(0); }
  this._release(true);
};

// On any parse problem: stop converting, pass the rest through as it is.
Transformer.prototype._fail = function (e) {
  this.failed = true;
  this.error = e;
  this._flushSlots(true);
  if (this.in.length) { this._out(this.in); this.in = Buffer.alloc(0); }
  this._release(true);
};

Transformer.prototype._take = function (n) {
  const b = this.in.subarray(0, n);
  this.in = this.in.subarray(n);
  this.pos += n;
  return b;
};

// Parses elements; passes everything through except Tracks (patched) and DCA blocks.
Transformer.prototype._run = function (final) {
    for (;;) {
      if (this.pass > 0) {
        if (!this.in.length) return;
        const n = Math.min(this.pass, this.in.length);
        this._out(Buffer.from(this._take(n)));
        this.pass -= n;
        continue;
      }
      if (!this.in.length) return;
      if (this.in.length < 12 && !final) return;
      const h = readHeader(this.in, 0);
      if (!h) { if (final) this._out(Buffer.from(this._take(this.in.length))); return; }
      if (h.id === ID.EBML) { if (h.size < 0) throw new Error('bad EBML header'); this._out(Buffer.from(this._take(h.hdr))); this.pass = h.size; continue; }
      if (h.id === ID.Segment || h.id === ID.Cluster) { this._out(Buffer.from(this._take(h.hdr))); continue; }
      if (h.size < 0) throw new Error('unknown-size element');
      const total = h.hdr + h.size;
      if (h.id === ID.Tracks && this.pos === this.prep.tracksPos) {
        if (this.in.length < total) { if (final) throw new Error('truncated Tracks'); return; }
        const at = this.pos;
        const b = Buffer.from(this._take(total));
        patchTracks(b, at, this.prep);
        this._out(b);
        continue;
      }
      if (h.id === ID.Timestamp) {
        if (this.in.length < total) { if (final) throw new Error('truncated'); return; }
        const b = Buffer.from(this._take(total));
        this.clusterTs = uint(b, h.hdr, total);
        this._out(b);
        continue;
      }
      if (h.id === ID.SimpleBlock || h.id === ID.BlockGroup) {
        let tp = h.hdr;
        if (h.id === ID.BlockGroup) {
          if (this.in.length < h.hdr + 12 && !final) return;
          const inner = readHeader(this.in, h.hdr);
          tp = inner && inner.id === ID.Block ? inner.data : -1;
        }
        if (tp >= 0 && tp >= this.in.length && !final) return;
        const isDca = tp >= 0 && tp < this.in.length && (this.in[tp] & 0x80) && (this.in[tp] & 0x7f) === this.prep.track;
        if (isDca && total < 4 * 1048576) {
          if (this.in.length < total) { if (final) throw new Error('truncated block'); return; }
          this._audioBlock(Buffer.from(this._take(total)));
          continue;
        }
      }
      const n = Math.min(total, this.in.length);
      this._out(Buffer.from(this._take(n)));
      this.pass = total - n;
    }
};

// A DCA block: decode its frames now, place AC-3 frames later.
Transformer.prototype._audioBlock = function (b) {
  const h = readHeader(b, 0);
  const bp = blockParts(b, h);
  const frames = bp ? framesIn(b, bp.payload, bp.end) : [];
  const ts = this.clusterTs + (bp ? bp.rel : 0);
  const n0 = Math.round((ts - this.prep.t0) / this.prep.frameDur);
  const slot = { chunk: { buf: b }, n0, k: frames.length, clusterTs: this.clusterTs, trackLen: bp ? bp.trackLen : 1, flags: bp ? bp.flags & 0xf9 : 0x80, placed: [], done: false };
  this.held.push(slot.chunk);
  this.slots.push(slot);
  for (let i = 0; i < frames.length; i++) this._frame(b, frames[i], n0 + i);
  this._flushSlots(false);
  this._release(false);
};

Transformer.prototype._frame = function (b, f, n) {
  let r;
  try { r = this.dec.decode(b, f.o); } catch (e) { r = null; }
  if (this.nextFrame < 0) {
    // start at an AC-3 frame boundary (every 3 DCA frames)
    if (n % 3 !== 0) return;
    this.nextFrame = n;
    this.fill = 0;
  }
  // a jump in the timeline (> 3 s either way): start again at the next AC-3 boundary
  if (n > this.nextFrame + 300 || n < this.nextFrame - 300) {
    this.nextFrame = -1;
    this.fill = 0;
    if (n % 3 !== 0) return;
    this.nextFrame = n;
  }
  // small gaps: fill with silence so frame indexes and samples stay aligned
  while (this.nextFrame < n) { this._append(null); }
  if (n < this.nextFrame) return; // duplicate/overlap
  this._append(r);
};

Transformer.prototype._append = function (r) {
  for (let c = 0; c < this.order.length; c++) {
    const dst = this.pcm[c], src = r && r.pcm[this.order[c]];
    if (src) for (let i = 0; i < 512; i++) dst[this.fill + i] = src[i] / 8388608;
    else dst.fill(0, this.fill, this.fill + 512);
  }
  this.fill += 512;
  this.nextFrame++;
  if (this.fill === 1536) {
    const j = (this.nextFrame - 3) / 3;
    const frame = Buffer.from(this.enc.encode(this.pcm));
    this.fill = 0;
    this._place({ j, n: this.nextFrame - 3, bytes: frame });
  }
};

// Puts an AC-3 frame into its home block (the one holding DCA frame n), or a later one with room.
Transformer.prototype._place = function (f) {
  let i = this.slots.findIndex((s) => !s.done && f.n >= s.n0 && f.n < s.n0 + Math.max(1, s.k));
  if (i < 0) i = this.slots.findIndex((s) => !s.done && s.n0 > f.n);
  if (i < 0) return; // home block already gone (start of stream)
  for (; i < this.slots.length; i++) {
    const s = this.slots[i];
    if (s.done) continue;
    const used = s.placed.reduce((a, x) => a + x.bytes.length, 0);
    const need = 1 + 8 + s.trackLen + 3 + used + f.bytes.length;
    if (need <= s.chunk.buf.length) { s.placed.push(f); return; }
  }
  this.pending = this.pending || [];
  this.pending.push(f); // no room yet: next blocks
};

// A block is finished once the AC-3 frame covering its last DCA frame exists
// (then every frame that belongs in it, or overflows into it, has been placed).
Transformer.prototype._flushSlots = function (final) {
  for (const s of this.slots) {
    if (s.done) continue;
    const last = s.n0 + Math.max(1, s.k) - 1;
    if (!final && (this.nextFrame < 0 || this.nextFrame < Math.floor(last / 3) * 3 + 3)) break;
    while (this.pending && this.pending.length) {
      const f = this.pending[0];
      const used = s.placed.reduce((a, x) => a + x.bytes.length, 0);
      if (1 + 8 + s.trackLen + 3 + used + f.bytes.length > s.chunk.buf.length) break;
      s.placed.push(this.pending.shift());
    }
    this._write(s);
    s.done = true;
  }
};

Transformer.prototype._write = function (s) {
  const b = s.chunk.buf;
  if (!s.placed.length) { writeVoid(b, 0, b.length); return; }
  s.placed.sort((x, y) => x.j - y.j);
  const data = Buffer.concat(s.placed.map((x) => x.bytes));
  // the AC-3 encoder outputs each frame 256 samples late: start its block that much earlier
  const ts = Math.max(0, this.prep.t0 + s.placed[0].n * this.prep.frameDur - this.prep.frameDur / 2);
  let rel = Math.round(ts - s.clusterTs);
  if (rel > 32767) rel = 32767; else if (rel < -32768) rel = -32768;
  const content = s.trackLen + 3 + data.length;
  let sl = 1;
  while (sl < 8 && content >= Math.pow(2, 7 * sl) - 1) sl++;
  let total = 1 + sl + content;
  let left = b.length - total;
  if (left === 1) { sl++; total++; left = 0; }
  if (left < 0) { writeVoid(b, 0, b.length); return; }
  const out = Buffer.alloc(b.length);
  out[0] = ID.SimpleBlock;
  writeSize(out, 1, sl, content);
  let p = 1 + sl;
  // track number as a VINT of trackLen bytes
  writeSize(out, p, s.trackLen, this.prep.track);
  p += s.trackLen;
  out.writeInt16BE(rel, p); p += 2;
  out[p++] = 0x80; // keyframe, no lacing
  data.copy(out, p);
  if (left) writeVoid(out, total, left);
  out.copy(b, 0);
};

// Emits held chunks that no longer wait for anything.
Transformer.prototype._release = function (final) {
  while (this.held.length) {
    const c = this.held[0];
    if (this.slots.length && this.slots[0].chunk === c) {
      if (!this.slots[0].done && !final) break;
      this.slots.shift();
    }
    this.held.shift();
    if (!this.slots.length || this.slots[0].chunk !== c) this.heldBytes = Math.max(0, (this.heldBytes || 0) - c.buf.length);
    this.emitOut(c.buf);
  }
};

// Where to start reading for a request at `a`: a cluster at least one cluster before.
function startFor(prep, a, firstCluster) {
  if (a < firstCluster || !prep.clusters.length) return 0;
  const cl = prep.clusters;
  let lo = 0, hi = cl.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (cl[m] <= a) { r = m; lo = m + 1; } else hi = m - 1; }
  if (r < 0) return firstCluster;
  return cl[Math.max(0, r - 1)];
}

module.exports = { prepare, Transformer, startFor, framesIn, MKV_DCA };
