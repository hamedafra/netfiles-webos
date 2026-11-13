'use strict';
// Minimal EBML (Matroska) helpers.

const ID = {
  EBML: 0x1a45dfa3, Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimestampScale: 0x2ad7b1, Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83,
  CodecID: 0x86, CodecPrivate: 0x63a2, Language: 0x22b59c, LanguageIETF: 0x22b59d, Name: 0x536e, FlagDefault: 0x88,
  FlagForced: 0x55aa, FlagLacing: 0x9c, ContentEncodings: 0x6d80, ContentEncoding: 0x6240, ContentCompression: 0x5034,
  ContentCompAlgo: 0x4254, ContentCompSettings: 0x4255, Audio: 0xe1, SamplingFrequency: 0xb5, Channels: 0x9f, BitDepth: 0x6264,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, CueClusterPosition: 0xf1,
  CueRelativePosition: 0xf0, CueDuration: 0xb2, Cluster: 0x1f43b675, Timestamp: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0,
  Block: 0xa1, BlockDuration: 0x9b, Void: 0xec, CRC32: 0xbf, Tags: 0x1254c367, Chapters: 0x1043a770, Attachments: 0x1941a469,
};

// Elements that sit directly in the Segment; seeing one ends an unknown-size Cluster.
const TOP_LEVEL = new Set([ID.SeekHead, ID.Info, ID.Tracks, ID.Cues, ID.Cluster, ID.Tags, ID.Chapters, ID.Attachments]);

// Element ID (marker bits kept). Returns null when the buffer is too short.
function readId(b, o) {
  if (o >= b.length) return null;
  const f = b[o];
  let len = 1;
  while (len <= 4 && !(f & (0x80 >> (len - 1)))) len++;
  if (len > 4 || o + len > b.length) return len > 4 ? { len: 1, val: -1 } : null;
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + b[o + i];
  return { len, val: v };
}

// Data size (marker bits removed). val = -1 means "unknown size".
function readSize(b, o) {
  if (o >= b.length) return null;
  const f = b[o];
  let len = 1;
  while (len <= 8 && !(f & (0x80 >> (len - 1)))) len++;
  if (len > 8) return { len: 1, val: -1, bad: true };
  if (o + len > b.length) return null;
  let v = f & (0xff >> len);
  let allOnes = v === (0xff >> len);
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[o + i];
    if (b[o + i] !== 0xff) allOnes = false;
  }
  return { len, val: allOnes ? -1 : v };
}

// Element header at o: { id, idLen, size, sizeLen, hdr, end } (end relative to the buffer).
function readHeader(b, o) {
  const id = readId(b, o);
  if (!id) return null;
  const s = readSize(b, o + id.len);
  if (!s) return null;
  const hdr = id.len + s.len;
  return { id: id.val, size: s.val, sizeLen: s.len, hdr, start: o, data: o + hdr, end: s.val < 0 ? -1 : o + hdr + s.val };
}

function uint(b, o, e) { let v = 0; for (let i = o; i < e; i++) v = v * 256 + b[i]; return v; }
function float(b, o, e) { return e - o === 4 ? b.readFloatBE(o) : e - o === 8 ? b.readDoubleBE(o) : 0; }
function str(b, o, e, enc) { return b.toString(enc || 'utf8', o, e).replace(/\0+$/, ''); }

// Calls cb(header) for each child element in [o, end).
function children(b, o, end, cb) {
  while (o < end) {
    const h = readHeader(b, o);
    if (!h || h.end < 0 || h.end > end) return;
    if (cb(h) === false) return;
    o = h.end;
  }
}

// Writes a size field of exactly `len` bytes.
function writeSize(b, o, len, val) {
  for (let i = len - 1; i >= 0; i--) { b[o + i] = val % 256; val = Math.floor(val / 256); }
  b[o] |= 0x80 >> (len - 1);
}

// Fills [o, o+total) with one Void element (total >= 2).
function writeVoid(b, o, total) {
  if (total < 2) throw new Error('void too small');
  b[o] = ID.Void;
  const sl = total - 1 > 127 ? Math.min(8, total - 1) : 1;
  writeSize(b, o + 1, sl, total - 1 - sl);
  b.fill(0, o + 1 + sl, o + total);
}

function sizeBytes(val) { let n = 1; while (val >= Math.pow(2, 7 * n) - 1) n++; return n; }

// Encodes a whole element (id + size + data).
function element(id, data) {
  const idb = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) idb.unshift(v % 256);
  const sl = sizeBytes(data.length);
  const out = Buffer.alloc(idb.length + sl + data.length);
  Buffer.from(idb).copy(out, 0);
  writeSize(out, idb.length, sl, data.length);
  data.copy(out, idb.length + sl);
  return out;
}

module.exports = { ID, TOP_LEVEL, readId, readSize, readHeader, uint, float, str, children, writeSize, writeVoid, sizeBytes, element };
