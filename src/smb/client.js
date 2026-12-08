'use strict';
// High-level SMB client: reconnecting session, shares, directories, files.
const { Readable } = require('stream');
const Connection = require('./connection');
const { CMD, STATUS, SMBError } = require('./constants');
const { u64, w64 } = Connection;

const ACCESS = {
  LIST_DIR: 0x00100081, // LIST_DIRECTORY | READ_ATTRIBUTES | SYNCHRONIZE
  READ: 0x00120089, // FILE_GENERIC_READ
  WRITE: 0x0012019f, // FILE_GENERIC_READ | FILE_GENERIC_WRITE
  STAT: 0x00100080, // READ_ATTRIBUTES | SYNCHRONIZE
  DELETE: 0x00110080, // DELETE | READ_ATTRIBUTES | SYNCHRONIZE
  PIPE: 0x0012019f,
};
const SHARE_ALL = 7;
const DISP = { OPEN: 1, CREATE: 2, OPEN_IF: 3, OVERWRITE_IF: 5 };
const OPT = { DIR: 0x1, NON_DIR: 0x40, OPEN_REPARSE: 0x200000 };
const ATTR_DIR = 0x10, ATTR_HIDDEN = 0x2, ATTR_SYSTEM = 0x4;
const RETRY_CODES = ['ESESSION', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED'];

function filetime(buf, off) {
  const v = u64(buf, off);
  return v ? Math.round((v - 116444736000000000) / 10000) : 0;
}

function smbPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/^\\+|\\+$/g, '');
}

function createBody(name, access, attrs, disp, opts) {
  const n = Buffer.from(name, 'utf16le');
  const f = Buffer.alloc(56);
  f.writeUInt16LE(57, 0);
  f.writeUInt32LE(2, 4); // impersonation
  f.writeUInt32LE(access >>> 0, 24);
  f.writeUInt32LE(attrs, 28);
  f.writeUInt32LE(SHARE_ALL, 32);
  f.writeUInt32LE(disp, 36);
  f.writeUInt32LE(opts, 40);
  f.writeUInt16LE(120, 44);
  f.writeUInt16LE(n.length, 46);
  return Buffer.concat([f, n.length ? n : Buffer.alloc(1)]);
}

function parseCreate(body) {
  return {
    fileId: Buffer.from(body.slice(64, 80)),
    ctime: filetime(body, 8),
    atime: filetime(body, 16),
    mtime: filetime(body, 24),
    size: u64(body, 48),
    attributes: body.readUInt32LE(56),
    isDirectory: !!(body.readUInt32LE(56) & ATTR_DIR),
  };
}

class SMBClient {
  constructor(opts) {
    this.opts = Object.assign({ port: 445 }, opts);
    this.conn = null;
    this.connecting = null;
    this.trees = new Map();
    this.idleTimer = null;
    this.idleMs = opts.idleMs || 120000;
    this.active = 0;
  }

  // ---------- connection management ----------
  async _connection() {
    if (this.conn && !this.conn.closed) return this.conn;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const attempt = async (variant) => {
        const conn = new Connection({ host: this.opts.host, port: this.opts.port, timeout: this.opts.timeout });
        try {
          await conn.open();
          await conn.negotiate();
          this.info = await conn.login({ user: this.opts.user, password: this.opts.password, domain: this.opts.domain, variant });
          return conn;
        } catch (e) {
          conn.close();
          throw e;
        }
      };
      // NTLM forms, most complete first: MIC + SPNEGO mechListMIC (Windows,
      // Samba), MIC only (macOS also accepts this), then plain NTLMv2.
      const forms = this.authForm !== undefined ? [this.authForm] : [{}, { mechListMic: false }, { mic: false }];
      let c, lastErr;
      for (const form of forms) {
        try {
          c = await attempt(form);
          this.authForm = form;
          break;
        } catch (e) {
          lastErr = e;
          const authProblem = e.code === 'EAUTH' || e.status === 0xc0000016 || e.status === 0xc000000d;
          if (!this.opts.user || !authProblem) throw e;
        }
      }
      if (!c) throw lastErr;
      this.trees = new Map();
      c.on('close', () => { if (this.conn === c) { this.conn = null; this.trees = new Map(); } });
      this.conn = c;
      return c;
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  _drop() {
    if (this.conn) this.conn.close();
    this.conn = null;
    this.trees = new Map();
  }

  // Runs fn(conn) and retries once on a fresh connection if the session died.
  async _run(fn) {
    this.active++;
    clearTimeout(this.idleTimer);
    try {
      for (let attempt = 0; ; attempt++) {
        const c = await this._connection();
        try {
          return await fn(c);
        } catch (e) {
          if (attempt === 0 && RETRY_CODES.indexOf(e.code) >= 0) {
            this._drop();
            continue;
          }
          throw e;
        }
      }
    } finally {
      this.active--;
      if (!this.active) {
        this.idleTimer = setTimeout(() => this.close(), this.idleMs);
        if (this.idleTimer.unref) this.idleTimer.unref();
      }
    }
  }

  async close() {
    clearTimeout(this.idleTimer);
    const c = this.conn;
    this.conn = null;
    this.trees = new Map();
    if (c && !c.closed) {
      await c.logoff();
      c.close();
    }
  }

  async _tree(c, share) {
    const key = share.toLowerCase();
    let t = this.trees.get(key);
    if (t) return t;
    const path = Buffer.from('\\\\' + this.opts.host + '\\' + share, 'utf16le');
    const f = Buffer.alloc(8);
    f.writeUInt16LE(9, 0);
    f.writeUInt16LE(72, 4);
    f.writeUInt16LE(path.length, 6);
    const r = await c.request(CMD.TREE_CONNECT, Buffer.concat([f, path]));
    t = {
      id: r.header.readUInt32LE(36),
      type: r.body[2],
      encrypt: !!(r.body.readUInt32LE(4) & 0x8000),
      access: r.body.readUInt32LE(12),
    };
    if (t.encrypt && !c.encKey) throw new SMBError('share requires encryption the client cannot provide', 'EAUTH');
    this.trees.set(key, t);
    return t;
  }

  _req(c, t, cmd, body, extra) {
    return c.request(cmd, body, Object.assign({ treeId: t.id, encrypt: t.encrypt }, extra || {}));
  }

  async _create(c, t, path, access, disp, opts, attrs) {
    const r = await this._req(c, t, CMD.CREATE, createBody(smbPath(path), access, attrs || 0, disp, opts));
    return parseCreate(r.body);
  }

  async _close(c, t, fileId) {
    const b = Buffer.alloc(24);
    b.writeUInt16LE(24, 0);
    fileId.copy(b, 8);
    try { await this._req(c, t, CMD.CLOSE, b); } catch (e) { /* handle already gone */ }
  }

  // ---------- public API ----------
  async connect() {
    await this._run(() => null);
    return this.info;
  }

  async listShares() {
    const { listShares } = require('./srvsvc');
    return this._run(async (c) => {
      const t = await this._tree(c, 'IPC$');
      const pipe = await this._create(c, t, 'srvsvc', ACCESS.PIPE, DISP.OPEN, 0);
      try {
        const transceive = async (data) => {
          const b = Buffer.alloc(56);
          b.writeUInt16LE(57, 0);
          b.writeUInt32LE(0x0011c017, 4);
          pipe.fileId.copy(b, 8);
          b.writeUInt32LE(120, 24);
          b.writeUInt32LE(data.length, 28);
          b.writeUInt32LE(4280, 44);
          b.writeUInt32LE(1, 48);
          const r = await this._req(c, t, CMD.IOCTL, Buffer.concat([b, data]), { allow: [STATUS.BUFFER_OVERFLOW] });
          const off = r.body.readUInt32LE(32), cnt = r.body.readUInt32LE(36);
          return { data: r.raw.slice(off, off + cnt), more: r.status === STATUS.BUFFER_OVERFLOW };
        };
        const readMore = async () => {
          const r = await this._read(c, t, pipe.fileId, 0, 4280, true);
          return { data: r.data, more: r.status === STATUS.BUFFER_OVERFLOW };
        };
        return await listShares(transceive, readMore, this.opts.host);
      } finally {
        await this._close(c, t, pipe.fileId);
      }
    });
  }

  async readdir(share, dir) {
    return this._run(async (c) => {
      const t = await this._tree(c, share);
      const h = await this._create(c, t, dir, ACCESS.LIST_DIR, DISP.OPEN, OPT.DIR);
      const out = [];
      try {
        const name = Buffer.from('*', 'utf16le');
        const outLen = Math.min(c.maxTransact || 65536, c.multiCredit ? 262144 : 65536);
        for (let first = true; ; first = false) {
          const b = Buffer.alloc(32);
          b.writeUInt16LE(33, 0);
          b[2] = 1; // FileDirectoryInformation
          b[3] = first ? 1 : 0; // RESTART_SCANS
          h.fileId.copy(b, 8);
          b.writeUInt16LE(96, 24);
          b.writeUInt16LE(name.length, 26);
          b.writeUInt32LE(outLen, 28);
          const r = await this._req(c, t, CMD.QUERY_DIRECTORY, Buffer.concat([b, name]), {
            allow: [STATUS.NO_MORE_FILES], creditCharge: Math.ceil(outLen / 65536),
          });
          if (r.status === STATUS.NO_MORE_FILES) break;
          const off = r.body.readUInt16LE(2), len = r.body.readUInt32LE(4);
          const buf = r.raw.slice(off, off + len);
          for (let o = 0; o < buf.length;) {
            const next = buf.readUInt32LE(o);
            const nameLen = buf.readUInt32LE(o + 60);
            const fname = buf.slice(o + 64, o + 64 + nameLen).toString('utf16le');
            const attrs = buf.readUInt32LE(o + 56);
            if (fname !== '.' && fname !== '..') {
              out.push({
                name: fname,
                isDirectory: !!(attrs & ATTR_DIR),
                size: u64(buf, o + 40),
                mtime: filetime(buf, o + 24),
                ctime: filetime(buf, o + 8),
                hidden: !!(attrs & (ATTR_HIDDEN | ATTR_SYSTEM)) || fname.charAt(0) === '.',
              });
            }
            if (!next) break;
            o += next;
          }
        }
      } finally {
        await this._close(c, t, h.fileId);
      }
      return out;
    });
  }

  async stat(share, path) {
    return this._run(async (c) => {
      const t = await this._tree(c, share);
      const h = await this._create(c, t, path, ACCESS.STAT, DISP.OPEN, 0);
      await this._close(c, t, h.fileId);
      delete h.fileId;
      return h;
    });
  }

  async diskSpace(share) {
    return this._run(async (c) => {
      const t = await this._tree(c, share);
      const h = await this._create(c, t, '', ACCESS.STAT, DISP.OPEN, OPT.DIR);
      try {
        const b = Buffer.alloc(41);
        b.writeUInt16LE(41, 0);
        b[2] = 2; // FS info
        b[3] = 7; // FileFsFullSizeInformation
        b.writeUInt32LE(32, 4);
        h.fileId.copy(b, 24);
        const r = await this._req(c, t, CMD.QUERY_INFO, b);
        const off = r.body.readUInt16LE(2);
        const d = r.raw.slice(off);
        const unit = d.readUInt32LE(24) * d.readUInt32LE(28);
        return { total: u64(d, 0) * unit, free: u64(d, 8) * unit };
      } finally {
        await this._close(c, t, h.fileId);
      }
    });
  }

  async _read(c, t, fileId, offset, length, raw) {
    const b = Buffer.alloc(49);
    b.writeUInt16LE(49, 0);
    b[2] = 0x50;
    b.writeUInt32LE(length, 4);
    w64(b, offset, 8);
    fileId.copy(b, 16);
    const r = await this._req(c, t, CMD.READ, b, {
      allow: [STATUS.END_OF_FILE, STATUS.BUFFER_OVERFLOW], creditCharge: Math.ceil(length / 65536),
    });
    if (r.status === STATUS.END_OF_FILE) return raw ? { data: Buffer.alloc(0), status: r.status } : Buffer.alloc(0);
    const off = r.body[2], len = r.body.readUInt32LE(4);
    const data = r.raw.slice(off, off + len);
    return raw ? { data, status: r.status } : data;
  }

  async _write(c, t, fileId, offset, data) {
    const b = Buffer.alloc(48);
    b.writeUInt16LE(49, 0);
    b.writeUInt16LE(112, 2);
    b.writeUInt32LE(data.length, 4);
    w64(b, offset, 8);
    fileId.copy(b, 16);
    const r = await this._req(c, t, CMD.WRITE, Buffer.concat([b, data]), { creditCharge: Math.ceil(data.length / 65536) });
    return r.body.readUInt32LE(4);
  }

  _chunk(c, which) {
    const max = which === 'w' ? c.maxWrite : c.maxRead;
    return Math.min(max || 65536, c.multiCredit ? 1048576 : 65536);
  }

  // A read handle that survives reconnects (reopens the file on demand).
  async openRead(share, path) {
    const self = this;
    let state = null; // { c, t, fileId }
    const open = async (c) => {
      const t = await self._tree(c, share);
      const h = await self._create(c, t, path, ACCESS.READ, DISP.OPEN, OPT.NON_DIR);
      state = { c, t, fileId: h.fileId };
      return h;
    };
    const info = await this._run(open);
    return {
      size: info.size,
      mtime: info.mtime,
      read(offset, length) {
        return self._run(async (c) => {
          if (!state || state.c !== c) await open(c);
          const out = [];
          let got = 0;
          while (got < length) {
            const n = Math.min(self._chunk(c, 'r'), length - got);
            const d = await self._read(c, state.t, state.fileId, offset + got, n);
            if (!d.length) break;
            out.push(d);
            got += d.length;
            if (d.length < n) break;
          }
          return Buffer.concat(out);
        });
      },
      chunkSize() {
        return self.conn ? self._chunk(self.conn, 'r') : 65536;
      },
      async close() {
        if (state && !state.c.closed) await self._close(state.c, state.t, state.fileId);
        state = null;
      },
    };
  }

  // Readable stream of [start, end] (inclusive) with read-ahead.
  createReadStream(share, path, opts) {
    opts = opts || {};
    const self = this;
    const parallel = opts.parallel || 4;
    let handle = null, pos = opts.start || 0, end = opts.end, inflight = [], destroyed = false, ended = false;
    const stream = new Readable({
      highWaterMark: 4 * 1048576,
      read() {
        pump().catch((e) => stream.destroy(e));
      },
      destroy(err, cb) {
        destroyed = true;
        const h = handle;
        handle = null;
        if (h) h.close().catch(() => {});
        cb(err);
      },
    });
    // End of data: close the file now. Only Node 14+ destroys a stream by itself
    // after its end (autoDestroy); on the older Node of webOS 4-23 the SMB handle
    // would stay open, and the file could then not be deleted.
    const finish = () => {
      ended = true;
      const h = handle;
      handle = null;
      if (h) h.close().catch(() => {});
      stream.push(null);
    };
    let pumping = false;
    async function pump() {
      if (pumping || destroyed || ended) return;
      pumping = true;
      try {
        if (!handle) {
          handle = await self.openRead(share, path);
          if (end === undefined || end >= handle.size) end = handle.size - 1;
          if (opts.onOpen) opts.onOpen(handle);
        }
        for (;;) {
          const size = handle.chunkSize();
          while (inflight.length < parallel && pos <= end) {
            const n = Math.min(size, end - pos + 1);
            const p = handle.read(pos, n);
            p.catch(() => {}); // surfaced when awaited below
            inflight.push(p);
            pos += n;
          }
          if (!inflight.length) { finish(); return; }
          const data = await inflight.shift();
          if (destroyed) return;
          if (!data.length) { finish(); return; }
          if (!stream.push(data)) return;
        }
      } finally {
        pumping = false;
      }
    }
    return stream;
  }

  async mkdir(share, path) {
    return this._run(async (c) => {
      const t = await this._tree(c, share);
      const h = await this._create(c, t, path, ACCESS.STAT, DISP.CREATE, OPT.DIR, ATTR_DIR);
      await this._close(c, t, h.fileId);
    });
  }

  async rename(share, from, to, replace) {
    return this._run(async (c) => {
      const t = await this._tree(c, share);
      const h = await this._create(c, t, from, ACCESS.DELETE, DISP.OPEN, 0);
      try {
        const name = Buffer.from(smbPath(to), 'utf16le');
        const info = Buffer.alloc(20);
        info[0] = replace ? 1 : 0;
        info.writeUInt32LE(name.length, 16);
        await this._setInfo(c, t, h.fileId, 10, Buffer.concat([info, name]));
      } finally {
        await this._close(c, t, h.fileId);
      }
    });
  }

  async _setInfo(c, t, fileId, cls, data) {
    const b = Buffer.alloc(32);
    b.writeUInt16LE(33, 0);
    b[2] = 1;
    b[3] = cls;
    b.writeUInt32LE(data.length, 4);
    b.writeUInt16LE(96, 8);
    fileId.copy(b, 16);
    await this._req(c, t, CMD.SET_INFO, Buffer.concat([b, data]));
  }

  async _deleteOne(c, t, path, isDir) {
    const h = await this._create(c, t, path, ACCESS.DELETE, DISP.OPEN, isDir ? OPT.DIR : OPT.NON_DIR | OPT.OPEN_REPARSE);
    try {
      await this._setInfo(c, t, h.fileId, 13, Buffer.from([1]));
    } finally {
      await this._close(c, t, h.fileId);
    }
  }

  async remove(share, path) {
    const st = await this.stat(share, path);
    if (st.isDirectory) {
      const items = await this.readdir(share, path);
      for (const it of items) await this.remove(share, path.replace(/\/+$/, '') + '/' + it.name);
    }
    return this._run(async (c) => {
      const t = await this._tree(c, share);
      await this._deleteOne(c, t, path, st.isDirectory);
    });
  }

  // Write handle; data is written in order with up to `parallel` writes in flight.
  async openWrite(share, path, overwrite) {
    const self = this;
    const { c, t, h } = await this._run(async (c) => {
      const t = await self._tree(c, share);
      const h = await self._create(c, t, path, ACCESS.WRITE, overwrite ? DISP.OVERWRITE_IF : DISP.CREATE, OPT.NON_DIR, 0x80);
      return { c, t, h };
    });
    return {
      chunkSize: () => self._chunk(c, 'w'),
      async write(offset, data) {
        const n = self._chunk(c, 'w');
        const jobs = [];
        for (let o = 0; o < data.length; o += n) jobs.push(self._write(c, t, h.fileId, offset + o, data.slice(o, o + n)));
        await Promise.all(jobs);
      },
      close: () => self._close(c, t, h.fileId),
    };
  }
}

SMBClient.SMBError = SMBError;
module.exports = SMBClient;
