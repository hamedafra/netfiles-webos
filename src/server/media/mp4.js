'use strict';
// MP4/MOV reading over random-access readers: the moov box, its tracks and
// the sample table of text subtitle tracks (tx3g / mov_text, WebVTT).

const MAX_MOOV = 96 * 1048576;
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'udta', 'dinf']);

function boxes(b, o, end, cb) {
  while (o + 8 <= end) {
    let size = b.readUInt32BE(o);
    const type = b.toString('latin1', o + 4, o + 8);
    let hdr = 8;
    if (size === 1) { size = u64(b, o + 8); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) return;
    if (cb(type, o + hdr, o + size) === false) return;
    o += size;
  }
}

function find(b, o, end, path) {
  let hit = null;
  boxes(b, o, end, (type, s, e) => {
    if (type !== path[0]) return true;
    hit = path.length === 1 ? { s, e } : find(b, s, e, path.slice(1));
    return !hit;
  });
  return hit;
}

function u64(b, o) { return b.readUInt32BE(o) * 4294967296 + b.readUInt32BE(o + 4); }

// Finds and reads the moov box (at the start or the end of the file).
async function readMoov(reader) {
  let pos = 0;
  while (pos + 8 <= reader.size) {
    const h = await reader.read(pos, 16);
    if (h.length < 8) break;
    let size = h.readUInt32BE(0);
    const type = h.toString('latin1', 4, 8);
    let hdr = 8;
    if (size === 1) { size = u64(h, 8); hdr = 16; } else if (size === 0) size = reader.size - pos;
    if (pos === 0 && type !== 'ftyp' && type !== 'moov' && type !== 'mdat' && type !== 'free' && type !== 'wide') {
      throw Object.assign(new Error('Not an MP4 file'), { code: 'EINVAL' });
    }
    if (type === 'moov') {
      if (size > MAX_MOOV) throw Object.assign(new Error('MP4 index too large'), { code: 'EFBIG' });
      return reader.read(pos + hdr, size - hdr);
    }
    if (size < hdr) break;
    pos += size;
  }
  throw Object.assign(new Error('MP4 file has no index (moov)'), { code: 'EINVAL' });
}

const HANDLER = { vide: 'video', soun: 'audio', sbtl: 'sub', text: 'sub', subt: 'sub' };

function lang(code) {
  if (!code || code === 0x7fff) return 'und';
  return String.fromCharCode(((code >> 10) & 31) + 0x60, ((code >> 5) & 31) + 0x60, (code & 31) + 0x60);
}

function parseTrak(b, s, e) {
  const t = { num: 0, type: 'other', codec: '', lang: 'und', name: '', isDefault: false, defaultSet: false, forced: false, enabled: true };
  const tkhd = find(b, s, e, ['tkhd']);
  if (tkhd) {
    const v = b[tkhd.s];
    t.enabled = !!(b.readUInt32BE(tkhd.s) & 1);
    t.num = b.readUInt32BE(tkhd.s + (v === 1 ? 20 : 12));
  }
  const mdhd = find(b, s, e, ['mdia', 'mdhd']);
  if (mdhd) {
    const v = b[mdhd.s];
    t.timescale = b.readUInt32BE(mdhd.s + (v === 1 ? 20 : 12));
    t.lang = lang(b.readUInt16BE(mdhd.s + (v === 1 ? 32 : 20)));
  }
  const hdlr = find(b, s, e, ['mdia', 'hdlr']);
  if (hdlr) {
    t.type = HANDLER[b.toString('latin1', hdlr.s + 8, hdlr.s + 12)] || 'other';
    const name = b.toString('utf8', hdlr.s + 24, hdlr.e).replace(/\0+$/, '').trim();
    if (name && !/handler$/i.test(name) && !/^(Core Media|Apple|Mainconcept|L-SMASH|GPAC|ISO Media file produced)/i.test(name)) t.name = name;
  }
  const stbl = find(b, s, e, ['mdia', 'minf', 'stbl']);
  if (stbl) {
    t.stbl = stbl;
    const stsd = find(b, stbl.s, stbl.e, ['stsd']);
    if (stsd && stsd.e - stsd.s >= 16) t.codec = b.toString('latin1', stsd.s + 12, stsd.s + 16);
  }
  const elst = find(b, s, e, ['edts', 'elst']);
  if (elst) {
    const v = b[elst.s], n = b.readUInt32BE(elst.s + 4);
    let o = elst.s + 8, empty = 0;
    for (let i = 0; i < n; i++) {
      const dur = v === 1 ? u64(b, o) : b.readUInt32BE(o);
      const mt = v === 1 ? u64(b, o + 8) : b.readInt32BE(o + 4);
      o += v === 1 ? 20 : 12;
      if (mt === -1 || mt === 0xffffffff) empty += dur; else { t.editStart = mt; break; }
    }
    t.editEmpty = empty; // in movie timescale
  }
  return t;
}

// Reads tracks: [{ num, type, codec, lang, name, timescale, stbl }]
async function readInfo(reader) {
  const moov = await readMoov(reader);
  const mvhd = find(moov, 0, moov.length, ['mvhd']);
  const movieScale = mvhd ? moov.readUInt32BE(mvhd.s + (moov[mvhd.s] === 1 ? 20 : 12)) : 1000;
  const tracks = [];
  const chapters = new Set();
  boxes(moov, 0, moov.length, (type, s, e) => {
    if (type !== 'trak') return;
    tracks.push(parseTrak(moov, s, e));
    // QuickTime chapter lists are text tracks referenced by tref/chap: not subtitles.
    const chap = find(moov, s, e, ['tref', 'chap']);
    if (chap) for (let o = chap.s; o + 4 <= chap.e; o += 4) chapters.add(moov.readUInt32BE(o));
  });
  tracks.forEach((t) => { if (chapters.has(t.num)) t.type = 'chapters'; });
  return { moov, movieScale, tracks };
}

// Sample table of a track: [{ pos, size, start, dur }] with times in the track timescale.
function samples(info, track) {
  const b = info.moov, st = track.stbl;
  const get = (name) => find(b, st.s, st.e, [name]);
  const stsz = get('stsz'), stsc = get('stsc'), stts = get('stts');
  const stco = get('stco'), co64 = get('co64');
  if (!stsz || !stsc || !stts || (!stco && !co64)) return [];
  const fixed = b.readUInt32BE(stsz.s + 4), count = b.readUInt32BE(stsz.s + 8);
  const sizes = new Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixed || b.readUInt32BE(stsz.s + 12 + i * 4);
  const chunks = [];
  if (co64) { const n = b.readUInt32BE(co64.s + 4); for (let i = 0; i < n; i++) chunks.push(u64(b, co64.s + 8 + i * 8)); }
  else { const n = b.readUInt32BE(stco.s + 4); for (let i = 0; i < n; i++) chunks.push(b.readUInt32BE(stco.s + 8 + i * 4)); }
  const sc = [];
  { const n = b.readUInt32BE(stsc.s + 4); for (let i = 0; i < n; i++) { const o = stsc.s + 8 + i * 12; sc.push({ first: b.readUInt32BE(o), per: b.readUInt32BE(o + 4) }); } }
  const out = [];
  let si = 0;
  for (let c = 0; c < chunks.length && si < count; c++) {
    let per = 0;
    for (let k = sc.length - 1; k >= 0; k--) if (sc[k].first <= c + 1) { per = sc[k].per; break; }
    let pos = chunks[c];
    for (let j = 0; j < per && si < count; j++, si++) { out.push({ pos, size: sizes[si], start: 0, dur: 0 }); pos += sizes[si]; }
  }
  let t = 0, i = 0;
  const n = b.readUInt32BE(stts.s + 4);
  for (let k = 0; k < n; k++) {
    const o = stts.s + 8 + k * 8, cnt = b.readUInt32BE(o), d = b.readUInt32BE(o + 4);
    for (let j = 0; j < cnt && i < out.length; j++, i++) { out[i].start = t; out[i].dur = d; t += d; }
  }
  return out;
}

// Text of one subtitle sample.
function sampleText(codec, data) {
  if (codec === 'tx3g' || codec === 'text') {
    if (data.length < 2) return '';
    const len = data.readUInt16BE(0);
    return data.toString('utf8', 2, 2 + len);
  }
  if (codec === 'wvtt') {
    let text = '';
    boxes(data, 0, data.length, (type, s, e) => {
      if (type === 'vttc') { const p = find(data, s, e, ['payl']); if (p) text += (text ? '\n' : '') + data.toString('utf8', p.s, p.e); }
    });
    return text;
  }
  return '';
}

module.exports = { readInfo, samples, sampleText };
