'use strict';
// SFTP backend over the pure-JS `ssh2` client. One SSH connection + one SFTP
// session per backend instance carries every request (SFTP multiplexes by
// request id), so concurrent Range streams share it. The session is opened on
// demand, dropped after ~2 minutes without activity and reopened transparently.
const crypto = require('crypto');
const { Readable } = require('stream');
const { Client } = require('ssh2');

const IDLE_MS = 120000;
const READ_DEPTH_BYTES = 1048576; // bytes kept in flight per read stream
const WRITE_CHUNK = 1048576; // chunkSize() advertised to the copier

// SFTP v3 status codes (draft-ietf-secsh-filexfer-02).
const FX = { EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4, BAD_MESSAGE: 5, NO_CONNECTION: 6, CONNECTION_LOST: 7, OP_UNSUPPORTED: 8 };

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// Translate ssh2 / SFTP errors into the contract's codes.
function mapError(e, what) {
  if (!e) return err('EIO', 'Unknown error');
  if (typeof e.code === 'string' && /^E[A-Z]+$/.test(e.code)) return e; // already mapped or a Node socket error
  const msg = (what ? what + ': ' : '') + (e.message || String(e));
  if (e.level === 'client-authentication') return err('EAUTH', 'Login failed (wrong user, password or key)');
  if (e.level === 'client-timeout' || /timed out/i.test(e.message || '')) return err('ETIMEDOUT', msg);
  switch (e.code) {
    case FX.NO_SUCH_FILE: return err('ENOENT', msg);
    case FX.PERMISSION_DENIED: return err('EACCES', msg);
    case FX.NO_CONNECTION:
    case FX.CONNECTION_LOST: return err('ECONNRESET', msg);
    case FX.OP_UNSUPPORTED: return err('EIO', msg);
    default: break;
  }
  if (/no response from server|not connected|channel.*clos|connection lost|no sftp/i.test(e.message || '')) return err('ECONNRESET', msg);
  return err('EIO', msg);
}

function isConnLoss(e) {
  return !!e && (e.code === 'ECONNRESET' || e.code === 'EPIPE' || e.code === 'ECONNABORTED');
}

function cb2p(fn) {
  return new Promise((resolve, reject) => {
    try {
      fn((e, a) => (e ? reject(e) : resolve(a)));
    } catch (e) {
      reject(e);
    }
  });
}

const isDirMode = (mode) => (mode & 0o170000) === 0o040000;
const isLinkMode = (mode) => (mode & 0o170000) === 0o120000;
const statOut = (a) => ({ isDirectory: isDirMode(a.mode), size: Number(a.size) || 0, mtime: a.mtime ? a.mtime * 1000 : 0 });

class SFTPBackend {
  constructor(cfg) {
    this.cfg = cfg;
    this.session = null; // Promise<{ conn, sftp, base }>
    this.active = 0; // open streams / write handles keep the session from idling out
    this.idleTimer = null;
    this.info = {};
  }

  // ---- connection ----------------------------------------------------------

  _touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active > 0) return this._touch();
      this._drop();
    }, IDLE_MS);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  _drop() {
    const s = this.session;
    this.session = null;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (s) s.then((x) => { try { x.conn.end(); } catch (e) { /* ignore */ } }, () => {});
  }

  _connect() {
    const cfg = this.cfg;
    return new Promise((resolve, reject) => {
      const conn = new Client();
      let settled = false;
      let fingerprint = null;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        try { conn.end(); } catch (x) { /* ignore */ }
        reject(mapError(e, 'SSH'));
      };
      const password = cfg.password != null && cfg.password !== '' ? String(cfg.password) : undefined;
      const privateKey = cfg.privateKey && String(cfg.privateKey).trim() ? String(cfg.privateKey) : undefined;
      const methods = [];
      if (privateKey) methods.push('publickey');
      if (password !== undefined) methods.push('password', 'keyboard-interactive');
      if (!methods.length) methods.push('none');

      conn.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
        finish(prompts.map(() => password || ''));
      });
      conn.on('handshake', (neg) => { this.info.hostKey = neg && neg.serverHostKey; });
      conn.on('error', (e) => {
        if (!settled) return fail(e);
        this._lost(conn);
      });
      conn.on('close', () => {
        if (!settled) return fail(err('ECONNRESET', 'Connection closed during login'));
        this._lost(conn);
      });
      conn.on('ready', () => {
        conn.sftp((e, sftp) => {
          if (e) return fail(err('EIO', 'SFTP subsystem unavailable: ' + e.message));
          sftp.on('error', () => {});
          sftp.on('close', () => this._lost(conn));
          // Resolve the base folder to an absolute path once (cfg.path or the home dir).
          const rel = String(cfg.path || '').replace(/\\/g, '/').replace(/\/+$/, '');
          sftp.realpath(rel === '' ? '.' : rel, (e2, abs) => {
            let base; // absolute prefix ('' = server root) or null = relative to the login's home
            if (e2) {
              if (rel && e2.code === FX.NO_SUCH_FILE) return fail(err('ENOENT', 'Base folder not found: ' + rel));
              base = rel || null; // server without REALPATH: fall back to relative paths
            } else {
              base = abs === '/' ? '' : String(abs).replace(/\/+$/, '');
            }
            const done = () => {
              settled = true;
              this.info.server = conn._remoteVer || undefined;
              this.info.fingerprint = fingerprint;
              this.info.home = abs || rel || '.';
              resolve({ conn, sftp, base });
            };
            if (!rel) return done();
            // Not every server's REALPATH checks existence: make sure the base folder is there.
            sftp.stat(base === null ? '.' : base || '/', (e3, a) => {
              if (e3) return fail(e3.code === FX.NO_SUCH_FILE ? err('ENOENT', 'Base folder not found: ' + rel) : e3);
              if (!isDirMode(a.mode)) return fail(err('ENOENT', 'Base folder is not a folder: ' + rel));
              done();
            });
          });
        });
      });
      try {
        conn.connect({
          host: cfg.host,
          port: +cfg.port || 22,
          username: cfg.user || '',
          password,
          privateKey,
          passphrase: cfg.passphrase || undefined,
          tryKeyboard: password !== undefined,
          authHandler: methods,
          readyTimeout: 20000,
          keepaliveInterval: 15000,
          keepaliveCountMax: 3,
          // Trust-on-first-use is out of scope: accept any key, report its fingerprint.
          hostVerifier: (key) => {
            fingerprint = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
            return true;
          },
        });
      } catch (e) {
        // e.g. "Cannot parse privateKey: ..." (bad key or passphrase)
        fail(/privateKey|passphrase/i.test(e.message) ? err('EAUTH', e.message) : e);
      }
    });
  }

  _lost(conn) {
    if (!this.session) return;
    const s = this.session;
    s.then((x) => { if (x.conn === conn && this.session === s) this._drop(); }, () => {});
  }

  _get() {
    if (!this.session) {
      const p = this._connect();
      this.session = p;
      p.catch(() => { if (this.session === p) this.session = null; });
    }
    this._touch();
    return this.session;
  }

  // Run fn(sftp, session); retry once on a fresh connection if a reused one turned out dead.
  async _op(fn) {
    const fresh = !this.session;
    const s = await this._get();
    try {
      return await fn(s.sftp, s);
    } catch (e) {
      const m = mapError(e);
      if (!fresh && isConnLoss(m)) {
        this._drop();
        const s2 = await this._get();
        try { return await fn(s2.sftp, s2); } catch (e2) { throw mapError(e2); }
      }
      throw m;
    }
  }

  _path(s, p) {
    const segs = String(p || '').split('/').filter((x) => x && x !== '.');
    if (segs.some((x) => x === '..')) throw err('EACCES', 'Invalid path');
    const rest = segs.join('/');
    if (s.base === null) return rest || '.';
    if (s.base === '') return '/' + rest; // base is the server root
    return rest ? s.base + '/' + rest : s.base;
  }

  async _exists(sftp, rp) {
    try { await cb2p((cb) => sftp.stat(rp, cb)); return true; } catch (e) { return false; }
  }

  // ---- contract ------------------------------------------------------------

  async test() {
    const s = await this._get();
    const out = { server: this.info.server, hostKey: this.info.hostKey, fingerprint: this.info.fingerprint, home: this.info.home };
    if (s.sftp._extensions && s.sftp._extensions['statvfs@openssh.com']) out.statvfs = true;
    return out;
  }

  async list(p) {
    return this._op(async (sftp, s) => {
      const dir = this._path(s, p);
      const items = await cb2p((cb) => sftp.readdir(dir, cb));
      const out = items.map((it) => {
        const a = it.attrs || {};
        return Object.assign({ name: it.filename, hidden: it.filename.charAt(0) === '.' }, statOut(a), { link: isLinkMode(a.mode) });
      });
      // Resolve symlinks so links to folders open as folders (a few at a time).
      const links = out.filter((x) => x.link);
      for (let i = 0; i < links.length; i += 16) {
        await Promise.all(links.slice(i, i + 16).map((x) => cb2p((cb) => sftp.stat(dir.replace(/\/$/, '') + '/' + x.name, cb)).then((a) => Object.assign(x, statOut(a)), () => {})));
      }
      out.forEach((x) => { delete x.link; });
      return out;
    });
  }

  async stat(p) {
    return this._op(async (sftp, s) => {
      const rp = this._path(s, p);
      const a = await cb2p((cb) => sftp.stat(rp, cb));
      return String(p || '').split('/').filter(Boolean).length ? statOut(a) : { isDirectory: true, size: 0, mtime: statOut(a).mtime };
    });
  }

  createReadStream(p, opts) {
    return new SFTPReadStream(this, p, (opts && opts.start) || 0, opts && opts.end != null ? opts.end : undefined);
  }

  async readFile(p, max) {
    const st = await this.stat(p);
    if (st.isDirectory) throw err('EISDIR', 'Is a directory');
    if (st.size > max) throw err('EFBIG', 'File too large');
    return new Promise((resolve, reject) => {
      const parts = [];
      let total = 0;
      const s = this.createReadStream(p, { start: 0, end: max }); // one extra byte detects growth past max
      s.on('data', (d) => {
        total += d.length;
        if (total > max) { s.destroy(); reject(err('EFBIG', 'File too large')); return; }
        parts.push(d);
      });
      s.on('end', () => resolve(Buffer.concat(parts)));
      s.on('error', reject);
    });
  }

  async mkdir(p) {
    return this._op(async (sftp, s) => {
      const rp = this._path(s, p);
      try {
        await cb2p((cb) => sftp.mkdir(rp, cb));
      } catch (e) {
        if (e.code === FX.FAILURE && (await this._exists(sftp, rp))) throw err('EEXIST', 'Already exists');
        throw mapError(e, 'mkdir');
      }
    });
  }

  async rename(from, to) {
    return this._op(async (sftp, s) => {
      const a = this._path(s, from), b = this._path(s, to);
      try {
        await cb2p((cb) => sftp.rename(a, b, cb));
      } catch (e) {
        if (e.code === FX.FAILURE && (await this._exists(sftp, b))) throw err('EEXIST', 'Target already exists');
        throw mapError(e, 'rename');
      }
    });
  }

  canRename(from, to) {
    return !!String(from || '').split('/').filter(Boolean).length && !!String(to || '').split('/').filter(Boolean).length;
  }

  async remove(p) {
    if (!String(p || '').split('/').filter(Boolean).length) throw err('EACCES', 'Cannot delete the root');
    return this._op(async (sftp, s) => {
      const rm = async (rp) => {
        const a = await cb2p((cb) => sftp.lstat(rp, cb)); // never follow links into other trees
        if (!isDirMode(a.mode)) return cb2p((cb) => sftp.unlink(rp, cb));
        const items = await cb2p((cb) => sftp.readdir(rp, cb));
        for (const it of items) {
          const child = rp.replace(/\/$/, '') + '/' + it.filename;
          if (it.attrs && !isDirMode(it.attrs.mode)) await cb2p((cb) => sftp.unlink(child, cb));
          else await rm(child);
        }
        try {
          await cb2p((cb) => sftp.rmdir(rp, cb));
        } catch (e) {
          if (e.code === FX.FAILURE) throw err('ENOTEMPTY', 'Folder not empty');
          throw e;
        }
      };
      await rm(this._path(s, p));
    });
  }

  async openWrite(p, overwrite) {
    if (!String(p || '').split('/').filter(Boolean).length) throw err('EACCES', 'Invalid path');
    const { sftp, handle } = await this._op(async (sftp, s) => {
      const rp = this._path(s, p);
      try {
        return { sftp, handle: await cb2p((cb) => sftp.open(rp, overwrite ? 'w' : 'wx', cb)) };
      } catch (e) {
        if (!overwrite && e.code === FX.FAILURE && (await this._exists(sftp, rp))) throw err('EEXIST', 'File exists');
        throw mapError(e, 'open');
      }
    });
    this.active++;
    let closed = false;
    const maxLen = Math.max(4096, Math.min(sftp._maxWriteLen || 32768, 262144));
    const backend = this;
    return {
      chunkSize: () => WRITE_CHUNK,
      async write(offset, buf) {
        backend._touch();
        const reqs = [];
        for (let o = 0; o < buf.length; o += maxLen) {
          const n = Math.min(maxLen, buf.length - o);
          reqs.push(cb2p((cb) => sftp.write(handle, buf, o, n, offset + o, cb)));
        }
        try { await Promise.all(reqs); } catch (e) { throw mapError(e, 'write'); }
      },
      async close() {
        if (closed) return;
        closed = true;
        backend.active--;
        backend._touch();
        try { await cb2p((cb) => sftp.close(handle, cb)); } catch (e) { throw mapError(e, 'close'); }
      },
    };
  }

  async space(p) {
    return this._op(async (sftp, s) => {
      if (!sftp._extensions || sftp._extensions['statvfs@openssh.com'] !== '2') return null;
      try {
        const v = await cb2p((cb) => sftp.ext_openssh_statvfs(this._path(s, p), cb));
        const fr = Number(v.f_frsize) || Number(v.f_bsize) || 0;
        return { total: Number(v.f_blocks) * fr, free: Number(v.f_bavail) * fr };
      } catch (e) {
        return null;
      }
    });
  }

  async close() {
    if (this.active > 0) return; // keep streams alive; the idle timer closes it later
    this._drop();
  }
}

// Pipelined reader: keeps ~1 MB of READ requests in flight, emits in order,
// re-requests the remainder when a server answers short.
class SFTPReadStream extends Readable {
  constructor(backend, p, start, end) {
    super({ highWaterMark: 524288 });
    this.backend = backend;
    this.p = p;
    this.pos = start;
    this.last = end; // inclusive, undefined = EOF
    this.slots = [];
    this.handle = null;
    this.sftp = null;
    this.opening = false;
    this.want = false;
    this.eof = false;
    this.counted = false;
    if (end !== undefined && end < start) this.eof = true;
  }

  _open() {
    this.opening = true;
    const b = this.backend;
    b._op((sftp, s) => cb2p((cb) => sftp.open(b._path(s, this.p), 'r', cb)).then((h) => ({ sftp, h }))).then(
      ({ sftp, h }) => {
        if (this.destroyed) { try { sftp.close(h, () => {}); } catch (e) { /* ignore */ } return; }
        this.sftp = sftp;
        this.handle = h;
        b.active++;
        this.counted = true;
        this.chunk = Math.max(16384, Math.min(sftp._maxReadLen || 32768, 262144));
        this.depth = Math.max(4, Math.min(32, Math.ceil(READ_DEPTH_BYTES / this.chunk)));
        this._pump();
      },
      (e) => this.destroy(mapError(e, 'open')),
    );
  }

  _read() {
    this.want = true;
    if (this.eof && !this.slots.length) return this._finish();
    if (!this.handle) { if (!this.opening) this._open(); return; }
    this._pump();
  }

  _issue(pos, len, atHead) {
    const slot = { pos, len, done: false, err: null, data: null };
    if (atHead) this.slots.unshift(slot); else this.slots.push(slot);
    const buf = Buffer.allocUnsafe(len);
    try {
      this.sftp.read(this.handle, buf, 0, len, pos, (e, nb, data) => {
        slot.done = true;
        slot.err = e || null;
        slot.data = e ? null : (nb ? data.slice(0, nb) : Buffer.alloc(0));
        this._drain();
      });
    } catch (e) {
      slot.done = true;
      slot.err = e;
      process.nextTick(() => this._drain());
    }
  }

  _pump() {
    if (this.destroyed || !this.handle) return;
    while (this.want && !this.eof && this.slots.length < this.depth) {
      let len = this.chunk;
      if (this.last !== undefined) {
        const left = this.last - this.pos + 1;
        if (left <= 0) { this.eof = true; break; }
        len = Math.min(len, left);
      }
      this._issue(this.pos, len, false);
      this.pos += len;
      if (this.last !== undefined && this.pos > this.last) this.eof = true;
    }
    if (this.eof && !this.slots.length) this._finish();
  }

  _drain() {
    if (this.destroyed) return;
    this.backend._touch();
    while (this.slots.length && this.slots[0].done) {
      const s = this.slots.shift();
      if (s.err) return this.destroy(mapError(s.err, 'read'));
      if (s.data.length === 0) {
        // EOF: drop everything after it.
        this.slots = [];
        this.eof = true;
        break;
      }
      if (s.data.length < s.len) this._issue(s.pos + s.data.length, s.len - s.data.length, true); // short read
      this.want = this.push(s.data);
      if (this.destroyed) return;
    }
    if (this.eof && !this.slots.length) return this._finish();
    this._pump();
  }

  _finish() {
    if (this.ended) return;
    this.ended = true;
    this._release();
    this.push(null);
  }

  _release() {
    if (this.handle) {
      const h = this.handle, sftp = this.sftp;
      this.handle = null;
      try { sftp.close(h, () => {}); } catch (e) { /* connection already gone */ }
    }
    if (this.counted) {
      this.counted = false;
      this.backend.active--;
      this.backend._touch();
    }
  }

  _destroy(e, cb) {
    this.slots = [];
    this._release();
    cb(e);
  }
}

module.exports = SFTPBackend;
