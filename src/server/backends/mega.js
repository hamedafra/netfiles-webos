'use strict';
// MEGA (mega.nz) backend on megajs. One logged-in megajs Storage per backend
// instance (keepalive off: no server-push channel). The decrypted node tree is
// loaded on demand, refreshed by list() when it is older than TREE_TTL_MS and
// patched locally after our own changes. After ~2 minutes without activity the
// tree and the HTTP sockets are dropped; the session (sid + master key) stays in
// memory so the next request only reloads the tree. An expired session is
// replaced by a fresh login transparently.
//
// megajs expects WHATWG fetch and Web Crypto; the TV's Node 12 has neither, so
// this file supplies a small fetch on top of http/https (which also lets every
// read stream abort its own requests) and a minimal globalThis.crypto shim.
const http = require('http');
const https = require('https');
const nodeCrypto = require('crypto');
const { URL } = require('url');
const { Readable, PassThrough } = require('stream');

// ---- Web Crypto shim for Node < 19 (megajs: getRandomValues, subtle.digest) --
(function installCryptoShim() {
  const G = typeof globalThis !== 'undefined' ? globalThis : global;
  if (G.crypto) return; // Node 19+ (or a host-provided implementation)
  G.crypto = {
    getRandomValues(arr) {
      nodeCrypto.randomFillSync(arr);
      return arr;
    },
    subtle: {
      digest(alg, data) {
        return new Promise((resolve) => {
          const name = String((alg && alg.name) || alg).replace('-', '').toLowerCase();
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer || data, data.byteOffset || 0, data.byteLength);
          const h = nodeCrypto.createHash(name).update(buf).digest();
          resolve(h.buffer.slice(h.byteOffset, h.byteOffset + h.length));
        });
      },
    },
  };
})();

const mega = require('megajs');

const IDLE_MS = 120000;
const TREE_TTL_MS = 15000; // list() reloads the tree when it is older than this
const MISS_RECHECK_MS = 60000; // a path miss reloads the tree when it is older than this
const AUTH_FAIL_CACHE_MS = 60000; // don't retry a rejected login for this long
const FETCH_TIMEOUT_MS = 60000; // socket inactivity
const FREE_SOCKET_MS = 4000; // idle keep-alive sockets are closed after this
const READ_CONNECTIONS = 4; // parallel HTTP range requests per read stream
const READ_RETRIES = 3;
const WRITE_CONNECTIONS = 4;
const WRITE_CHUNK = 1048576;
const MAX_BUFFERED_UPLOAD = 32 * 1048576; // uploads of unknown size are buffered up to this

function err(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

// megajs API errors are plain Errors whose message starts with "NAME (-n): ...".
function megaErr(e) {
  const m = /^(E[A-Z]+) \((-\d+)\)/.exec((e && e.message) || '');
  return m ? { name: m[1], num: Number(m[2]) } : null;
}

function mapError(e, what) {
  if (!e) return err('EIO', 'Unknown error');
  if (e.mapped) return e;
  const pre = what ? what + ': ' : '';
  const msg = e.message || String(e);
  const m = megaErr(e);
  if (m) {
    switch (m.num) {
      case -9: return err('ENOENT', pre + 'Not found on MEGA', { mapped: true });
      case -11: return err('EACCES', pre + 'Access denied by MEGA', { mapped: true });
      case -12: return err('EEXIST', pre + 'Already exists', { mapped: true });
      case -15: return err('EAUTH', 'MEGA session expired', { mapped: true, sessionExpired: true });
      case -16: return err('EACCES', 'This MEGA account is blocked', { mapped: true });
      case -17:
      case -24: return err('ENOSPC', pre + 'MEGA storage quota exceeded', { mapped: true });
      case -26: return err('EAUTH', 'MEGA asks for the two-step login code', { mapped: true, needCode: true });
      case -3:
      case -4:
      case -6:
      case -18:
      case -19: return err('EIO', pre + 'MEGA is busy or the transfer quota is used up, try again later (' + m.name + ')', { mapped: true });
      default: return err('EIO', pre + msg, { mapped: true });
    }
  }
  if (typeof e.code === 'string' && /^E[A-Z]+$/.test(e.code)) return e; // our own or a Node socket error
  if (e.code === 'EAI_AGAIN') return err('ENOTFOUND', pre + msg, { mapped: true });
  if (e.timeLimit !== undefined || /Bandwidth limit reached/.test(msg)) {
    const mins = Math.ceil((Number(e.timeLimit) || 0) / 60);
    return err('EIO', 'MEGA transfer quota exceeded' + (mins ? ', wait about ' + mins + ' min' : ''), { mapped: true });
  }
  if (/MAC verification failed/.test(msg)) return err('EIO', pre + 'MEGA data failed the integrity check', { mapped: true });
  return err('EIO', pre + msg, { mapped: true });
}

function loginError(e, hasCode) {
  const m = megaErr(e);
  const num = m ? m.num : 0;
  if (num === -26) {
    return hasCode
      ? err('EAUTH', 'The MEGA two-step login code was rejected or has expired; enter a new code', { needCode: true, mapped: true })
      : err('EAUTH', 'This MEGA account uses two-step login: enter the 6-digit code from the authenticator app', { needCode: true, mapped: true });
  }
  if (num === -9 || num === -2 || /invalid credentials/i.test((e && e.message) || '')) {
    return err('EAUTH', hasCode ? 'Wrong MEGA email, password or two-step code' : 'Wrong MEGA email or password', { mapped: true });
  }
  if (num === -13) return err('EAUTH', 'This MEGA account is not confirmed yet (open the link in the confirmation email)', { mapped: true });
  if (num === -16) return err('EACCES', 'This MEGA account is blocked', { mapped: true });
  if (num === -5 && hasCode) return err('EAUTH', 'The MEGA two-step login code was rejected; enter a new code', { needCode: true, mapped: true });
  return mapError(e, 'MEGA login');
}

function abortError() {
  const e = err('ECONNRESET', 'Request aborted');
  e.name = 'AbortError';
  return e;
}

// ---- paths and names -----------------------------------------------------------

function parts(p) {
  const s = String(p == null ? '' : p).replace(/\\/g, '/').split('/').filter((x) => x && x !== '.');
  if (s.indexOf('..') >= 0) throw err('EACCES', 'Invalid path');
  return s;
}

function rawName(node) {
  const n = node.name;
  if (typeof n !== 'string' || !n || n === '.' || n === '..') return '[' + (node.nodeId || 'node') + ']'; // undecryptable/odd name
  return n.replace(/\//g, '_');
}

function suffixed(name, i, isDir) {
  const dot = isDir ? -1 : name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) + ' (' + i + ')' + name.slice(dot) : name + ' (' + i + ')';
}

// Display names for a folder's children: MEGA allows the same name more than
// once, so later duplicates get " (2)", " (3)"... (before the extension). The
// oldest node keeps the plain name; resolution uses the very same map.
function nameMap(dir) {
  const kids = (dir.children || []).slice();
  kids.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0) || (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  const out = new Map();
  const dups = [];
  for (const k of kids) {
    const n = rawName(k);
    if (out.has(n)) dups.push([n, k]);
    else out.set(n, k);
  }
  for (const [n, k] of dups) {
    let i = 2;
    let c;
    do { c = suffixed(n, i++, !!k.directory); } while (out.has(c));
    out.set(c, k);
  }
  return out;
}

// Original modification time from the MEGA fingerprint attribute ("c"):
// base64url(16 bytes CRC + 1 length byte + little-endian seconds).
function fingerprintTime(c) {
  if (typeof c !== 'string' || c.length < 24) return 0;
  try {
    const b = Buffer.from(c.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const n = b[16];
    if (!(n >= 1 && n <= 8) || b.length < 17 + n) return 0;
    let t = 0;
    for (let i = n - 1; i >= 0; i--) t = t * 256 + b[17 + i];
    return t > 315532800 && t < 4102444800 ? t : 0; // 1980..2100
  } catch (e) {
    return 0;
  }
}

function mtimeOf(node) {
  const t = (node.attributes && fingerprintTime(node.attributes.c)) || node.timestamp || 0;
  return t * 1000;
}

function isInside(node, ancestor) {
  for (let n = node; n; n = n.parent) if (n === ancestor) return true;
  return false;
}

// The parts of a WHATWG fetch Response that megajs reads.
function makeResponse(url, res, buf) {
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusText: res.statusMessage || '',
    url: String(url),
    headers: {
      get(name) {
        const v = res.headers[String(name).toLowerCase()];
        return v == null ? null : Array.isArray(v) ? v.join(', ') : String(v);
      },
      has(name) { return res.headers[String(name).toLowerCase()] != null; },
    },
    arrayBuffer: () => Promise.resolve(buf.byteOffset === 0 && buf.length === buf.buffer.byteLength ? buf.buffer : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)),
    text: () => Promise.resolve(buf.toString('utf8')),
    json: () => new Promise((ok) => ok(JSON.parse(buf.toString('utf8')))),
    get body() { const s = new PassThrough(); s.end(buf); return s; },
  };
}

// ---- backend ----------------------------------------------------------------

class MegaBackend {
  constructor(cfg, hooks) {
    this.cfg = cfg || {};
    this.hooks = hooks || {};
    this.sess = null; // Promise<Storage>
    this.storage = null; // the resolved Storage of this.sess
    this.authFail = null; // { at, error }
    this.treeAt = 0; // when the node tree was (re)loaded; 0 = not loaded
    this.loading = null; // Promise of a running tree reload
    this.ver = 0; // bumped on every tree change (invalidates name maps)
    this.names = new WeakMap(); // folder node -> { ver, len, map }
    this.active = 0; // open streams / uploads keep the instance from idling out
    this.idleTimer = null;
    this.agents = null;
    this._fetchFn = (url, opts) => this._fetch(url, opts, null);
  }

  // ---- HTTP (WHATWG-fetch subset used by megajs) ------------------------------

  _agent(isHttps) {
    if (!this.agents) {
      // `timeout` closes idle keep-alive sockets before MEGA (or a middlebox) does.
      this.agents = {
        http: new http.Agent({ keepAlive: true, maxSockets: 32, timeout: FREE_SOCKET_MS }),
        https: new https.Agent({ keepAlive: true, maxSockets: 32, timeout: FREE_SOCKET_MS }),
      };
    }
    return isHttps ? this.agents.https : this.agents.http;
  }

  // Resolves once the whole body is in memory (megajs only uses json()/arrayBuffer()
  // with multi-connection transfers). `tracker` (a Set) collects abort handles.
  // A request that fails on a reused keep-alive socket before any response
  // arrives (the server closed it meanwhile) is retried once on a new socket.
  _fetch(url, opts, tracker) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(String(url)); } catch (e) { reject(e); return; }
      const isHttps = u.protocol === 'https:';
      const headers = {};
      const h = opts.headers || {};
      for (const k of Object.keys(h)) headers[k.toLowerCase()] = String(h[k]);
      let body = opts.body;
      if (typeof body === 'string') body = Buffer.from(body);
      else if (body && !Buffer.isBuffer(body)) body = Buffer.from(body);
      if (body) headers['content-length'] = String(body.length);
      let done = false;
      let aborted = false;
      let req;
      const handle = { abort: () => { aborted = true; if (req) req.destroy(abortError()); } };
      const finish = (e, r) => {
        if (done) return;
        done = true;
        if (tracker) tracker.delete(handle);
        if (e) reject(e); else resolve(r);
      };
      if (opts.signal) {
        if (opts.signal.aborted) { finish(abortError()); return; }
        if (opts.signal.addEventListener) opts.signal.addEventListener('abort', () => handle.abort());
      }
      if (tracker) tracker.add(handle);
      const attempt = (retried) => {
        let reused = false;
        let responded = false;
        try {
          req = (isHttps ? https : http).request({
            method: opts.method || 'GET',
            hostname: u.hostname,
            port: u.port || (isHttps ? 443 : 80),
            path: u.pathname + u.search,
            headers,
            agent: this._agent(isHttps),
          });
        } catch (e) {
          finish(e);
          return;
        }
        req.on('socket', (sock) => {
          reused = !!sock._nfUsed;
          sock._nfUsed = true;
        });
        req.setTimeout(FETCH_TIMEOUT_MS, () => req.destroy(err('ETIMEDOUT', 'MEGA did not answer in time')));
        req.on('error', (e) => {
          if (!responded && reused && !retried && !aborted && !done && /^(ECONNRESET|EPIPE|ECONNABORTED)$/.test(e.code || '')) return attempt(true);
          finish(e);
        });
        req.on('response', (res) => {
          responded = true;
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('error', (e) => finish(e));
          res.on('aborted', () => finish(err('ECONNRESET', 'Connection to MEGA lost')));
          res.on('close', () => { if (!res.complete) finish(err('ECONNRESET', 'Connection to MEGA lost')); });
          res.on('end', () => finish(null, makeResponse(url, res, Buffer.concat(chunks))));
        });
        req.end(body || undefined);
      };
      attempt(false);
    });
  }

  // ---- session and tree ---------------------------------------------------------

  _touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active > 0) return this._touch();
      this._idle();
    }, IDLE_MS);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  // Drop the cached tree and the sockets; keep the session.
  _idle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    this.treeAt = 0;
    this.ver++;
    const st = this.storage;
    if (st && !this.loading) { st.files = {}; st.root = null; st.trash = null; st.inbox = null; st.mounts = []; }
    const a = this.agents;
    this.agents = null;
    if (a) { a.http.destroy(); a.https.destroy(); }
  }

  _dropSession(st) {
    if (st && this.storage !== st) return;
    this.sess = null;
    this.storage = null;
    this.treeAt = 0;
    this.ver++;
  }

  _code() {
    const c = this.cfg.code != null ? this.cfg.code : this.cfg.secondFactorCode;
    return c == null ? '' : String(c).replace(/\s+/g, '');
  }

  async _login() {
    const email = String(this.cfg.email || this.cfg.user || '').trim();
    const password = this.cfg.password == null ? '' : String(this.cfg.password);
    if (!email || !password) throw err('EAUTH', 'MEGA email and password are required');
    const code = this._code();
    const storage = new mega.Storage({
      email,
      password,
      secondFactorCode: code || undefined,
      keepalive: false,
      autologin: false,
      autoload: false,
      fetch: this._fetchFn,
      userAgent: 'Netfiles',
      gateway: this.cfg.apiBase || undefined, // test-only override (mock API server)
    });
    try {
      await storage.login();
    } catch (e) {
      throw loginError(e, !!code);
    }
    storage.api.on('error', () => {}); // only the (unused) server-push channel emits these
    return storage;
  }

  _session() {
    this._touch();
    if (!this.sess) {
      const af = this.authFail;
      if (af && Date.now() - af.at < AUTH_FAIL_CACHE_MS) return Promise.reject(af.error);
      const p = this._login().then((st) => {
        if (this.sess === p) { this.storage = st; this.authFail = null; }
        return st;
      });
      this.sess = p;
      p.catch((e) => {
        if (this.sess === p) this.sess = null;
        if (e && e.code === 'EAUTH') this.authFail = { at: Date.now(), error: e };
      });
    }
    return this.sess;
  }

  async _reload(st) {
    st.api.removeAllListeners('sc'); // reload() adds one per call; keepalive is off anyway
    // megajs only imports nodes it hasn't seen: start from an empty map so
    // renames, moves and deletions made elsewhere show up.
    st.files = {};
    await st.reload(true);
    if (!st.root || st.files[st.root.nodeId] !== st.root) throw err('EIO', 'MEGA did not return the Cloud Drive');
    this.treeAt = Date.now();
    this.ver++;
  }

  _fresh(st, maxAge) {
    return !!(this.treeAt && st.root && Date.now() - this.treeAt <= maxAge);
  }

  // Logged-in storage whose tree is at most maxAge ms old.
  async _ready(maxAge) {
    for (;;) {
      const st = await this._session();
      if (this.loading) {
        try { await this.loading; } catch (e) { /* the caller of that reload got the error; retry below */ }
        if (this.storage === st && this._fresh(st, maxAge)) return st;
      }
      if (this.storage !== st) continue; // session replaced meanwhile
      if (this._fresh(st, maxAge)) return st;
      if (!this.loading) {
        const p = this._reload(st);
        this.loading = p;
        const clear = () => { if (this.loading === p) this.loading = null; };
        p.then(clear, clear);
      }
      await this.loading;
      return st;
    }
  }

  // Run fn(); on an expired session log in again and retry once.
  async _op(fn) {
    try {
      return await fn();
    } catch (e) {
      const m = mapError(e);
      if (!m.sessionExpired) throw m;
      this._dropSession(this.storage);
      try { return await fn(); } catch (e2) { throw mapError(e2); }
    }
  }

  _names(dir) {
    const len = dir.children ? dir.children.length : 0;
    const c = this.names.get(dir);
    if (c && c.ver === this.ver && c.len === len) return c.map;
    const map = nameMap(dir);
    this.names.set(dir, { ver: this.ver, len, map });
    return map;
  }

  _resolve(st, segs) {
    let node = st.root;
    for (const s of segs) {
      if (!node.directory) throw err('ENOENT', 'Not a folder: ' + s);
      node = this._names(node).get(s);
      if (!node) throw err('ENOENT', 'Not found: ' + s);
    }
    return node;
  }

  // Resolve a path; a miss on an older tree reloads it once.
  async _find(p, maxAge) {
    const segs = parts(p);
    let st = await this._ready(maxAge === undefined ? Infinity : maxAge);
    try {
      return { st, node: this._resolve(st, segs), segs };
    } catch (e) {
      if (e.code !== 'ENOENT' || Date.now() - this.treeAt < MISS_RECHECK_MS) throw e;
      st = await this._ready(0);
      return { st, node: this._resolve(st, segs), segs };
    }
  }

  // Parent folder node + new name for a path that is being created.
  async _parentOf(p) {
    const segs = parts(p);
    if (!segs.length) throw err('EACCES', 'Invalid path');
    const name = segs[segs.length - 1];
    const { st, node: dir } = await this._find('/' + segs.slice(0, -1).join('/'));
    if (!dir.directory) throw err('ENOENT', 'Not a folder');
    return { st, dir, name };
  }

  _reparent(st, node, target) {
    const old = node.parent;
    if (old && old.children) {
      const i = old.children.indexOf(node);
      if (i >= 0) old.children.splice(i, 1);
    }
    node.parent = target;
    if (target && target.children && target.children.indexOf(node) < 0) target.children.push(node);
    this.ver++;
  }

  async _toTrash(st, node) {
    if (!st.trash) throw err('EIO', 'MEGA Rubbish Bin not found');
    await node.moveTo(st.trash);
    this._reparent(st, node, st.trash);
  }

  // ---- contract ------------------------------------------------------------------

  async test() {
    const st = await this._session();
    return { account: st.email, server: 'MEGA', name: st.name || undefined };
  }

  async list(p) {
    return this._op(async () => {
      const { node } = await this._find(p, TREE_TTL_MS);
      if (!node.directory) throw err('ENOENT', 'Not a folder');
      const out = [];
      this._names(node).forEach((n, name) => {
        out.push({ name, isDirectory: !!n.directory, size: n.directory ? 0 : Number(n.size) || 0, mtime: mtimeOf(n), hidden: name.charAt(0) === '.' });
      });
      return out;
    });
  }

  async stat(p) {
    return this._op(async () => {
      const { node, segs } = await this._find(p);
      if (!segs.length) return { isDirectory: true, size: 0, mtime: (node.timestamp || 0) * 1000 };
      return { isDirectory: !!node.directory, size: node.directory ? 0 : Number(node.size) || 0, mtime: mtimeOf(node) };
    });
  }

  createReadStream(p, opts) {
    return new MegaReadStream(this, p, (opts && opts.start) || 0, opts && opts.end != null ? opts.end : undefined);
  }

  async readFile(p, max) {
    const st = await this.stat(p);
    if (st.isDirectory) throw err('EISDIR', 'Is a directory');
    if (st.size > max) throw err('EFBIG', 'File too large');
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      const s = this.createReadStream(p, { start: 0, end: max }); // one extra byte detects growth past max
      s.on('data', (d) => {
        total += d.length;
        if (total > max) { s.destroy(); reject(err('EFBIG', 'File too large')); return; }
        chunks.push(d);
      });
      s.on('end', () => resolve(Buffer.concat(chunks)));
      s.on('error', reject);
    });
  }

  async mkdir(p) {
    return this._op(async () => {
      if (!parts(p).length) throw err('EEXIST', 'Already exists');
      const { dir, name } = await this._parentOf(p);
      if (this._names(dir).has(name)) throw err('EEXIST', 'Already exists');
      try { await dir.mkdir(name); } catch (e) { throw mapError(e, 'mkdir'); }
      this.ver++;
    });
  }

  async rename(from, to) {
    return this._op(async () => {
      const { st, node, segs } = await this._find(from);
      if (!segs.length) throw err('EACCES', 'Cannot rename the root');
      const { dir, name } = await this._parentOf(to);
      if (node.directory && isInside(dir, node)) throw err('EINVAL', 'Cannot move a folder into itself');
      const existing = this._names(dir).get(name);
      if (existing === node) return; // same path
      if (existing) throw err('EEXIST', 'Target already exists');
      const oldName = node.name;
      if (oldName !== name) {
        if (!node.attributes) throw err('EACCES', 'Cannot rename this item (its name could not be decrypted)');
        try {
          await node.rename(name);
        } catch (e) {
          node.attributes.n = oldName; // megajs applies the new name locally even on failure
          node.parseAttributes(node.attributes);
          throw mapError(e, 'rename');
        }
        this.ver++;
      }
      if (node.parent !== dir) {
        try {
          await node.moveTo(dir);
        } catch (e) {
          if (oldName !== name) node.rename(oldName).catch(() => {});
          throw mapError(e, 'move');
        }
        this._reparent(st, node, dir);
      }
    });
  }

  canRename(from, to) {
    try {
      return parts(from).length > 0 && parts(to).length > 0;
    } catch (e) {
      return false;
    }
  }

  // Moves to the MEGA Rubbish Bin (recoverable there), never deletes permanently.
  async remove(p) {
    return this._op(async () => {
      const { st, node, segs } = await this._find(p);
      if (!segs.length) throw err('EACCES', 'Cannot delete the root');
      try { await this._toTrash(st, node); } catch (e) { throw mapError(e, 'delete'); }
    });
  }

  async openWrite(p, overwrite, size) {
    const { st, dir, name } = await this._op(() => this._parentOf(p));
    const existing = this._names(dir).get(name);
    if (existing && existing.directory) throw err('EEXIST', 'A folder with this name exists');
    if (existing && !overwrite) throw err('EEXIST', 'File exists');
    const known = typeof size === 'number' && size >= 0 && isFinite(size);
    const backend = this;
    let up = known ? new MegaUpload(this, dir, name, size) : null;
    let buffered = known ? null : [];
    let bufLen = 0;
    let written = 0;
    let closed = false;
    this.active++;
    const release = () => {
      if (closed) return;
      closed = true;
      backend.active--;
      backend._touch();
    };
    return {
      chunkSize: () => WRITE_CHUNK,
      async write(offset, buf) {
        if (closed) throw err('EIO', 'Upload already closed');
        if (offset !== written) throw err('EINVAL', 'Writes must be sequential');
        backend._touch();
        if (!buf.length) return;
        if (buffered) {
          if (bufLen + buf.length > MAX_BUFFERED_UPLOAD) {
            buffered = null;
            release();
            throw err('EFBIG', 'MEGA needs the file size before uploading; files of unknown size are limited to ' + (MAX_BUFFERED_UPLOAD / 1048576) + ' MB');
          }
          buffered.push(Buffer.from(buf));
          bufLen += buf.length;
          written += buf.length;
          return;
        }
        if (written + buf.length > size) throw err('EINVAL', 'More data than the declared size');
        written += buf.length;
        try {
          await up.write(buf);
        } catch (e) {
          up.abort();
          release();
          throw e;
        }
      },
      async close() {
        if (closed) return;
        try {
          if (buffered) {
            up = new MegaUpload(backend, dir, name, bufLen);
            if (bufLen) await up.write(Buffer.concat(buffered));
            buffered = null;
          } else if (written < size) {
            // Caller gave up (cancelled/failed copy): nothing was created on MEGA.
            up.abort();
            return;
          }
          await up.finish();
          backend.ver++;
          if (existing) {
            try { await backend._toTrash(st, existing); } catch (e) { /* new copy is there; old one stays */ }
          }
        } catch (e) {
          if (up) up.abort();
          throw mapError(e, 'upload');
        } finally {
          release();
        }
      },
    };
  }

  async space() {
    const st = await this._op(() => this._session());
    try {
      const info = await st.getAccountInfo();
      const total = Number(info.spaceTotal) || 0;
      const used = Number(info.spaceUsed) || 0;
      if (!total) return null;
      return { total, free: Math.max(0, total - used), used };
    } catch (e) {
      const m = mapError(e);
      if (m.sessionExpired) this._dropSession(st);
      return null;
    }
  }

  async close() {
    if (this.active > 0) return; // keep transfers alive; the idle timer cleans up later
    this._idle();
  }
}

// One upload through megajs MutableFile.upload (needs the size up front).
// A per-upload view of the folder node routes megajs's HTTP calls through a
// tracker so abort() can cancel them.
class MegaUpload {
  constructor(backend, dir, name, size) {
    this.backend = backend;
    this.reqs = new Set();
    this.error = null;
    this.aborted = false;
    this.waiter = null;
    this.file = null;
    this.size = size;
    const view = Object.create(dir);
    view.api = {
      request: (json, cb) => dir.api.request(json, cb),
      fetch: (url, opts) => backend._fetch(url, opts, this.reqs),
    };
    this.done = new Promise((resolve, reject) => { this._resolve = resolve; this._reject = reject; });
    this.done.catch(() => {});
    try {
      this.stream = view.upload({
        name,
        size,
        maxConnections: WRITE_CONNECTIONS,
        handleRetries: (tries, e, cb) => (this.aborted || tries > 3 ? cb(e) : setTimeout(cb, 500 * Math.pow(2, tries))),
      });
    } catch (e) {
      throw mapError(e, 'upload');
    }
    this.stream.on('error', (e) => this._fail(e));
    this.stream.on('complete', (file) => { this.file = file; this._resolve(file); });
  }

  _fail(e) {
    if (this.error) return;
    this.error = mapError(e, 'upload');
    if (this.error.sessionExpired) this.backend._dropSession(this.backend.storage);
    this._reject(this.error);
    const w = this.waiter;
    this.waiter = null;
    if (w) w.reject(this.error);
  }

  // Resolves when megajs wants more data (back-pressure), rejects if the upload failed.
  write(buf) {
    if (this.error) return Promise.reject(this.error);
    // megajs encrypts chunks IN PLACE: hand it a copy, never the caller's buffer.
    if (this.stream.write(Buffer.from(buf))) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.stream.once('drain', () => {
        const w = this.waiter;
        this.waiter = null;
        if (w) w.resolve();
      });
    });
  }

  finish() {
    if (this.error) return Promise.reject(this.error);
    if (this.size > 0) this.stream.end(); // megajs ends zero-byte uploads itself
    return this.done;
  }

  abort() {
    if (this.aborted || this.file) return;
    this.aborted = true;
    this._fail(err('ECANCELED', 'Upload cancelled'));
    for (const r of Array.from(this.reqs)) r.abort();
    this.reqs.clear();
    try { this.stream.destroy(); } catch (e) { /* ignore */ }
  }
}

// Range reader on megajs File.download. megajs semantics (1.3.10):
//  - `start`/`end` are byte offsets, `end` INCLUSIVE (chunks are fetched as
//    "<url>/<from>-<to>"); `end: 0` is treated as "to EOF" (`options.end || null`).
//  - a start that isn't a multiple of 16 is decrypted from the AES block before
//    and trimmed with stream-skip; we align it ourselves and trim here so the
//    stream we destroy is the decrypting stream itself.
//  - passing `end` disables the (slow, JS-side) MAC check, which is useless for
//    ranges anyway.
//  - with maxConnections > 1 it fetches whole chunks in parallel, in order, and
//    honours back-pressure; destroy() stops new chunk requests ('close' sets its
//    `stopped` flag) and we abort the in-flight ones through our fetch.
class MegaReadStream extends Readable {
  constructor(backend, p, start, end) {
    super({ highWaterMark: 1048576 });
    this.b = backend;
    this.p = p;
    this.pos = Math.max(0, Number(start) || 0);
    this.last = end; // inclusive, undefined = EOF
    this.started = false;
    this.inner = null;
    this.reqs = new Set();
    this.left = 0;
    this.skip = 0;
    this.counted = false;
    this.finished = false;
    this.released = false;
  }

  _read() {
    if (this.inner) {
      if (this.inner.isPaused()) this.inner.resume();
      return;
    }
    if (this.started) return;
    this.started = true;
    const b = this.b;
    b._op(() => b._find(this.p)).then(({ node }) => this._begin(node), (e) => this.destroy(mapError(e)));
  }

  _begin(node) {
    if (this.destroyed) return;
    if (node.directory) return this.destroy(err('EISDIR', 'Is a directory'));
    const size = Number(node.size) || 0;
    const last = this.last === undefined ? size - 1 : Math.min(this.last, size - 1);
    if (this.pos >= size || last < this.pos) return this._finish();
    this.left = last - this.pos + 1;
    const aligned = this.pos - (this.pos % 16);
    this.skip = this.pos - aligned;
    const b = this.b;
    const view = Object.create(node);
    view.api = {
      request: (json, cb) => node.api.request(json, cb),
      fetch: (url, opts) => b._fetch(url, opts, this.reqs),
    };
    let inner;
    try {
      inner = view.download({
        start: aligned,
        end: last === 0 ? Math.min(size - 1, 15) : last, // 0 would mean "whole file" to megajs
        maxConnections: READ_CONNECTIONS,
        initialChunkSize: 256 * 1024,
        chunkSizeIncrement: 256 * 1024,
        maxChunkSize: 1024 * 1024,
        forceHttps: !!b.cfg.https,
        handleRetries: (tries, e, cb) => (this.released || tries > READ_RETRIES ? cb(e) : setTimeout(cb, 500 * Math.pow(2, tries))),
      });
    } catch (e) {
      return this.destroy(mapError(e, 'download'));
    }
    this.inner = inner;
    b.active++;
    this.counted = true;
    inner.on('error', (e) => {
      if (this.released) return;
      const m = mapError(e, 'download');
      if (m.sessionExpired) b._dropSession(b.storage);
      this.destroy(m);
    });
    inner.on('data', (d) => this._data(d));
    inner.on('end', () => {
      if (this.released) return;
      if (this.left > 0) this.destroy(err('ECONNRESET', 'MEGA download ended early'));
      else this._finish();
    });
  }

  _data(d) {
    if (this.released) return;
    this.b._touch();
    if (this.skip) {
      if (d.length <= this.skip) { this.skip -= d.length; return; }
      d = d.slice(this.skip);
      this.skip = 0;
    }
    if (d.length >= this.left) {
      const tail = d.slice(0, this.left);
      this.left = 0;
      this.push(tail);
      this._finish();
      return;
    }
    this.left -= d.length;
    if (!this.push(d) && this.inner) this.inner.pause();
  }

  _finish() {
    if (this.finished) return;
    this.finished = true;
    this._release();
    this.push(null);
  }

  _release() {
    if (this.released) return;
    this.released = true;
    for (const r of Array.from(this.reqs)) r.abort();
    this.reqs.clear();
    const inner = this.inner;
    if (inner) {
      inner.removeAllListeners('data');
      inner.on('error', () => {});
      try { inner.destroy(); } catch (e) { /* ignore */ }
    }
    if (this.counted) {
      this.counted = false;
      this.b.active--;
      this.b._touch();
    }
  }

  _destroy(e, cb) {
    this._release();
    cb(e);
  }
}

module.exports = MegaBackend;
