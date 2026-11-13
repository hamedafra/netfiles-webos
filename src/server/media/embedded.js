'use strict';
// Subtitles inside MKV and MP4 files. The TV's player does not expose them to
// web apps, so the service reads them itself. MKV: through the Cues index when
// the file has one (every subtitle block's exact position, as mkvmerge and
// ffmpeg write them), otherwise by scanning the file when it is small enough.
// MP4: the moov sample table always gives every sample's position.
const { readInfo, readCues, readCueBlock, parseBlock, unpack } = require('./mkv');
const mp4 = require('./mp4');
const { ID, readHeader, uint } = require('./ebml');
const { decode } = require('../subtitles');

const SCAN_LIMIT = 4 * 1024 * 1048576; // files without a subtitle index: scan only up to 4 GB
const TEXT_CODECS = /^S_TEXT\/(UTF8|ASCII|ASS|SSA|WEBVTT)$/;

const cache = new Map(); // key -> { info, cues: Promise }
function cached(key, make) {
  if (cache.has(key)) {
    const v = cache.get(key);
    cache.delete(key);
    cache.set(key, v);
    return v;
  }
  const v = make();
  cache.set(key, v);
  if (cache.size > 16) cache.delete(cache.keys().next().value);
  return v;
}

function fileKey(c, p, reader) { return c + '|' + p + '|' + reader.size + '|' + reader.mtime; }

// Matroska or MP4, by the first bytes.
async function readAny(reader) {
  const head = await reader.read(0, 12);
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return Object.assign(await readInfo(reader), { format: 'mkv' });
  if (head.length >= 8 && /^(ftyp|moov|mdat|free|wide)$/.test(head.toString('latin1', 4, 8))) return Object.assign(await mp4.readInfo(reader), { format: 'mp4' });
  throw Object.assign(new Error('Not an MKV or MP4 file'), { code: 'EINVAL' });
}

function getInfo(key, reader) {
  const entry = cached(key, () => ({ info: readAny(reader), cues: null }));
  entry.info.catch(() => cache.delete(key));
  return entry;
}

function kindOf(codec) {
  if (TEXT_CODECS.test(codec) || codec === 'tx3g' || codec === 'text' || codec === 'wvtt') return 'text';
  if (codec === 'S_HDMV/PGS') return 'pgs';
  return null;
}

// Public track list for the app.
async function tracks(key, reader) {
  const info = await getInfo(key, reader).info;
  return info.tracks.map((t) => ({
    num: t.num, type: t.type, codec: t.codec, lang: t.ietf || t.lang, name: t.name,
    isDefault: t.defaultSet ? t.isDefault : false, forced: t.forced,
    sub: t.type === 'sub' ? kindOf(t.codec) : undefined,
  }));
}

// ---------- text ----------
function escapeVtt(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/&lt;(\/?)([ibu])&gt;/gi, (m, slash, tag) => '<' + slash + tag.toLowerCase() + '>');
}

function textOf(codec, data) {
  let s = decode(data);
  if (codec === 'S_TEXT/ASS' || codec === 'S_TEXT/SSA') {
    // ReadOrder, Layer, Style, Name, MarginL, MarginR, MarginV, Effect, Text
    const parts = s.split(',');
    s = parts.length > 8 ? parts.slice(8).join(',') : s;
    if (/\{[^}]*\\p[1-9]/.test(s)) return ''; // vector drawing
    s = s.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ');
  } else {
    s = s.replace(/\{\\[^}]*\}/g, '').replace(/<\/?font[^>]*>/gi, '');
  }
  s = s.replace(/\r\n?/g, '\n').replace(/\n{2,}/g, '\n').trim();
  return codec === 'S_TEXT/WEBVTT' ? s : escapeVtt(s);
}

// ---------- extraction ----------
// Streams items to emit({ s, e, text } | { s, e, pgs }) in ms; e = -1 when unknown.
// Blocks near `fromMs` come first so the subtitles show up right away.
async function extract(key, reader, trackNum, fromMs, emit, isClosed) {
  const entry = getInfo(key, reader);
  const info = await entry.info;
  const track = info.tracks.find((t) => t.num === trackNum);
  if (!track || track.type !== 'sub') throw Object.assign(new Error('No such subtitle track'), { code: 'ENOENT' });
  const kind = kindOf(track.codec);
  if (!kind) throw Object.assign(new Error('Unsupported subtitle format ' + track.codec), { code: 'EINVAL' });
  if (info.format === 'mp4') return extractMp4(info, reader, track, fromMs, emit, isClosed);
  const item = (start, end, data) => {
    const o = { s: Math.round(start), e: end >= 0 ? Math.round(end) : -1 };
    if (kind === 'pgs') o.pgs = data.toString('base64');
    else { o.text = textOf(track.codec, data); if (!o.text) return null; }
    return o;
  };

  if (!entry.cues) entry.cues = readCues(reader, info).catch(() => ({}));
  const all = (await entry.cues)[trackNum] || [];
  const cues = all.filter((c) => c.rel >= 0);
  if (cues.length && cues.length === all.length) {
    const k = info.timescale / 1e6;
    const after = cues.filter((c) => c.time * k >= fromMs - 10000);
    const before = cues.filter((c) => c.time * k < fromMs - 10000).reverse();
    const order = after.concat(before);
    const clusterCache = new Map();
    let next = 0, count = 0;
    const worker = async () => {
      while (next < order.length && !isClosed()) {
        const cue = order[next++];
        let blk = null;
        try { blk = await readCueBlock(reader, info, track, cue, clusterCache); } catch (e) { blk = null; }
        if (blk && !isClosed()) {
          const o = item(blk.start, blk.end, blk.data);
          if (o) { emit(o); count++; }
        }
      }
    };
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(worker));
    return { count, indexed: true };
  }

  if (reader.size > SCAN_LIMIT) throw Object.assign(new Error('This file has no subtitle index'), { code: 'ENOINDEX' });
  let count = 0;
  await scan(reader, info, new Set([trackNum]), (blk) => {
    const o = item(blk.start, blk.end, unpack(track, Buffer.from(blk.data)));
    if (o) { emit(o); count++; }
  }, isClosed);
  return { count, indexed: false };
}

async function extractMp4(info, reader, track, fromMs, emit, isClosed) {
  const ts = track.timescale || 1000;
  const shift = (track.editEmpty || 0) / info.movieScale * 1000 - (track.editStart || 0) / ts * 1000;
  const list = mp4.samples(info, track).filter((x) => x.size > 2);
  const ms = (x) => x.start / ts * 1000 + shift;
  const after = list.filter((x) => ms(x) >= fromMs - 10000);
  const before = list.filter((x) => ms(x) < fromMs - 10000).reverse();
  const order = after.concat(before);
  let next = 0, count = 0;
  const worker = async () => {
    while (next < order.length && !isClosed()) {
      const x = order[next++];
      let data = null;
      try { data = await reader.read(x.pos, x.size); } catch (e) { data = null; }
      if (!data || isClosed()) continue;
      let text = mp4.sampleText(track.codec, data).replace(/\r\n?/g, '\n').trim();
      if (!text) continue;
      if (track.codec !== 'wvtt') text = escapeVtt(text);
      const s = ms(x);
      emit({ s: Math.round(s), e: Math.round(s + x.dur / ts * 1000), text });
      count++;
    }
  };
  await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(worker));
  return { count, indexed: true };
}

// Reads the clusters in order and reports blocks of the given tracks.
async function scan(reader, info, want, onBlock, isClosed) {
  const CHUNK = 4 * 1048576;
  let buf = Buffer.alloc(0), bufPos = 0;
  const view = async (p, n) => {
    if (p < bufPos || p + n > bufPos + buf.length) {
      buf = await reader.read(p, Math.max(n, CHUNK));
      bufPos = p;
    }
    return p - bufPos;
  };
  const k = info.timescale / 1e6;
  let pos = info.firstCluster || info.segStart;
  let clusterTs = 0, clusterEnd = -1;
  while (pos < info.segEnd && pos < reader.size && !isClosed()) {
    let o = await view(pos, 16);
    const h = readHeader(buf, o);
    if (!h) break;
    if (h.id === ID.Cluster) {
      clusterEnd = h.size < 0 ? info.segEnd : pos + h.hdr + h.size;
      pos += h.hdr;
      continue;
    }
    const total = h.size < 0 ? 0 : h.hdr + h.size;
    if (!total) break;
    if (h.id === ID.Timestamp) { o = await view(pos, total); clusterTs = uint(buf, o + h.hdr, o + total); }
    else if (h.id === ID.SimpleBlock || h.id === ID.BlockGroup) {
      o = await view(pos, Math.min(total, h.hdr + 16));
      // track number of the block (inside the Block for a BlockGroup)
      let tp = o + h.hdr;
      if (h.id === ID.BlockGroup) {
        const inner = readHeader(buf, tp);
        tp = inner && inner.id === ID.Block ? inner.data : -1;
      }
      const tn = tp >= 0 && tp < buf.length ? buf[tp] & 0x7f : -1;
      if (want.has(tn)) {
        o = await view(pos, total);
        const blk = parseBlock(buf, readHeader(buf, o));
        if (blk) {
          const start = (clusterTs + blk.rel) * k;
          onBlock({ track: blk.track, start, end: blk.dur >= 0 ? start + blk.dur * k : -1, data: blk.data });
        }
      }
    }
    pos += total;
    if (clusterEnd >= 0 && pos >= clusterEnd) clusterEnd = -1;
  }
}

module.exports = { tracks, extract, fileKey };
