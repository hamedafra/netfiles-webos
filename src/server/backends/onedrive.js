'use strict';
// OneDrive backend (Microsoft Graph v1.0): the signed-in user's own drive, personal or work/school.
// Generic "/a/b.mkv" paths are addressed as /me/drive/root:/a/b.mkv: (segments percent-encoded).
// Downloads go to the pre-authenticated URL that .../content redirects to (no Authorization
// header there); uploads up to 4 MB are a single PUT, larger ones use an upload session.
const http = require('http');
const https = require('https');
const { Readable } = require('stream');
const { URL } = require('url');
const { TokenManager } = require('../cloud/oauth');
const { request, fail } = require('../cloud/http');

const API = 'https://graph.microsoft.com/v1.0';
const SIMPLE_MAX = 4 * 1048576; // larger files go through an upload session
const PIECE = 327680; // upload session ranges must be multiples of 320 KiB
const CHUNK = 16 * PIECE; // 5 MiB per upload-session request
const URL_TTL = 5 * 60000; // download URLs are valid for about an hour; refresh well before
const TIMEOUT = 60000; // waiting for response headers
const IDLE = 120000; // idle keep-alive sockets are dropped after this
const RETRIES = 4; // 429/503 (throttling) retries per request
const SELECT = 'id,name,size,folder,file,package,remoteItem,lastModifiedDateTime';

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}
function segsOf(p) {
  return String(p || '').split('/').filter((s) => s && s !== '.');
}
function norm(p) {
  return '/' + segsOf(p).join('/');
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function throttled(status) {
  return status === 429 || status === 503;
}
// Retry-After is seconds (Graph) or an HTTP date; without it back off exponentially.
function retryDelay(res, attempt) {
  const h = res && res.headers && res.headers['retry-after'];
  let ms = NaN;
  if (h) ms = /^\s*\d+\s*$/.test(h) ? +h * 1000 : Date.parse(h) - Date.now();
  if (!(ms >= 0)) ms = 1000 * Math.pow(2, attempt);
  return Math.min(ms, 30000);
}
function transient(e) {
  return e && (e.code === 'ECONNRESET' || e.code === 'EPIPE' || e.code === 'ETIMEDOUT' || e.code === 'ECONNREFUSED' || e.code === 'EAI_AGAIN');
}
function entry(it) {
  const isDirectory = !!(it.folder || (it.remoteItem && it.remoteItem.folder));
  return {
    isDirectory,
    size: isDirectory ? 0 : +it.size || (it.remoteItem && +it.remoteItem.size) || 0,
    mtime: Date.parse(it.lastModifiedDateTime) || 0,
  };
}

class OneDriveBackend {
  constructor(cfg, hooks) {
    this.cfg = cfg || {};
    this.hooks = hooks;
    this.base = String(this.cfg.apiBase || API).replace(/\/+$/, '');
    this.tm = new TokenManager('onedrive', this.cfg, (c) => hooks && hooks.onConfig && hooks.onConfig(c));
    this.urls = new Map(); // normalized path -> { url, exp } | { pending }
    this.agents = {};
    this.rootId = null;
  }

  // ---- requests ----

  // Graph URL of an item addressed by path; suffix '/children', '/content', ... or ''.
  _item(p, suffix) {
    const segs = segsOf(p);
    if (!segs.length) return this.base + '/me/drive/root' + (suffix || '');
    return this.base + '/me/drive/root:/' + segs.map(encodeURIComponent).join('/') + (suffix ? ':' + suffix : '');
  }

  // Authorized Graph request: token refresh + 401 retry (TokenManager), throttling retries.
  async _api(method, url, opts) {
    opts = opts || {};
    if (!/^https?:/i.test(url)) url = this.base + url;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.tm.withAuth((auth) => request({
          method,
          url,
          headers: Object.assign({ Authorization: auth }, opts.headers),
          body: opts.body,
          stream: opts.stream,
        }));
      } catch (e) {
        // A keep-alive socket the server had already closed: reconnect once.
        if (attempt === 0 && (e.code === 'ECONNRESET' || e.code === 'EPIPE')) continue;
        throw e;
      }
      if (throttled(res.status) && attempt < RETRIES) {
        await sleep(retryDelay(res, attempt));
        continue;
      }
      return res;
    }
  }

  async _json(method, url, what, body) {
    const res = await this._api(method, url, { body });
    if (res.status >= 300) throw fail(res, what);
    return res.json || {};
  }

  _agent(protocol) {
    const k = protocol === 'https:' ? 'https' : 'http';
    if (!this.agents[k]) {
      const opts = { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 16, maxFreeSockets: 4, timeout: IDLE };
      this.agents[k] = k === 'https' ? new https.Agent(opts) : new http.Agent(opts);
    }
    return this.agents[k];
  }

  // Plain GET without Authorization (pre-authenticated download URLs); follows redirects.
  // Resolves { req, res } with the response unread; onReq(req) tracks the live request for aborts.
  _get(url, headers, onReq, redirects) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const secure = u.protocol === 'https:';
      const req = (secure ? https : http).request({
        method: 'GET',
        hostname: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port || (secure ? 443 : 80),
        path: u.pathname + u.search,
        headers,
        agent: this._agent(u.protocol),
      });
      if (onReq) onReq(req);
      const timer = setTimeout(() => req.destroy(err('ETIMEDOUT', 'OneDrive download did not answer')), TIMEOUT);
      req.on('response', (res) => {
        clearTimeout(timer);
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && loc && (redirects || 0) < 5) {
          res.resume();
          this._get(new URL(loc, url).href, headers, onReq, (redirects || 0) + 1).then(resolve, reject);
          return;
        }
        resolve({ req, res });
      });
      req.on('error', (e) => { clearTimeout(timer); reject(e); });
      req.end();
    });
  }

  // ---- download URL cache ----

  _cacheUrl(p, url) {
    if (this.urls.size > 500) {
      const now = Date.now();
      for (const [k, v] of this.urls) if (v.url && v.exp < now) this.urls.delete(k);
    }
    this.urls.set(norm(p), { url, exp: Date.now() + URL_TTL });
  }

  _dropUrls(p) {
    const k = norm(p).toLowerCase();
    for (const key of Array.from(this.urls.keys())) {
      const l = key.toLowerCase();
      if (l === k || l.indexOf(k === '/' ? '/' : k + '/') === 0) this.urls.delete(key);
    }
  }

  // Pre-authenticated download URL of a file; badUrl = a cached URL that just failed.
  _downloadUrl(p, badUrl) {
    const k = norm(p);
    const c = this.urls.get(k);
    if (c && c.pending) return c.pending;
    if (c && c.url && c.url !== badUrl && c.exp > Date.now()) return Promise.resolve(c.url);
    const pending = this._resolveUrl(p).then((url) => {
      this.urls.set(k, { url, exp: Date.now() + URL_TTL });
      return url;
    }, (e) => {
      const cur = this.urls.get(k);
      if (cur && cur.pending === pending) this.urls.delete(k);
      throw e;
    });
    this.urls.set(k, { pending });
    return pending;
  }

  async _resolveUrl(p) {
    if (!segsOf(p).length) throw err('EISDIR', 'Is a folder');
    const url = this._item(p, '/content');
    const res = await this._api('GET', url, { stream: true });
    if ([301, 302, 303, 307, 308].indexOf(res.status) >= 0 && res.headers.location) return new URL(res.headers.location, url).href;
    if (res.stream) res.stream.destroy(); // content served directly: use the metadata link instead
    if (res.status >= 300) throw fail(res, 'download');
    const it = await this._meta(p);
    if (it.folder) throw err('EISDIR', 'Is a folder');
    if (!it['@microsoft.graph.downloadUrl']) throw err('EIO', 'OneDrive gave no download link');
    return it['@microsoft.graph.downloadUrl'];
  }

  async _meta(p) {
    const res = await this._api('GET', this._item(p, ''));
    if (res.status >= 300) throw fail(res, 'stat');
    const it = res.json || {};
    if (it['@microsoft.graph.downloadUrl']) this._cacheUrl(p, it['@microsoft.graph.downloadUrl']);
    return it;
  }

  // ---- contract ----

  async test() {
    const me = await this._json('GET', '/me?$select=displayName,mail,userPrincipalName', 'sign-in');
    const drive = await this._json('GET', '/me/drive?$select=id,driveType', 'drive');
    return {
      account: me.mail || me.userPrincipalName || me.displayName || this.cfg.account || '',
      name: me.displayName || undefined,
      server: 'OneDrive',
      driveType: drive.driveType,
    };
  }

  async list(p) {
    let url = this._item(p, '/children') + '?$top=999&$select=' + SELECT;
    const out = [];
    while (url) {
      const j = await this._json('GET', url, 'list');
      for (const it of j.value || []) {
        if (!it.name) continue;
        out.push(Object.assign({ name: it.name, hidden: it.name[0] === '.' }, entry(it)));
      }
      url = j['@odata.nextLink'] || null;
    }
    return out;
  }

  async stat(p) {
    if (!segsOf(p).length) return { isDirectory: true, size: 0, mtime: 0 };
    return entry(await this._meta(p));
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
    const fin = (e) => {
      if (done) return;
      done = true;
      if (e) out.destroy(e);
      else out.push(null);
    };
    const go = async (badUrl, attempt) => {
      const url = await this._downloadUrl(p, badUrl);
      if (done) return;
      const r = await this._get(url, headers, (q) => { req = q; if (done) q.destroy(); });
      if (done) { r.req.destroy(); return; }
      const status = r.res.statusCode;
      if ((status === 401 || status === 403 || status === 404 || status === 410) && !badUrl) {
        // Download link expired or the file changed: get a fresh one once.
        r.res.resume();
        return go(url, attempt);
      }
      if (throttled(status) && attempt < RETRIES) {
        r.res.resume();
        await sleep(retryDelay(r.res, attempt));
        if (!done) await go(badUrl, attempt + 1);
        return;
      }
      if (status === 416) { r.res.resume(); fin(); return; }
      if (status !== 200 && status !== 206) {
        r.res.resume();
        if (status === 404 || status === 410) this._dropUrls(p);
        fin(fail({ status, json: null, body: null }, 'download'));
        return;
      }
      res = r.res;
      if (status === 200 && headers.Range) { skip = start; ignoredRange = true; } // Range ignored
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
          if (ignoredRange) r.req.destroy(); // stop downloading the rest of the file
          else res.resume();
          return;
        }
        remaining -= d.length;
        if (!out.push(d)) res.pause();
      });
      res.on('end', () => fin()); // end past EOF is clamped, like fs.createReadStream
      res.on('aborted', () => fin(err('ECONNRESET', 'Connection closed by server')));
      res.on('close', () => { if (!res.complete) fin(err('ECONNRESET', 'Connection closed by server')); });
      res.on('error', (e) => fin(e));
    };
    go(null, 0).catch((e) => fin(e));
    return out;
  }

  async readFile(p, max) {
    const st = await this.stat(p); // also caches the download URL
    if (st.isDirectory) throw err('EISDIR', 'Is a folder');
    if (st.size > max) throw err('EFBIG', 'File too large');
    return new Promise((resolve, reject) => {
      const s = this.createReadStream(p, {});
      const parts = [];
      let len = 0;
      s.on('data', (d) => {
        len += d.length;
        if (len > max) { s.destroy(); reject(err('EFBIG', 'File too large')); return; }
        parts.push(d);
      });
      s.on('end', () => resolve(Buffer.concat(parts)));
      s.on('error', reject);
    });
  }

  async mkdir(p) {
    const segs = segsOf(p);
    if (!segs.length) throw err('EEXIST', 'Root exists');
    const parent = '/' + segs.slice(0, -1).join('/');
    await this._json('POST', this._item(parent, '/children'), 'mkdir', {
      name: segs[segs.length - 1],
      folder: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    }); // 409 nameAlreadyExists -> EEXIST
  }

  async rename(from, to) {
    const f = segsOf(from), t = segsOf(to);
    if (!f.length || !t.length) throw err('EPERM', 'Cannot rename the root');
    const body = { name: t[t.length - 1] };
    const fromParent = f.slice(0, -1).join('/'), toParent = t.slice(0, -1).join('/');
    if (fromParent.toLowerCase() !== toParent.toLowerCase()) {
      // Move: name the new parent by id (path references are ambiguous about encoding).
      let pid;
      if (!toParent) {
        if (!this.rootId) this.rootId = (await this._json('GET', '/me/drive/root?$select=id', 'stat')).id;
        pid = this.rootId;
      } else {
        const parent = await this._meta('/' + toParent);
        if (!parent.folder) throw err('ENOTDIR', 'Target is not a folder');
        pid = parent.id;
      }
      body.parentReference = { id: pid };
    }
    await this._json('PATCH', this._item(from, ''), 'rename', body); // 409 -> EEXIST
    this._dropUrls(from);
    this._dropUrls(to);
  }

  canRename(from, to) {
    return segsOf(from).length > 0 && segsOf(to).length > 0;
  }

  async remove(p) {
    if (!segsOf(p).length) throw err('EPERM', 'Cannot delete the root');
    const res = await this._api('DELETE', this._item(p, ''));
    this._dropUrls(p);
    if (res.status >= 300) throw fail(res, 'delete');
  }

  async openWrite(p, overwrite, size) {
    const segs = segsOf(p);
    if (!segs.length) throw err('EPERM', 'Invalid path');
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
    const behavior = overwrite ? 'replace' : 'fail';
    const known = typeof size === 'number' && size >= 0;
    let parts = [], buffered = 0, written = 0, sent = 0, closed = false, session = null, broken = null;

    const take = (n) => {
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts = n < all.length ? [all.slice(n)] : [];
      buffered = all.length - n;
      return all.slice(0, n);
    };
    const sendChunk = async (buf, final) => {
      const total = final ? sent + buf.length : known ? size : '*';
      const res = await self._uploadChunk(session, buf, sent, total);
      if (res.status >= 300) throw fail(res, 'upload'); // 409 on the last chunk -> EEXIST
      if (final && res.status === 202) throw err('EIO', 'OneDrive did not finish the upload');
      sent += buf.length;
    };

    return {
      chunkSize: () => 4 * PIECE,
      async write(offset, buf) {
        if (closed) throw err('EIO', 'Write after close');
        if (broken) throw broken;
        if (offset !== written) throw err('EIO', 'Non-sequential write');
        if (known && written + buf.length > size) throw err('EIO', 'More data than announced');
        parts.push(Buffer.from(buf));
        written += buf.length;
        buffered += buf.length;
        if (known ? size <= SIMPLE_MAX : written <= SIMPLE_MAX) return;
        try {
          if (!session) session = await self._createSession(p, behavior);
          // Keep at least one byte back so the final request (which commits the file) is sent by close().
          while (buffered > CHUNK) await sendChunk(take(CHUNK), false);
        } catch (e) {
          broken = e;
          throw e;
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        if (broken || (known && written !== size)) {
          // Incomplete (cancelled/failed copy): drop the session so no partial file is committed.
          parts = [];
          if (session) self._cancelSession(session);
          if (broken) throw broken;
          return;
        }
        try {
          if (!session) {
            const res = await self._api('PUT', self._item(p, '/content') + '?@microsoft.graph.conflictBehavior=' + behavior, {
              headers: { 'Content-Type': 'application/octet-stream' },
              body: take(buffered),
            });
            if (res.status >= 300) throw fail(res, 'upload'); // 409 -> EEXIST
          } else {
            await sendChunk(take(buffered), true);
          }
        } catch (e) {
          if (session) self._cancelSession(session);
          throw e;
        } finally {
          self._dropUrls(p);
        }
      },
    };
  }

  async _createSession(p, behavior) {
    const j = await this._json('POST', this._item(p, '/createUploadSession'), 'upload session', {
      item: { '@microsoft.graph.conflictBehavior': behavior },
    });
    if (!j.uploadUrl) throw err('EIO', 'OneDrive gave no upload URL');
    return { url: j.uploadUrl };
  }

  // PUT one range to the upload session URL (pre-authenticated: no Authorization header).
  async _uploadChunk(session, buf, offset, total) {
    const range = 'bytes ' + offset + '-' + (offset + buf.length - 1) + '/' + total;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await request({ method: 'PUT', url: session.url, headers: { 'Content-Range': range }, body: buf, timeout: 120000 });
      } catch (e) {
        if (attempt < RETRIES && transient(e)) { await sleep(1000 * Math.pow(2, attempt)); continue; }
        throw e;
      }
      if ((throttled(res.status) || res.status === 500 || res.status === 502 || res.status === 504) && attempt < RETRIES) {
        await sleep(retryDelay(res, attempt));
        continue;
      }
      if (res.status === 416 && attempt > 0) {
        // A retried range the server had already received: accept if it moved past it.
        const st = await request({ method: 'GET', url: session.url }).catch(() => null);
        const next = st && st.json && st.json.nextExpectedRanges && st.json.nextExpectedRanges[0];
        if (next && parseInt(next, 10) === offset + buf.length) return { status: 202, headers: st.headers, json: st.json };
      }
      return res;
    }
  }

  _cancelSession(session) {
    request({ method: 'DELETE', url: session.url }).catch(() => {});
  }

  async space() {
    let j;
    try {
      j = await this._json('GET', '/me/drive?$select=quota', 'quota');
    } catch (e) {
      if (e.code === 'EAUTH') throw e;
      return null;
    }
    const q = j.quota;
    if (!q || !(+q.total > 0)) return null;
    const free = q.remaining !== undefined && q.remaining !== null ? +q.remaining : +q.total - (+q.used || 0);
    return { total: +q.total, free: Math.max(0, free) };
  }

  async close() {
    for (const k of Object.keys(this.agents)) this.agents[k].destroy();
    this.agents = {};
  }
}

module.exports = OneDriveBackend;
