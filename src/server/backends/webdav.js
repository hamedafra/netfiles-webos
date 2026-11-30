'use strict';
// WebDAV backend (NAS boxes, Nextcloud/ownCloud, Apache mod_dav, nginx, rclone, ...).
// Generic "/a/b.mkv" paths are mapped under the base URL; Basic and Digest auth.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { Readable } = require('stream');
const { URL } = require('url');

const TIMEOUT = 60000; // waiting for response headers
const IDLE = 120000; // idle keep-alive sockets are dropped after this

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function statusError(status, what) {
  const msg = (what ? what + ': ' : '') + 'HTTP ' + status;
  if (status === 401) return err('EAUTH', 'Wrong user name or password (' + msg + ')');
  if (status === 403) return err('EACCES', 'Permission denied (' + msg + ')');
  if (status === 404 || status === 410 || status === 409) return err('ENOENT', 'Not found (' + msg + ')');
  if (status === 412) return err('EEXIST', 'Already exists (' + msg + ')');
  if (status === 423) return err('EACCES', 'Locked (' + msg + ')');
  if (status === 507) return err('EIO', 'Insufficient storage on server (' + msg + ')');
  if (status === 408 || status === 504) return err('ETIMEDOUT', 'Timed out (' + msg + ')');
  return err('EIO', msg);
}

// ---- tiny namespace-agnostic XML parser (enough for multistatus responses) ----
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch (x) { return m; }
    }
    return ENT[e] !== undefined ? ENT[e] : m;
  });
}
function parseXml(src) {
  const root = { name: '#root', children: [], text: '' };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      const local = m[2].replace(/^.*:/, '').toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === local) { stack.length = i; break; }
      }
    } else if (m[3] !== undefined) {
      const node = { name: m[3].replace(/^.*:/, '').toLowerCase(), children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] !== undefined) top.text += decodeEntities(m[6]);
  }
  return root;
}
function findAll(node, name, out) {
  out = out || [];
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    else findAll(c, name, out);
  }
  return out;
}
function child(node, name) {
  if (!node) return null;
  for (const c of node.children) if (c.name === name) return c;
  return null;
}
function textOf(node) {
  if (!node) return '';
  let t = node.text;
  for (const c of node.children) t += textOf(c);
  return t.trim();
}

// ---- paths ----
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) {
    // Not valid UTF-8 percent-encoding: decode byte-wise as latin1 instead of failing.
    return s.replace(/%([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
  }
}
function segsOf(p) {
  return String(p || '').split('/').filter((s) => s && s !== '.');
}
function encSeg(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
// href (absolute URL or path, percent-encoded) -> decoded path without trailing slash
function hrefPath(href) {
  let h = String(href || '').trim();
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(h);
  if (m) h = h.slice(m[0].length) || '/';
  h = h.replace(/[?#].*$/, '');
  return '/' + h.split('/').filter(Boolean).map(safeDecode).join('/');
}

// ---- Digest auth ----
function parseChallenges(res) {
  const out = [];
  const raw = res.rawHeaders || [];
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'www-authenticate') out.push(raw[i + 1]);
  }
  return out;
}
function digestParams(header) {
  const p = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  let m;
  while ((m = re.exec(header))) p[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
  return p;
}

class WebDAVBackend {
  constructor(cfg) {
    this.cfg = cfg || {};
    let raw = String(this.cfg.url || '').trim();
    if (!raw) {
      const secure = !!this.cfg.secure || +this.cfg.port === 443;
      raw = (secure ? 'https' : 'http') + '://' + (/:/.test(this.cfg.host) && !/^\[/.test(this.cfg.host) ? '[' + this.cfg.host + ']' : this.cfg.host || 'localhost') +
        (this.cfg.port ? ':' + this.cfg.port : '') + '/';
    } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      raw = (this.cfg.secure ? 'https' : 'http') + '://' + raw;
    }
    if (/^webdavs?:|^davs?:/i.test(raw)) raw = raw.replace(/^(?:webdav|dav)(s?):/i, (m, s) => (s ? 'https:' : 'http:'));
    const u = new URL(raw);
    this.secure = u.protocol === 'https:';
    this.hostname = u.hostname.replace(/^\[|\]$/g, '');
    this.port = +u.port || (this.secure ? 443 : 80);
    this.origin = u.protocol + '//' + u.host;
    // Credentials from cfg, else from https://user:pass@host/ in the url.
    const urlUser = safeDecode(u.username || '');
    this.user = this.cfg.user ? String(this.cfg.user) : urlUser;
    this.password = this.cfg.user || this.cfg.password ? String(this.cfg.password || '') : safeDecode(u.password || '');
    // Base folder = url path, plus cfg.path (optional base folder below it); kept decoded.
    this.baseSegs = (this.cfg.url ? u.pathname.split('/').filter(Boolean).map(safeDecode) : []).concat(segsOf(this.cfg.path));
    this.insecure = this.cfg.insecure !== false;
    this.digest = null; // { realm, nonce, opaque, qop, algorithm, nc }
    this.authKind = this.user ? 'basic' : 'none';
    this.agent = null;
  }

  _agent() {
    if (!this.agent) {
      const opts = { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 16, maxFreeSockets: 4, timeout: IDLE };
      this.agent = this.secure ? new https.Agent(Object.assign({ rejectUnauthorized: !this.insecure }, opts)) : new http.Agent(opts);
    }
    return this.agent;
  }

  // generic path -> encoded request path
  href(p, dir) {
    const segs = this.baseSegs.concat(segsOf(p));
    return '/' + segs.map(encSeg).join('/') + (dir && segs.length ? '/' : '');
  }

  _authHeader(method, path) {
    if (this.authKind === 'basic') return 'Basic ' + Buffer.from(this.user + ':' + this.password, 'utf8').toString('base64');
    if (this.authKind !== 'digest' || !this.digest) return null;
    const d = this.digest;
    const alg = (d.algorithm || 'MD5').toUpperCase();
    const hname = /SHA-?256/.test(alg) ? 'sha256' : /SHA-?512-?256/.test(alg) ? 'sha512-256' : 'md5';
    const H = (s) => crypto.createHash(hname).update(s, 'utf8').digest('hex');
    const cnonce = crypto.randomBytes(8).toString('hex');
    const nc = ('0000000' + (++d.nc).toString(16)).slice(-8);
    let ha1 = H(this.user + ':' + d.realm + ':' + this.password);
    if (/-SESS$/.test(alg)) ha1 = H(ha1 + ':' + d.nonce + ':' + cnonce);
    const ha2 = H(method + ':' + path);
    const qop = d.qop ? (d.qop.split(/\s*,\s*/).indexOf('auth') >= 0 ? 'auth' : null) : null;
    const response = qop ? H(ha1 + ':' + d.nonce + ':' + nc + ':' + cnonce + ':' + qop + ':' + ha2) : H(ha1 + ':' + d.nonce + ':' + ha2);
    const q = (s) => '"' + String(s).replace(/(["\\])/g, '\\$1') + '"';
    let h = 'Digest username=' + q(this.user) + ', realm=' + q(d.realm) + ', nonce=' + q(d.nonce) + ', uri=' + q(path) +
      ', response=' + q(response);
    if (d.algorithm) h += ', algorithm=' + d.algorithm;
    if (d.opaque !== undefined) h += ', opaque=' + q(d.opaque);
    if (qop) h += ', qop=' + qop + ', nc=' + nc + ', cnonce=' + q(cnonce);
    return h;
  }

  // On 401: switch to Digest if offered (or nonce went stale). Returns true when a retry makes sense.
  _handle401(res) {
    if (!this.user) return false;
    const ch = parseChallenges(res);
    const dig = ch.find((c) => /^\s*digest\s/i.test(c));
    if (dig) {
      const p = digestParams(dig.replace(/^\s*digest\s+/i, ''));
      const wasDigest = this.authKind === 'digest';
      const stale = String(p.stale).toLowerCase() === 'true';
      this.digest = { realm: p.realm || '', nonce: p.nonce || '', opaque: p.opaque, qop: p.qop, algorithm: p.algorithm, nc: 0 };
      this.authKind = 'digest';
      return !wasDigest || stale;
    }
    if (this.authKind !== 'basic' && ch.some((c) => /^\s*basic/i.test(c))) {
      this.authKind = 'basic';
      return true;
    }
    return false;
  }

  _raw(method, path, headers, body) {
    return new Promise((resolve, reject) => {
      const h = Object.assign({}, headers);
      const auth = this._authHeader(method, path);
      if (auth) h.Authorization = auth;
      if (body !== undefined && body !== null) h['Content-Length'] = Buffer.byteLength(body);
      else if (method !== 'GET' && method !== 'HEAD') h['Content-Length'] = 0; // no chunked empty body (nginx MKCOL → 415)
      const mod = this.secure ? https : http;
      const req = mod.request({ host: this.hostname, port: this.port, path, method, headers: h, agent: this._agent(), servername: this.secure && !/^[\d.]+$|:/.test(this.hostname) ? this.hostname : undefined });
      const timer = setTimeout(() => { req.destroy(err('ETIMEDOUT', 'WebDAV server did not answer')); }, TIMEOUT);
      req.on('response', (res) => { clearTimeout(timer); resolve({ req, res }); });
      req.on('error', (e) => { clearTimeout(timer); reject(e); });
      req.end(body);
    });
  }

  // Request with auth negotiation and redirects; resolves { status, headers, body, path, res? }.
  async request(method, path, opts) {
    opts = opts || {};
    let redirects = 0;
    let authTries = 0;
    let retried = false;
    for (;;) {
      let req, res;
      try {
        ({ req, res } = await this._raw(method, path, opts.headers, opts.body));
      } catch (e) {
        // A keep-alive socket the server had already closed: reconnect once.
        if (!retried && (e.code === 'ECONNRESET' || e.code === 'EPIPE')) { retried = true; continue; }
        throw e;
      }
      if (res.statusCode === 401 && authTries < 2 && this._handle401(res)) {
        authTries++;
        res.resume();
        continue;
      }
      if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location && redirects < 4) {
        res.resume();
        const loc = new URL(res.headers.location, this.origin + path);
        if (loc.protocol + '//' + loc.host !== this.origin) throw err('EIO', 'Redirected to another server: ' + loc.href);
        path = loc.pathname + loc.search;
        redirects++;
        continue;
      }
      if (opts.stream) return { status: res.statusCode, headers: res.headers, res, req, path };
      const parts = [];
      await new Promise((resolve, reject) => {
        res.on('data', (d) => parts.push(d));
        res.on('end', resolve);
        res.on('error', reject);
        res.on('aborted', () => reject(err('ECONNRESET', 'Connection closed by server')));
      });
      return { status: res.statusCode, headers: res.headers, body: Buffer.concat(parts), path };
    }
  }

  async propfind(path, depth, props) {
    const body = '<?xml version="1.0" encoding="utf-8"?>\n<D:propfind xmlns:D="DAV:"><D:prop>' +
      props.map((p) => '<D:' + p + '/>').join('') + '</D:prop></D:propfind>';
    const r = await this.request('PROPFIND', path, { headers: { Depth: String(depth), 'Content-Type': 'application/xml; charset=utf-8' }, body });
    if (r.status !== 207) {
      if (r.status === 405 || r.status === 501 || (r.status >= 200 && r.status < 300)) throw err('EIO', 'Not a WebDAV folder (PROPFIND: HTTP ' + r.status + ')');
      throw statusError(r.status, 'PROPFIND');
    }
    const doc = parseXml(r.body.toString('utf8'));
    const items = findAll(doc, 'response').map((resp) => {
      const path2 = hrefPath(textOf(child(resp, 'href')));
      const props2 = {};
      let st = textOf(child(resp, 'status'));
      for (const ps of findAll(resp, 'propstat')) {
        const s = textOf(child(ps, 'status'));
        if (s && !/\s2\d\d(\s|$)/.test(s)) continue;
        const prop = child(ps, 'prop');
        if (prop) for (const c of prop.children) props2[c.name] = c;
      }
      if (st && !/\s2\d\d(\s|$)/.test(st)) st = 'bad';
      return { path: path2, props: props2, bad: st === 'bad' };
    });
    return { items: items.filter((i) => !i.bad), path: r.path, headers: r.headers };
  }

  static entry(it) {
    const rt = it.props.resourcetype;
    const isDirectory = !!(rt && child(rt, 'collection'));
    const size = isDirectory ? 0 : parseInt(textOf(it.props.getcontentlength), 10) || 0;
    const mtime = Date.parse(textOf(it.props.getlastmodified)) || 0;
    return { isDirectory, size, mtime };
  }

  async test() {
    const r = await this.propfind(this.href('/', true), 0, ['resourcetype']);
    if (!r.items.length) throw err('EIO', 'Empty PROPFIND answer');
    return { server: r.headers.server || 'WebDAV', dav: r.headers.dav, url: this.origin + this.href('/', true), auth: this.authKind, tls: this.secure };
  }

  async list(p) {
    const r = await this.propfind(this.href(p, true), 1, ['resourcetype', 'getcontentlength', 'getlastmodified']);
    const self = hrefPath(r.path);
    const norm = (s) => s.replace(/\/+$/, '');
    let items = r.items;
    let selfIdx = items.findIndex((i) => norm(i.path) === norm(self));
    if (selfIdx < 0) selfIdx = items.findIndex((i) => norm(i.path).toLowerCase() === norm(self).toLowerCase());
    if (selfIdx < 0 && items.length) {
      // Proxy rewrote the base: the folder itself is the collection that prefixes every other entry.
      const first = norm(items[0].path);
      if (WebDAVBackend.entry(items[0]).isDirectory && items.every((i, k) => k === 0 || i.path.indexOf(first + '/') === 0)) selfIdx = 0;
    }
    items = items.filter((i, k) => k !== selfIdx);
    const seen = new Set();
    const out = [];
    for (const it of items) {
      const name = it.path.split('/').filter(Boolean).pop();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(Object.assign({ name, hidden: name[0] === '.' }, WebDAVBackend.entry(it)));
    }
    return out;
  }

  async stat(p) {
    if (!segsOf(p).length) return { isDirectory: true, size: 0, mtime: 0 };
    const r = await this.propfind(this.href(p, false), 0, ['resourcetype', 'getcontentlength', 'getlastmodified']);
    if (!r.items.length) throw err('ENOENT', 'Not found');
    return WebDAVBackend.entry(r.items[0]);
  }

  createReadStream(p, opts) {
    opts = opts || {};
    const start = Math.max(0, +opts.start || 0);
    const end = opts.end !== undefined && opts.end !== null ? +opts.end : undefined;
    let res = null, req = null, skip = 0, ignoredRange = false, remaining = end !== undefined ? end - start + 1 : Infinity, done = false;
    const out = new Readable({
      read() { if (res) res.resume(); },
      destroy(e, cb) { done = true; if (req) req.destroy(); cb(e); },
    });
    if (remaining <= 0) { out.push(null); return out; }
    const headers = {};
    if (start > 0 || end !== undefined) headers.Range = 'bytes=' + start + '-' + (end !== undefined ? end : '');
    this.request('GET', this.href(p, false), { headers, stream: true }).then((r) => {
      req = r.req; res = r.res;
      if (done) { req.destroy(); return; }
      if (r.status === 416) { res.resume(); out.push(null); return; }
      if (r.status !== 200 && r.status !== 206) { res.resume(); out.destroy(statusError(r.status, 'GET')); return; }
      if (r.status === 200 && headers.Range) { skip = start; ignoredRange = true; } // server ignored Range
      res.on('data', (d) => {
        if (done) return;
        if (skip) {
          if (d.length <= skip) { skip -= d.length; return; }
          d = d.slice(skip);
          skip = 0;
        }
        if (d.length >= remaining) {
          d = d.slice(0, remaining);
          remaining = 0;
          done = true;
          out.push(d);
          out.push(null);
          if (ignoredRange) req.destroy(); // stop downloading the rest of the file
          else res.resume();
          return;
        }
        remaining -= d.length;
        if (!out.push(d)) res.pause();
      });
      res.on('end', () => {
        if (done) return;
        done = true;
        out.push(null); // end past EOF is clamped, like fs.createReadStream
      });
      res.on('aborted', () => { if (!done) { done = true; out.destroy(err('ECONNRESET', 'Connection closed by server')); } });
      res.on('close', () => { if (!done && !res.complete) { done = true; out.destroy(err('ECONNRESET', 'Connection closed by server')); } });
      res.on('error', (e) => { if (!done) { done = true; out.destroy(e); } });
    }, (e) => { if (!done) { done = true; out.destroy(e); } });
    return out;
  }

  async readFile(p, max) {
    const r = await this.request('GET', this.href(p, false), { stream: true });
    if (r.status !== 200) { r.res.resume(); throw statusError(r.status, 'GET'); }
    if (+r.headers['content-length'] > max) { r.req.destroy(); throw err('EFBIG', 'File too large'); }
    return new Promise((resolve, reject) => {
      const parts = [];
      let len = 0;
      r.res.on('data', (d) => {
        len += d.length;
        if (len > max) { r.req.destroy(); reject(err('EFBIG', 'File too large')); return; }
        parts.push(d);
      });
      r.res.on('end', () => resolve(Buffer.concat(parts)));
      r.res.on('aborted', () => reject(err('ECONNRESET', 'Connection closed by server')));
      r.res.on('error', reject);
    });
  }

  async mkdir(p) {
    if (!segsOf(p).length) throw err('EEXIST', 'Root exists');
    const r = await this.request('MKCOL', this.href(p, true));
    if (r.status === 201 || r.status === 200 || r.status === 204) return;
    if (r.status === 405) throw err('EEXIST', 'Already exists');
    throw statusError(r.status, 'MKCOL');
  }

  async rename(from, to) {
    if (!segsOf(from).length || !segsOf(to).length) throw err('EPERM', 'Cannot rename the root');
    const move = (dir) => this.request('MOVE', this.href(from, dir), { headers: { Destination: this.origin + this.href(to, dir), Overwrite: 'F' } });
    let r = await move(false);
    // nginx's WebDAV wants folders with a trailing slash on both URLs (400 "is collection" otherwise).
    if (r.status === 400 || r.status === 409) {
      const r2 = await move(true);
      if (r2.status < 300 || r2.status === 412) r = r2;
    }
    if (r.status === 201 || r.status === 204 || r.status === 200) return;
    if (r.status === 412) throw err('EEXIST', 'Target already exists');
    if (r.status === 207) throw err('EIO', 'Move partly failed');
    throw statusError(r.status, 'MOVE');
  }

  canRename(from, to) {
    return segsOf(from).length > 0 && segsOf(to).length > 0;
  }

  async remove(p) {
    if (!segsOf(p).length) throw err('EPERM', 'Cannot delete the root');
    let r = await this.request('DELETE', this.href(p, false));
    // nginx's WebDAV deletes a folder only through its URL with a trailing slash (409 otherwise).
    if (r.status === 400 || r.status === 409) {
      const r2 = await this.request('DELETE', this.href(p, true));
      if (r2.status < 300) r = r2;
    }
    if (r.status === 200 || r.status === 204 || r.status === 202) return;
    if (r.status === 207) throw err('EACCES', 'Some items could not be deleted');
    throw statusError(r.status, 'DELETE');
  }

  async openWrite(p, overwrite, size) {
    if (!segsOf(p).length) throw err('EPERM', 'Invalid path');
    const path = this.href(p, false);
    // Existence check (also settles Basic/Digest before the body, which can't be replayed).
    let exists = false;
    try {
      const st = await this.stat(p);
      exists = true;
      if (st.isDirectory) throw err('EISDIR', 'Is a folder');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (exists && !overwrite) throw err('EEXIST', 'Already exists');
    const self = this;
    const known = typeof size === 'number' && size >= 0;
    let req = null, response = null, failure = null, written = 0, closed = false;
    const start = (len) => {
      const headers = { 'Content-Type': 'application/octet-stream' };
      if (len !== undefined) headers['Content-Length'] = len;
      else headers['Transfer-Encoding'] = 'chunked';
      if (!overwrite) headers['If-None-Match'] = '*';
      const auth = self._authHeader('PUT', path);
      if (auth) headers.Authorization = auth;
      const mod = self.secure ? https : http;
      req = mod.request({ host: self.hostname, port: self.port, path, method: 'PUT', headers, agent: self._agent(), servername: self.secure && !/^[\d.]+$|:/.test(self.hostname) ? self.hostname : undefined });
      response = new Promise((resolve) => {
        req.on('response', (res) => {
          const parts = [];
          res.on('data', (d) => parts.push(d));
          res.on('end', () => resolve({ status: res.statusCode, res, body: Buffer.concat(parts) }));
          res.on('aborted', () => resolve({ error: err('ECONNRESET', 'Connection closed by server') }));
          if (res.statusCode >= 300) failure = failure || self._putError(res.statusCode, res);
        });
        req.on('error', (e) => { failure = failure || e; resolve({ error: e }); });
      });
    };
    const waitDrain = () => new Promise((resolve) => {
      const evs = ['drain', 'error', 'response', 'close'];
      const done = () => { evs.forEach((ev) => req.removeListener(ev, done)); resolve(); };
      evs.forEach((ev) => req.on(ev, done));
    });
    return {
      chunkSize: () => 1048576,
      async write(offset, buf) {
        if (closed) throw err('EIO', 'Write after close');
        if (offset !== written) throw err('EIO', 'Non-sequential write');
        if (!req) start(known ? size : undefined);
        if (failure) throw failure;
        written += buf.length;
        if (!req.write(buf)) await waitDrain();
        if (failure) throw failure;
      },
      async close() {
        if (closed) return;
        closed = true;
        if (known && written !== size) {
          // Incomplete (cancelled/failed copy): abort so no partial file is committed.
          if (req) req.destroy();
          return;
        }
        if (!req) start(known ? size : 0);
        req.end();
        const r = await response;
        if (r.error) throw failure && failure !== r.error ? failure : r.error;
        if (r.status >= 200 && r.status < 300) return;
        throw self._putError(r.status, r.res);
      },
    };
  }

  _putError(status) {
    if (status === 412) return err('EEXIST', 'Already exists');
    if (status === 401) return err('EAUTH', 'Authentication failed during upload');
    if (status === 413) return err('EFBIG', 'File too large for the server');
    return statusError(status, 'PUT');
  }

  async space(p) {
    try {
      const r = await this.propfind(this.href(p, true), 0, ['quota-available-bytes', 'quota-used-bytes']);
      const it = r.items[0];
      if (!it || !it.props['quota-available-bytes']) return null;
      const free = parseInt(textOf(it.props['quota-available-bytes']), 10);
      const used = parseInt(textOf(it.props['quota-used-bytes']), 10) || 0;
      if (!(free >= 0)) return null; // Nextcloud: -3 = unlimited/unknown
      return { total: free + used, free };
    } catch (e) {
      return null;
    }
  }

  async close() {
    if (this.agent) {
      this.agent.destroy();
      this.agent = null;
    }
  }
}

module.exports = WebDAVBackend;
