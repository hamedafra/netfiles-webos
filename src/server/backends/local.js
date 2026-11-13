'use strict';
// Plain local-folder backend. Used by the desktop dev server (demo mode,
// screenshots); not offered on the TV.
const fs = require('fs');
const path = require('path');

function wrap(e) {
  if (e && e.code === 'ENOTEMPTY') return e;
  if (e && e.code === 'EPERM') e.code = 'EACCES';
  return e;
}

class LocalBackend {
  constructor(cfg) {
    this.root = path.resolve(cfg.root);
  }

  abs(p) {
    const full = path.resolve(this.root, '.' + path.posix.normalize('/' + String(p || '')));
    if (full !== this.root && full.indexOf(this.root + path.sep) !== 0) throw Object.assign(new Error('Outside root'), { code: 'EACCES' });
    return full;
  }

  async test() { await fs.promises.stat(this.root); return { server: 'local' }; }

  async list(p) {
    const dir = this.abs(p);
    const names = await fs.promises.readdir(dir).catch((e) => { throw wrap(e); });
    const out = [];
    for (const name of names) {
      try {
        const st = await fs.promises.stat(path.join(dir, name));
        out.push({ name, isDirectory: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtimeMs, hidden: name.charAt(0) === '.' });
      } catch (e) { /* vanished */ }
    }
    return out;
  }

  async stat(p) {
    const st = await fs.promises.stat(this.abs(p)).catch((e) => { throw wrap(e); });
    return { isDirectory: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtimeMs };
  }

  async openRead(p) {
    const fh = await fs.promises.open(this.abs(p), 'r').catch((e) => { throw wrap(e); });
    const st = await fh.stat();
    return {
      size: st.size,
      mtime: st.mtimeMs,
      async read(pos, len) {
        const b = Buffer.alloc(len);
        const r = await fh.read(b, 0, len, pos);
        return b.subarray(0, r.bytesRead);
      },
      close() { return fh.close(); },
    };
  }

  createReadStream(p, opts) {
    return fs.createReadStream(this.abs(p), { start: (opts && opts.start) || 0, end: opts ? opts.end : undefined });
  }

  async readFile(p, max) {
    const st = await this.stat(p);
    if (st.size > max) throw Object.assign(new Error('File too large'), { code: 'EFBIG' });
    return fs.promises.readFile(this.abs(p));
  }

  async mkdir(p) { await fs.promises.mkdir(this.abs(p)).catch((e) => { throw wrap(e); }); }
  async rename(a, b) { await fs.promises.rename(this.abs(a), this.abs(b)).catch((e) => { throw wrap(e); }); }
  canRename() { return true; }
  async remove(p) { await fs.promises.rm(this.abs(p), { recursive: true, force: false }).catch((e) => { throw wrap(e); }); }

  async openWrite(p, overwrite) {
    const fh = await fs.promises.open(this.abs(p), overwrite ? 'w' : 'wx').catch((e) => { throw wrap(e); });
    return {
      chunkSize: () => 1048576,
      write: async (offset, buf) => { await fh.write(buf, 0, buf.length, offset); },
      close: () => fh.close(),
    };
  }

  async space() { return null; }
  async close() {}
}

module.exports = LocalBackend;
