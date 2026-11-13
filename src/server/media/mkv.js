'use strict';
// Matroska reading over random-access readers: header, track list, the Cues
// index and single blocks, without reading the (often huge) rest of the file.
const zlib = require('zlib');
const { ID, readHeader, uint, float, str, children } = require('./ebml');

const TYPE = { 1: 'video', 2: 'audio', 0x11: 'sub' };
const HEAD_READ = 256 * 1024;

function parseTrack(b, h) {
  const t = { num: 0, type: 'other', codec: '', lang: 'eng', name: '', isDefault: true, defaultSet: false, forced: false };
  children(b, h.data, h.end, (c) => {
    switch (c.id) {
      case ID.TrackNumber: t.num = uint(b, c.data, c.end); break;
      case ID.TrackType: t.type = TYPE[uint(b, c.data, c.end)] || 'other'; break;
      case ID.CodecID: t.codec = str(b, c.data, c.end, 'latin1'); t.codecOff = c.data; break;
      case ID.CodecPrivate: t.priv = Buffer.from(b.subarray(c.data, c.end)); break;
      case ID.Language: t.lang = str(b, c.data, c.end, 'latin1'); break;
      case ID.LanguageIETF: t.ietf = str(b, c.data, c.end, 'latin1'); break;
      case ID.Name: t.name = str(b, c.data, c.end); break;
      case ID.FlagDefault: t.isDefault = !!uint(b, c.data, c.end); t.defaultSet = true; break;
      case ID.FlagForced: t.forced = !!uint(b, c.data, c.end); break;
      case ID.Audio:
        children(b, c.data, c.end, (a) => {
          if (a.id === ID.SamplingFrequency) t.rate = float(b, a.data, a.end);
          else if (a.id === ID.Channels) t.channels = uint(b, a.data, a.end);
        });
        break;
      case ID.ContentEncodings:
        children(b, c.data, c.end, (e) => {
          if (e.id !== ID.ContentEncoding) return;
          children(b, e.data, e.end, (x) => {
            if (x.id !== ID.ContentCompression) return;
            const comp = { algo: 0, settings: null };
            children(b, x.data, x.end, (y) => {
              if (y.id === ID.ContentCompAlgo) comp.algo = uint(b, y.data, y.end);
              else if (y.id === ID.ContentCompSettings) comp.settings = Buffer.from(b.subarray(y.data, y.end));
            });
            t.compression = comp;
          });
        });
        break;
      default:
    }
  });
  return t;
}

// Undoes the track's content compression (zlib or header stripping).
function unpack(track, data) {
  const c = track.compression;
  if (!c) return data;
  if (c.algo === 0) { try { return zlib.inflateSync(data); } catch (e) { return data; } }
  if (c.algo === 3 && c.settings) return Buffer.concat([c.settings, data]);
  return data;
}

async function readElementAt(reader, pos, guess) {
  let b = await reader.read(pos, guess || 4096);
  let h = readHeader(b, 0);
  if (!h) throw Object.assign(new Error('Bad Matroska element'), { code: 'EINVAL' });
  if (h.end > b.length) {
    b = Buffer.concat([b, await reader.read(pos + b.length, h.end - b.length)]);
  }
  return { b, h };
}

// Reads the header: tracks, timestamp scale, where the Cues and first Cluster are.
async function readInfo(reader) {
  const b = await reader.read(0, Math.min(HEAD_READ, reader.size));
  const ebml = readHeader(b, 0);
  if (!ebml || ebml.id !== ID.EBML) throw Object.assign(new Error('Not a Matroska file'), { code: 'EINVAL' });
  const seg = readHeader(b, ebml.end);
  if (!seg || seg.id !== ID.Segment) throw Object.assign(new Error('Not a Matroska file'), { code: 'EINVAL' });
  const info = { segStart: seg.data, segEnd: seg.size < 0 ? reader.size : seg.data + seg.size, timescale: 1000000, tracks: [], seek: {}, firstCluster: 0, tracksPos: 0, tracksEnd: 0 };
  let o = seg.data;
  let gotTracks = false, gotInfo = false;
  while (o < b.length) {
    const h = readHeader(b, o);
    if (!h) break;
    if (h.id === ID.Cluster) { info.firstCluster = o; break; }
    const whole = h.end > 0 && h.end <= b.length;
    if (h.id === ID.SeekHead && whole) {
      children(b, h.data, h.end, (s) => {
        if (s.id !== ID.Seek) return;
        let id = 0, p = 0;
        children(b, s.data, s.end, (x) => {
          if (x.id === ID.SeekID) id = uint(b, x.data, x.end);
          else if (x.id === ID.SeekPosition) p = uint(b, x.data, x.end);
        });
        if (id && !info.seek[id]) info.seek[id] = info.segStart + p;
      });
    } else if (h.id === ID.Info && whole) {
      gotInfo = true;
      children(b, h.data, h.end, (x) => { if (x.id === ID.TimestampScale) info.timescale = uint(b, x.data, x.end); });
    } else if (h.id === ID.Tracks && whole) {
      gotTracks = true;
      info.tracksPos = o; info.tracksEnd = h.end;
      children(b, h.data, h.end, (x) => { if (x.id === ID.TrackEntry) info.tracks.push(parseTrack(b, x)); });
    }
    if (h.end < 0) break;
    o = h.end;
  }
  if (!gotInfo && info.seek[ID.Info]) {
    const r = await readElementAt(reader, info.seek[ID.Info]);
    children(r.b, r.h.data, r.h.end, (x) => { if (x.id === ID.TimestampScale) info.timescale = uint(r.b, x.data, x.end); });
  }
  if (!gotTracks && info.seek[ID.Tracks]) {
    const r = await readElementAt(reader, info.seek[ID.Tracks], 65536);
    info.tracksPos = info.seek[ID.Tracks]; info.tracksEnd = info.tracksPos + r.h.end;
    children(r.b, r.h.data, r.h.end, (x) => { if (x.id === ID.TrackEntry) info.tracks.push(parseTrack(r.b, x)); });
  }
  info.cuesPos = info.seek[ID.Cues] || 0;
  return info;
}

// Cue entries per track number: [{ time (timestamp units), cluster (absolute), rel, dur }]
async function readCues(reader, info) {
  if (!info.cuesPos || info.cuesPos >= reader.size) return {};
  const head = await reader.read(info.cuesPos, 16);
  const h = readHeader(head, 0);
  if (!h || h.id !== ID.Cues || h.size < 0 || h.size > 64 * 1048576) return {};
  const b = await reader.read(info.cuesPos + h.hdr, h.size);
  const out = {};
  children(b, 0, b.length, (cp) => {
    if (cp.id !== ID.CuePoint) return;
    let time = 0;
    const pos = [];
    children(b, cp.data, cp.end, (x) => {
      if (x.id === ID.CueTime) time = uint(b, x.data, x.end);
      else if (x.id === ID.CueTrackPositions) {
        const e = { track: 0, cluster: 0, rel: -1, dur: -1 };
        children(b, x.data, x.end, (y) => {
          if (y.id === ID.CueTrack) e.track = uint(b, y.data, y.end);
          else if (y.id === ID.CueClusterPosition) e.cluster = info.segStart + uint(b, y.data, y.end);
          else if (y.id === ID.CueRelativePosition) e.rel = uint(b, y.data, y.end);
          else if (y.id === ID.CueDuration) e.dur = uint(b, y.data, y.end);
        });
        pos.push(e);
      }
    });
    for (const e of pos) {
      (out[e.track] = out[e.track] || []).push({ time, cluster: e.cluster, rel: e.rel, dur: e.dur });
    }
  });
  return out;
}

// Parses a SimpleBlock or BlockGroup buffer: { track, rel (signed ts), keyframe, data, dur }
function parseBlock(b, h) {
  let blk = null, dur = -1;
  if (h.id === ID.SimpleBlock) blk = { s: h.data, e: h.end };
  else if (h.id === ID.BlockGroup) {
    children(b, h.data, h.end, (x) => {
      if (x.id === ID.Block) blk = { s: x.data, e: x.end };
      else if (x.id === ID.BlockDuration) dur = uint(b, x.data, x.end);
    });
  }
  if (!blk) return null;
  const tn = b[blk.s];
  let tl = 1;
  while (tl <= 8 && !(tn & (0x80 >> (tl - 1)))) tl++;
  let track = tn & (0xff >> tl);
  for (let i = 1; i < tl; i++) track = track * 256 + b[blk.s + i];
  const rel = b.readInt16BE(blk.s + tl);
  const flags = b[blk.s + tl + 2];
  if (flags & 0x06) return null; // laced: not used for subtitles
  return { track, rel, flags, data: b.subarray(blk.s + tl + 3, blk.e), dur };
}

// Cluster timestamp + data start, cached per cluster.
async function clusterHead(reader, pos, cache) {
  if (cache && cache.has(pos)) return cache.get(pos);
  const b = await reader.read(pos, 64);
  const h = readHeader(b, 0);
  if (!h || h.id !== ID.Cluster) throw Object.assign(new Error('Bad cluster'), { code: 'EINVAL' });
  // The Timestamp may follow a CRC-32 (ffmpeg writes one) or a Void element.
  let ts = -1;
  for (let o = h.data; o < b.length;) {
    const t = readHeader(b, o);
    if (!t || t.end < 0 || t.end > b.length) break;
    if (t.id === ID.Timestamp) { ts = uint(b, t.data, t.end); break; }
    if (t.id !== ID.CRC32 && t.id !== ID.Void) break;
    o = t.end;
  }
  const r = { data: pos + h.hdr, ts };
  if (cache) { if (cache.size > 4000) cache.clear(); cache.set(pos, r); }
  return r;
}

// Reads one block referenced by a cue entry. Returns { start, end } in ms plus data.
async function readCueBlock(reader, info, track, cue, cache) {
  const ch = await clusterHead(reader, cue.cluster, cache);
  const r = await readElementAt(reader, ch.data + cue.rel, 4096);
  const blk = parseBlock(r.b, r.h);
  if (!blk || blk.track !== track.num) return null;
  const k = info.timescale / 1e6;
  const start = ch.ts >= 0 ? (ch.ts + blk.rel) * k : cue.time * k;
  const dur = blk.dur >= 0 ? blk.dur : cue.dur;
  return { start, end: dur >= 0 ? start + dur * k : -1, data: unpack(track, Buffer.from(blk.data)) };
}

module.exports = { readInfo, readCues, readCueBlock, parseBlock, unpack, clusterHead };
