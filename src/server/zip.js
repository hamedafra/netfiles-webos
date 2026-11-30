'use strict';
// ZIP archives over any backend, streamed through the TV (nothing is kept on it).
//
// Writing: one pass, contiguous writes (what openWrite expects). Each entry has
// a data descriptor (general flag bit 3), so its CRC and sizes are written after
// the data. ZIP64 records are added for files over 4 GB and big archives.
// Media and other already-compressed files are stored; everything else is deflated.
//
// Reading: the central directory is read from the end of the file with range
// reads, then each entry is streamed (stored or deflated) and its CRC checked.
const zlib = require('zlib');

const U32 = 0xFFFFFFFF;
// An entry this big may cross 4 GB: give it ZIP64 fields (test/zip.js sets NF_ZIP_FORCE64 to check them on small files).
const ZIP64_AT = process.env.NF_ZIP_FORCE64 ? 0 : 0xFFFF0000;
const STORED_EXT = /\.(mkv|mk3d|mka|mp4|m4v|m4a|mov|avi|webm|ts|m2ts|mts|wmv|flv|mpg|mpeg|vob|mp3|aac|ac3|eac3|dts|flac|ogg|oga|opus|wma|jpe?g|png|gif|webp|heic|heif|avif|zip|7z|rar|gz|tgz|bz2|xz|zst|lz4|br|apk|ipk|jar|docx|xlsx|pptx|odt|ods|epub|pdf|iso|dmg)$/i;

function err(code, message) { return Object.assign(new Error(message), { code }); }

// ---------------- CRC-32 ----------------
let TABLE = null;
function crc32(buf, prev) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf, prev || 0);
  if (!TABLE) {
    TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      TABLE[n] = c;
    }
  }
  let c = ~(prev || 0);
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

// ---------------- little-endian helpers ----------------
function w64(b, v, at) { b.writeUInt32LE(v % 0x100000000, at); b.writeUInt32LE(Math.floor(v / 0x100000000), at + 4); }
function r64(b, at) { return b.readUInt32LE(at + 4) * 0x100000000 + b.readUInt32LE(at); }

function dosTime(ms) {
  const d = new Date(ms || Date.now());
  const y = d.getFullYear();
  if (y < 1980) return { time: 0, date: (1 << 5) | 1 };
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// Reads a stream chunk by chunk; `onData` may return a promise (the stream waits for it).
function pump(rs, onData, isCancelled) {
  return new Promise((resolve, reject) => {
    let done = false, busy = 0, ended = false;
    const fail = (e) => { if (done) return; done = true; if (rs.destroy) rs.destroy(); reject(e); };
    const finish = () => { if (!done && ended && !busy) { done = true; resolve(); } };
    rs.on('data', (d) => {
      if (done) return;
      if (isCancelled && isCancelled()) return fail(err('ECANCELED', 'Cancelled'));
      const p = onData(d);
      if (p && typeof p.then === 'function') {
        busy++;
        rs.pause();
        p.then(() => { busy--; if (done) return; if (ended) finish(); else rs.resume(); }, fail);
      }
    });
    rs.on('end', () => { ended = true; finish(); });
    rs.on('error', fail);
  });
}

// Collects writes into the backend's chunk size (the same rule as copy jobs).
class Sink {
  constructor(w) {
    this.w = w;
    this.chunk = Math.min(w.chunkSize(), 1048576);
    this.parts = [];
    this.len = 0;
    this.offset = 0; // bytes handed to push()
    this.written = 0;
  }
  async push(buf) {
    if (!buf.length) return;
    this.parts.push(buf);
    this.len += buf.length;
    this.offset += buf.length;
    if (this.len >= this.chunk) await this._flush(false);
  }
  async _flush(final) {
    const all = Buffer.concat(this.parts);
    const n = final ? all.length : Math.floor(all.length / this.chunk) * this.chunk;
    if (!n) return;
    const out = all.slice(0, n);
    this.parts = n < all.length ? [all.slice(n)] : [];
    this.len = all.length - n;
    await this.w.write(this.written, out);
    this.written += out.length;
  }
  async end() { if (this.len) await this._flush(true); }
}

function join(dir, name) { return (dir.replace(/\/+$/, '') + '/' + name).replace(/^\/*/, '/'); }
function base(p) { return p.replace(/\/+$/, '').split('/').pop(); }

// ---------------- writer ----------------
// sources: paths on `src`; each becomes a top-level entry (folders recursively).
// hooks: { cancelled(), onFile(name, size), onBytes(n), done() }
async function writeZip(src, sources, w, hooks) {
  const sink = new Sink(w);
  const central = [];
  const cancelled = () => hooks.cancelled && hooks.cancelled();

  const addDir = async (name, mtime) => {
    const nameBuf = Buffer.from(name, 'utf8');
    const t = dosTime(mtime);
    const offset = sink.offset;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(t.time, 10); h.writeUInt16LE(t.date, 12); h.writeUInt16LE(nameBuf.length, 26);
    await sink.push(Buffer.concat([h, nameBuf]));
    central.push({ nameBuf, t, flags: 0x0800, method: 0, crc: 0, comp: 0, size: 0, offset, dir: true });
  };

  const addFile = async (path, name, st) => {
    const nameBuf = Buffer.from(name, 'utf8');
    const t = dosTime(st.mtime);
    const method = STORED_EXT.test(name) || st.size === 0 ? 0 : 8;
    const z64 = st.size >= ZIP64_AT;
    const offset = sink.offset;
    const extra = z64 ? Buffer.alloc(20) : Buffer.alloc(0);
    if (z64) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(16, 2); } // sizes follow in the descriptor
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(z64 ? 45 : 20, 4); h.writeUInt16LE(0x0808, 6); h.writeUInt16LE(method, 8);
    h.writeUInt16LE(t.time, 10); h.writeUInt16LE(t.date, 12);
    if (z64) { h.writeUInt32LE(U32, 18); h.writeUInt32LE(U32, 22); }
    h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(extra.length, 28);
    await sink.push(Buffer.concat([h, nameBuf, extra]));
    if (hooks.onFile) hooks.onFile(name, st.size);

    let crc = 0, size = 0, comp = 0;
    const rs = src.createReadStream(path, {});
    let out = rs;
    if (method === 8) {
      out = zlib.createDeflateRaw({ level: 5 });
      rs.on('error', (e) => out.emit('error', e));
      rs.on('data', (d) => { crc = crc32(d, crc); size += d.length; if (hooks.onBytes) hooks.onBytes(d.length); });
      rs.pipe(out);
      try {
        await pump(out, (d) => { comp += d.length; return sink.push(d); }, cancelled);
      } catch (e) { rs.destroy(); throw e; }
    } else {
      await pump(rs, (d) => {
        crc = crc32(d, crc); size += d.length; comp += d.length;
        if (hooks.onBytes) hooks.onBytes(d.length);
        return sink.push(d);
      }, cancelled);
    }
    if (!z64 && (size >= U32 || comp >= U32)) throw err('EIO', name + ' grew past 4 GB while zipping');
    const dd = Buffer.alloc(z64 ? 24 : 16);
    dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4);
    if (z64) { w64(dd, comp, 8); w64(dd, size, 16); } else { dd.writeUInt32LE(comp, 8); dd.writeUInt32LE(size, 12); }
    await sink.push(dd);
    if (hooks.done) hooks.done();
    central.push({ nameBuf, t, flags: 0x0808, method, crc: crc >>> 0, comp, size, offset, dir: false });
  };

  const walk = async (path, name) => {
    if (cancelled()) throw err('ECANCELED', 'Cancelled');
    const st = await src.stat(path);
    if (st.isDirectory) {
      await addDir(name + '/', st.mtime);
      for (const e of await src.list(path)) await walk(join(path, e.name), name + '/' + e.name);
    } else {
      await addFile(path, name, st);
    }
  };
  for (const p of sources) await walk(p, base(p));

  // Central directory.
  const cdStart = sink.offset;
  for (const e of central) {
    const fields = [];
    if (e.size >= U32 || e.comp >= U32 || e.offset >= U32) {
      if (e.size >= U32 || e.comp >= U32) fields.push(e.size, e.comp);
      if (e.offset >= U32) fields.push(e.offset);
    }
    const extra = Buffer.alloc(fields.length ? 4 + fields.length * 8 : 0);
    if (fields.length) {
      extra.writeUInt16LE(1, 0); extra.writeUInt16LE(fields.length * 8, 2);
      fields.forEach((v, i) => w64(extra, v, 4 + i * 8));
    }
    const big = fields.length > 0;
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE((3 << 8) | 45, 4); h.writeUInt16LE(big ? 45 : 20, 6);
    h.writeUInt16LE(e.flags, 8); h.writeUInt16LE(e.method, 10); h.writeUInt16LE(e.t.time, 12); h.writeUInt16LE(e.t.date, 14);
    h.writeUInt32LE(e.crc, 16);
    h.writeUInt32LE(e.size >= U32 || e.comp >= U32 ? U32 : e.comp, 20);
    h.writeUInt32LE(e.size >= U32 || e.comp >= U32 ? U32 : e.size, 24);
    h.writeUInt16LE(e.nameBuf.length, 28); h.writeUInt16LE(extra.length, 30);
    // Unix mode in the high bits (rwxr-xr-x folders, rw-r--r-- files), DOS folder bit low.
    h.writeUInt32LE(e.dir ? ((0x41ED * 0x10000) + 0x10) >>> 0 : (0x81A4 * 0x10000) >>> 0, 38);
    h.writeUInt32LE(e.offset >= U32 ? U32 : e.offset, 42);
    await sink.push(Buffer.concat([h, e.nameBuf, extra]));
  }
  const cdSize = sink.offset - cdStart;
  const count = central.length;
  if (count >= 0xFFFF || cdStart >= U32 || cdSize >= U32) {
    const z = Buffer.alloc(56 + 20);
    const at = sink.offset;
    z.writeUInt32LE(0x06064b50, 0); w64(z, 44, 4); z.writeUInt16LE((3 << 8) | 45, 12); z.writeUInt16LE(45, 14);
    w64(z, count, 24); w64(z, count, 32); w64(z, cdSize, 40); w64(z, cdStart, 48);
    z.writeUInt32LE(0x07064b50, 56); w64(z, at, 64); z.writeUInt32LE(1, 72);
    await sink.push(z);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(count, 0xFFFF), 8); end.writeUInt16LE(Math.min(count, 0xFFFF), 10);
  end.writeUInt32LE(Math.min(cdSize, U32), 12); end.writeUInt32LE(Math.min(cdStart, U32), 16);
  await sink.push(end);
  await sink.end();
  return { entries: count, bytes: sink.offset };
}

// ---------------- reader ----------------
async function readRange(src, path, start, end) {
  const parts = [];
  await pump(src.createReadStream(path, { start, end }), (d) => { parts.push(d); });
  const b = Buffer.concat(parts);
  if (b.length < end - start + 1) throw err('EIO', 'Unexpected end of file');
  return b;
}

// Names: UTF-8 when flagged or valid; otherwise the bytes are taken as Latin-1.
function decodeName(b, utf8) {
  const s = b.toString('utf8');
  if (utf8 || s.indexOf('�') < 0) return s;
  return b.toString('binary'); // = latin1 ('latin1' itself is missing on Node 0.12)
}

// Folder/file path inside the archive, made safe: no absolute paths, no "..".
function safeName(name) {
  const parts = name.replace(/\\/g, '/').split('/').filter((x) => x && x !== '.' && x !== '..');
  if (parts.length && /^[A-Za-z]:$/.test(parts[0])) parts.shift();
  return parts.map((x) => x.replace(/[:*?"<>|]/g, '_')).join('/');
}

async function readDirectory(src, path, size) {
  const tailLen = Math.min(size, 65557);
  const tail = await readRange(src, path, size - tailLen, size - 1);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw err('EINVAL', 'Not a ZIP file');
  let count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdStart = tail.readUInt32LE(e + 16);
  const loc = e - 20;
  if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
    const zAt = r64(tail, loc + 8);
    const z = await readRange(src, path, zAt, zAt + 55);
    if (z.readUInt32LE(0) !== 0x06064b50) throw err('EINVAL', 'Damaged ZIP64 record');
    count = r64(z, 32); cdSize = r64(z, 40); cdStart = r64(z, 48);
  }
  if (cdSize > 256 * 1048576 || cdStart + cdSize > size) throw err('EINVAL', 'Damaged ZIP directory');
  const cd = cdSize ? await readRange(src, path, cdStart, cdStart + cdSize - 1) : Buffer.alloc(0);
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw err('EINVAL', 'Damaged ZIP directory');
    const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
    let comp = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24), offset = cd.readUInt32LE(p + 42);
    const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
    const ext = cd.readUInt32LE(p + 38);
    const rawName = cd.slice(p + 46, p + 46 + nl);
    let x = p + 46 + nl;
    const xEnd = x + xl;
    while (x + 4 <= xEnd) {
      const id = cd.readUInt16LE(x), len = cd.readUInt16LE(x + 2);
      if (id === 1) {
        let q = x + 4;
        if (usize === U32) { usize = r64(cd, q); q += 8; }
        if (comp === U32) { comp = r64(cd, q); q += 8; }
        if (offset === U32) { offset = r64(cd, q); q += 8; }
      }
      x += 4 + len;
    }
    const name = decodeName(rawName, flags & 0x0800);
    const dir = /[\\/]$/.test(name) || (ext & 0x10) !== 0;
    entries.push({ name, path: safeName(name), dir, flags, method, crc: cd.readUInt32LE(p + 16), comp, size: usize, offset });
    p += 46 + nl + xl + cl;
  }
  return entries;
}

// Extracts every entry under `destDir` on `dst`.
// hooks: { cancelled(), onTotal(files, bytes), onFile(name, size), onBytes(n), done(), free(path) -> unused path }
async function extractZip(src, path, dst, destDir, hooks) {
  const st = await src.stat(path);
  const entries = await readDirectory(src, path, st.size);
  const cancelled = () => hooks.cancelled && hooks.cancelled();
  if (hooks.onTotal) hooks.onTotal(entries.filter((e) => !e.dir && e.path).length, entries.reduce((a, e) => a + (e.dir ? 0 : e.size), 0));
  const made = {};
  const ensureDir = async (dir) => {
    if (made[dir]) return;
    if (dir !== destDir) await ensureDir(dir.slice(0, dir.lastIndexOf('/')) || '/');
    try { await dst.mkdir(dir); } catch (e) {
      let ok = false;
      try { ok = (await dst.stat(dir)).isDirectory; } catch (e2) { /* not there */ }
      if (!ok) throw e;
    }
    made[dir] = true;
  };
  await ensureDir(destDir);
  for (const e of entries) {
    if (cancelled()) throw err('ECANCELED', 'Cancelled');
    if (!e.path) continue;
    const target = join(destDir, e.path);
    if (e.dir) { await ensureDir(target); continue; }
    if (e.flags & 1) throw err('ENOTSUP', e.name + ': encrypted ZIP entries are not supported');
    if (e.method !== 0 && e.method !== 8) throw err('ENOTSUP', e.name + ': unsupported compression method ' + e.method);
    await ensureDir(target.slice(0, target.lastIndexOf('/')) || '/');
    const lh = await readRange(src, path, e.offset, e.offset + 29);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw err('EINVAL', 'Damaged ZIP entry: ' + e.name);
    const dataAt = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    if (hooks.onFile) hooks.onFile(e.path.split('/').pop(), e.size);
    const to = hooks.free ? await hooks.free(target) : target;
    const w = await dst.openWrite(to, false, e.size);
    let ok = false;
    try {
      const sink = new Sink(w);
      let crc = 0;
      const take = (d) => { crc = crc32(d, crc); if (hooks.onBytes) hooks.onBytes(d.length); return sink.push(d); };
      if (e.comp > 0) {
        const rs = src.createReadStream(path, { start: dataAt, end: dataAt + e.comp - 1 });
        if (e.method === 8) {
          const inf = zlib.createInflateRaw();
          rs.on('error', (x) => inf.emit('error', x));
          rs.pipe(inf);
          try { await pump(inf, take, cancelled); } catch (x) { rs.destroy(); throw x; }
        } else {
          await pump(rs, take, cancelled);
        }
      }
      await sink.end();
      if ((crc >>> 0) !== (e.crc >>> 0)) throw err('EIO', 'CRC error in ' + e.name);
      ok = true;
      if (hooks.done) hooks.done();
    } finally {
      await w.close();
      if (!ok) { try { await dst.remove(to); } catch (x) { /* best effort */ } }
    }
  }
}

module.exports = { writeZip, extractZip, readDirectory, crc32, safeName };
