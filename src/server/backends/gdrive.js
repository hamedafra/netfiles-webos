'use strict';
// Google Drive backend (Drive API v3).
// "/" is My Drive plus a virtual read-only folder "Shared with me". Paths are
// resolved to file ids by walking folder listings from the root; listings are
// cached for a short time. Drive allows duplicate names in one folder, so
// listed names are made unique with " (2)", " (3)" (ordered by createdTime, id)
// and paths are resolved with the same rule. Google Docs/Sheets/Slides/Drawings
// are listed as "<name>.pdf" and read through the PDF export (read-only).
const { Readable } = require('stream');
const { request, fail, form } = require('../cloud/http');
const { TokenManager } = require('../cloud/oauth');

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const EXPORTABLE = {
  'application/vnd.google-apps.document': 1,
  'application/vnd.google-apps.spreadsheet': 1,
  'application/vnd.google-apps.presentation': 1,
  'application/vnd.google-apps.drawing': 1,
};
const SHARED = 'Shared with me';
const LIST_TTL = 30000; // listings used for path resolution
const MISS_TTL = 3000; // a missing name refetches a listing older than this
const CHUNK = 8 * 1024 * 1024; // resumable upload chunk: must be a multiple of 256 KiB
const RETRIES = 5;
const NET_RETRIES = 2;
const LIST_FIELDS = 'nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime,shortcutDetails(targetId,targetMimeType))';
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime';
const RATE_REASONS = { rateLimitExceeded: 1, userRateLimitExceeded: 1, backendError: 1, internalError: 1 };
const MIME = {
  mp4: 'video/mp4', m4v: 'video/x-m4v', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo', mov: 'video/quicktime',
  ts: 'video/mp2t', mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg', aac: 'audio/aac',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp',
  pdf: 'application/pdf', txt: 'text/plain', srt: 'application/x-subrip', vtt: 'text/vtt', json: 'application/json',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', apk: 'application/vnd.android.package-archive',
};

const ROOT = { name: '', id: 'root', fileId: 'root', isDirectory: true, root: true, size: 0, mtime: 0 };
const SHARED_DIR = { name: SHARED, id: null, fileId: null, isDirectory: true, virtual: true, size: 0, mtime: 0 };

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}
function segsOf(p) {
  return String(p || '').split('/').filter((s) => s && s !== '.');
}
function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function reasonOf(res) {
  const e = res && res.json && res.json.error;
  if (!e || typeof e !== 'object') return '';
  if (e.errors && e.errors[0] && e.errors[0].reason) return e.errors[0].reason;
  if (e.details) for (const d of e.details) if (d && d.reason) return d.reason;
  return '';
}
function retryable(res) {
  if (res.status === 429 || res.status >= 500) return true;
  return res.status === 403 && !!RATE_REASONS[reasonOf(res)];
}
function backoff(attempt, res) {
  const ra = res && res.headers && parseInt(res.headers['retry-after'], 10);
  if (ra > 0) return Math.min(ra, 60) * 1000;
  return Math.min(32000, 500 * Math.pow(2, attempt)) + Math.floor(Math.random() * 500);
}
function transient(e) {
  return !!e && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNABORTED'].indexOf(e.code) >= 0;
}
// "a.txt", 2 -> "a (2).txt"; folders get the suffix at the end.
function withSuffix(name, n, isDir) {
  const dot = isDir ? -1 : name.lastIndexOf('.');
  if (dot > 0) return name.slice(0, dot) + ' (' + n + ')' + name.slice(dot);
  return name + ' (' + n + ')';
}
function guessMime(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  return (m && MIME[m[1].toLowerCase()]) || null;
}
function qid(id) {
  return "'" + String(id).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
}

class GDriveBackend {
  constructor(cfg, hooks) {
    this.cfg = cfg || {};
    this.hooks = hooks;
    this.api = String(this.cfg.apiBase || API).replace(/\/+$/, '');
    this.upload = String(this.cfg.uploadBase || UPLOAD).replace(/\/+$/, '');
    this.tm = new TokenManager('google', this.cfg, (c) => hooks && hooks.onConfig && hooks.onConfig(c));
    this.cache = new Map(); // folder id (or '\0shared') -> { at, promise of { items, byName } }
    this.rootId = null;
  }

  // ---- HTTP ----

  // Authorized request with exponential backoff on 429/5xx/403 rate limits; 401 → token refresh (TokenManager).
  async _req(opts) {
    let attempt = 0;
    let netTries = 0;
    for (;;) {
      let res;
      try {
        res = await this.tm.withAuth((auth) => request({
          method: opts.method || 'GET',
          url: opts.url,
          headers: Object.assign({ Authorization: auth }, opts.headers || {}),
          body: opts.body,
          stream: opts.stream,
          timeout: opts.timeout,
        }));
      } catch (e) {
        if (opts.noRetry || !transient(e) || netTries >= NET_RETRIES) throw e;
        netTries++;
        await delay(backoff(netTries - 1));
        continue;
      }
      if (!opts.noRetry && retryable(res) && attempt < RETRIES) {
        if (res.stream) res.stream.destroy();
        await delay(backoff(attempt++, res));
        continue;
      }
      return res;
    }
  }

  _err(res, what) {
    const e = fail(res, what);
    const reason = reasonOf(res);
    if (reason === 'storageQuotaExceeded' || reason === 'quotaExceeded') e.code = 'ENOSPC';
    else if (reason === 'exportSizeLimitExceeded') e.code = 'EFBIG';
    else if (res.status === 400 && /notFound/.test(reason)) e.code = 'ENOENT';
    return e;
  }

  _url(base, path, params) {
    const qs = form(params || {});
    return base + '/' + path + (qs ? '?' + qs : '');
  }

  async _json(method, path, params, body, what) {
    const res = await this._req({ method, url: this._url(this.api, path, params), body });
    if (res.status >= 300) throw this._err(res, what || method + ' ' + path.split('/')[0]);
    return res.json || {};
  }

  async _realId(dir) {
    if (!dir.root) return dir.id;
    if (!this.rootId) this.rootId = (await this._json('GET', 'files/root', { fields: 'id' })).id;
    return this.rootId;
  }

  // ---- listings and path resolution ----

  _invalidate(dir) {
    if (!dir) return;
    if (dir.virtual) this.cache.delete('\0shared');
    else if (dir.id) {
      this.cache.delete(dir.id);
      if (dir.root || dir.id === this.rootId) { this.cache.delete('root'); if (this.rootId) this.cache.delete(this.rootId); }
    }
  }

  // Cached listing, refetched when older than maxAge (default LIST_TTL); a fetch in flight is shared.
  _children(dir, maxAge) {
    const key = dir.virtual ? '\0shared' : dir.id;
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && (!hit.done || now - hit.at < (maxAge === undefined ? LIST_TTL : maxAge))) return hit.promise;
    const promise = this._fetchChildren(dir);
    const slot = { at: now, promise, done: false };
    this.cache.set(key, slot);
    promise.then(() => { slot.done = true; slot.at = Date.now(); }, () => { if (this.cache.get(key) === slot) this.cache.delete(key); });
    return promise;
  }

  async _fetchChildren(dir) {
    const q = dir.virtual ? 'sharedWithMe and trashed=false' : qid(dir.id) + ' in parents and trashed=false';
    const files = [];
    let pageToken;
    do {
      const j = await this._json('GET', 'files', {
        q, fields: LIST_FIELDS, pageSize: 1000, pageToken,
        supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
      }, undefined, 'list');
      for (const f of j.files || []) files.push(f);
      pageToken = j.nextPageToken;
    } while (pageToken);
    return GDriveBackend.build(files, dir);
  }

  // Drive files -> entries with unique display names (stable: ordered by createdTime, then id).
  static build(files, dir) {
    const items = [];
    for (const f of files) {
      let mime = f.mimeType || '';
      let id = f.id;
      let shortcut = false;
      if (mime === SHORTCUT) {
        const d = f.shortcutDetails;
        if (!d || !d.targetId) continue;
        mime = d.targetMimeType || '';
        id = d.targetId;
        shortcut = true;
      }
      const isDirectory = mime === FOLDER;
      let native = false;
      if (!isDirectory && mime.indexOf('application/vnd.google-apps.') === 0) {
        if (!EXPORTABLE[mime]) continue; // forms, sites, maps, scripts...: nothing useful to read
        native = true;
      }
      let name = String(f.name || '').replace(/\//g, '∕'); // "/" is legal in Drive names
      if (!name || name === '.' || name === '..') name = '_';
      if (native) name += '.pdf';
      items.push({
        name, raw: f.name, id, fileId: f.id, mime, isDirectory, native, shortcut,
        size: isDirectory || native || shortcut ? 0 : +f.size || 0,
        mtime: Date.parse(f.modifiedTime) || 0,
        created: Date.parse(f.createdTime) || 0,
        inShared: !!dir.virtual,
        sizeKnown: !(native || shortcut),
      });
    }
    items.sort((a, b) => a.created - b.created || (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0));
    const used = new Set();
    if (dir.root) used.add(SHARED); // a real "Shared with me" in My Drive becomes "Shared with me (2)"
    const rest = [];
    for (const it of items) {
      if (used.has(it.name)) rest.push(it);
      else used.add(it.name);
    }
    for (const it of rest) {
      let n = 2;
      let cand;
      do cand = withSuffix(it.name, n++, it.isDirectory); while (used.has(cand));
      it.name = cand;
      used.add(cand);
    }
    const byName = new Map();
    for (const it of items) byName.set(it.name, it);
    if (dir.root) byName.set(SHARED, SHARED_DIR);
    return { items, byName };
  }

  async _resolve(p) {
    const segs = segsOf(p);
    let cur = ROOT;
    let parent = null;
    for (const s of segs) {
      if (!cur.isDirectory) throw err('ENOENT', 'Not found: ' + p);
      let next = (await this._children(cur)).byName.get(s);
      // Not in a listing older than a few seconds: it may have been added elsewhere since.
      if (!next) next = (await this._children(cur, MISS_TTL)).byName.get(s);
      if (!next) throw err('ENOENT', 'Not found: ' + p);
      parent = cur;
      cur = next;
    }
    return { entry: cur, parent };
  }

  // Parent folder + name for creating/replacing an item at p.
  async _target(p) {
    const segs = segsOf(p);
    if (!segs.length) throw err('EPERM', 'Invalid path');
    const name = segs[segs.length - 1];
    const parent = (await this._resolve('/' + segs.slice(0, -1).join('/'))).entry;
    if (!parent.isDirectory) throw err('ENOENT', 'Not a folder');
    if (parent.virtual) throw err('EROFS', '"' + SHARED + '" is read-only');
    const existing = (await this._children(parent)).byName.get(name) || null;
    return { parent, name, existing };
  }

  // Fills size/mtime of shortcut targets (listings only carry the shortcut itself).
  async _complete(entry) {
    if (entry.sizeKnown || entry.isDirectory || entry.native) return entry;
    const f = await this._json('GET', 'files/' + encodeURIComponent(entry.id), { fields: FILE_FIELDS, supportsAllDrives: 'true' }, undefined, 'stat');
    entry.size = +f.size || 0;
    entry.mtime = Date.parse(f.modifiedTime) || entry.mtime;
    entry.sizeKnown = true;
    return entry;
  }

  // ---- contract ----

  async test() {
    const j = await this._json('GET', 'about', { fields: 'user' }, undefined, 'about');
    const u = j.user || {};
    return { account: u.emailAddress || u.displayName || '', server: 'Google Drive' };
  }

  async list(p) {
    const { entry } = await this._resolve(p);
    if (!entry.isDirectory) throw err('ENOTDIR', 'Not a folder');
    const { items } = await this._children(entry, 0); // the user is looking: show changes made elsewhere
    const out = items.map((it) => ({ name: it.name, isDirectory: it.isDirectory, size: it.size, mtime: it.mtime, hidden: it.name[0] === '.' }));
    if (entry.root) out.unshift({ name: SHARED, isDirectory: true, size: 0, mtime: 0, hidden: false });
    return out;
  }

  async stat(p) {
    const { entry } = await this._resolve(p);
    if (!entry.isDirectory) await this._complete(entry);
    return { isDirectory: entry.isDirectory, size: entry.size, mtime: entry.mtime };
  }

  // Streaming GET of the content (media download or PDF export).
  async _open(p, start, end) {
    const { entry } = await this._resolve(p);
    if (entry.isDirectory) throw err('EISDIR', 'Is a folder');
    const headers = {};
    let url;
    if (entry.native) {
      url = this._url(this.api, 'files/' + encodeURIComponent(entry.id) + '/export', { mimeType: 'application/pdf' });
    } else {
      url = this._url(this.api, 'files/' + encodeURIComponent(entry.id), { alt: 'media', supportsAllDrives: 'true' });
      if (start > 0 || end !== undefined) headers.Range = 'bytes=' + start + '-' + (end !== undefined ? end : '');
    }
    const res = await this._req({ method: 'GET', url, headers, stream: true, timeout: 60000 });
    return { res, entry, ranged: !!headers.Range };
  }

  createReadStream(p, opts) {
    opts = opts || {};
    const start = Math.max(0, +opts.start || 0);
    const end = opts.end !== undefined && opts.end !== null ? +opts.end : undefined;
    let res = null;
    let skip = 0;
    let ignoredRange = false;
    let remaining = end !== undefined ? end - start + 1 : Infinity;
    let done = false;
    const out = new Readable({
      read() { if (res) res.resume(); },
      destroy(e, cb) { done = true; if (res) res.destroy(); cb(e); },
    });
    if (remaining <= 0) { out.push(null); return out; }
    this._open(p, start, end).then((r) => {
      const R = r.res;
      if (done) { if (R.stream) R.stream.destroy(); return; }
      if (R.status === 416) { done = true; out.push(null); return; }
      if (!R.stream) { done = true; out.destroy(this._err(R, 'download')); return; }
      res = R.stream;
      if (R.status === 200 && (start > 0 || end !== undefined)) { skip = start; ignoredRange = true; } // export / Range ignored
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
          if (ignoredRange) res.destroy();
          else res.resume();
          return;
        }
        remaining -= d.length;
        if (!out.push(d)) res.pause();
      });
      res.on('end', () => { if (!done) { done = true; out.push(null); } });
      res.on('aborted', () => { if (!done) { done = true; out.destroy(err('ECONNRESET', 'Connection closed by server')); } });
      res.on('close', () => { if (!done && !res.complete) { done = true; out.destroy(err('ECONNRESET', 'Connection closed by server')); } });
      res.on('error', (e) => { if (!done) { done = true; out.destroy(e); } });
    }, (e) => { if (!done) { done = true; out.destroy(e); } });
    return out;
  }

  async readFile(p, max) {
    const { res: R, entry } = await this._open(p, 0, undefined);
    if (!R.stream) throw this._err(R, 'download');
    const s = R.stream;
    if ((entry.sizeKnown && entry.size > max) || +s.headers['content-length'] > max) { s.destroy(); throw err('EFBIG', 'File too large'); }
    return new Promise((resolve, reject) => {
      const parts = [];
      let len = 0;
      s.on('data', (d) => {
        len += d.length;
        if (len > max) { reject(err('EFBIG', 'File too large')); s.destroy(); return; }
        parts.push(d);
      });
      s.on('end', () => resolve(Buffer.concat(parts)));
      s.on('aborted', () => reject(err('ECONNRESET', 'Connection closed by server')));
      s.on('error', reject);
    });
  }

  async mkdir(p) {
    const t = await this._target(p);
    if (t.existing) throw err('EEXIST', 'Already exists');
    await this._json('POST', 'files', { supportsAllDrives: 'true', fields: 'id' }, { name: t.name, mimeType: FOLDER, parents: [t.parent.id] }, 'mkdir');
    this._invalidate(t.parent);
  }

  async rename(from, to) {
    const a = await this._resolve(from);
    if (!a.parent) throw err('EPERM', 'Cannot rename the root');
    if (a.entry.virtual || a.parent.virtual) throw err('EROFS', '"' + SHARED + '" is read-only');
    const t = await this._target(to);
    if (t.existing && t.existing.fileId !== a.entry.fileId) throw err('EEXIST', 'Target already exists');
    let name = t.name;
    if (a.entry.native && /\.pdf$/i.test(name) && name.length > 4) name = name.slice(0, -4);
    const params = { supportsAllDrives: 'true', fields: 'id' };
    if (t.parent.id !== a.parent.id) {
      params.addParents = await this._realId(t.parent);
      params.removeParents = await this._realId(a.parent);
    }
    try {
      await this._json('PATCH', 'files/' + encodeURIComponent(a.entry.fileId), params, { name }, 'rename');
    } finally {
      this._invalidate(a.parent);
      this._invalidate(t.parent);
    }
  }

  canRename(from, to) {
    const f = segsOf(from);
    const t = segsOf(to);
    return f.length > 0 && t.length > 0 && f[0] !== SHARED && t[0] !== SHARED;
  }

  // Moves to the Drive trash (recoverable for 30 days) instead of deleting for good.
  async remove(p) {
    const { entry, parent } = await this._resolve(p);
    if (!parent) throw err('EPERM', 'Cannot delete the root');
    if (entry.virtual || parent.virtual) throw err('EROFS', '"' + SHARED + '" is read-only');
    try {
      await this._json('PATCH', 'files/' + encodeURIComponent(entry.fileId), { supportsAllDrives: 'true', fields: 'id' }, { trashed: true }, 'trash');
    } finally {
      this._invalidate(parent);
    }
  }

  async openWrite(p, overwrite, size) {
    const t = await this._target(p);
    const existing = t.existing;
    if (existing) {
      if (existing.isDirectory) throw err('EISDIR', 'Is a folder');
      if (!overwrite) throw err('EEXIST', 'Already exists');
      if (existing.native) throw err('EROFS', 'Google Docs files cannot be overwritten');
    }
    const self = this;
    const known = typeof size === 'number' && size >= 0;
    const totalStr = () => (known ? String(size) : '*');
    let session = null;
    let base = 0; // bytes the server has committed
    let pending = [];
    let pendingLen = 0;
    let written = 0;
    let closed = false;
    let failed = null;

    const start = async () => {
      const params = { uploadType: 'resumable', supportsAllDrives: 'true', fields: FILE_FIELDS };
      const headers = {};
      if (known) headers['X-Upload-Content-Length'] = String(size);
      let res;
      if (existing) {
        res = await self._req({ method: 'PATCH', url: self._url(self.upload, 'files/' + encodeURIComponent(existing.id), params), headers, body: {} });
      } else {
        const meta = { name: t.name, parents: [t.parent.id] };
        const mime = guessMime(t.name);
        if (mime) { meta.mimeType = mime; headers['X-Upload-Content-Type'] = mime; }
        res = await self._req({ method: 'POST', url: self._url(self.upload, 'files', params), headers, body: meta });
      }
      if (res.status >= 300) throw self._err(res, 'upload');
      if (!res.headers.location) throw err('EIO', 'Upload session was not created');
      return res.headers.location;
    };
    const committedOf = (res) => {
      const m = /bytes=(\d+)-(\d+)/.exec(res.headers.range || '');
      return m ? +m[2] + 1 : 0;
    };
    const put = (range, body) => self._req({ method: 'PUT', url: session, headers: { 'Content-Range': range, 'Content-Type': 'application/octet-stream' }, body, noRetry: true, timeout: 120000 });
    // Sends whole chunks (or everything with the total when final). Returns the file JSON when finished.
    const send = async (final) => {
      let data = pendingLen ? (pending.length === 1 ? pending[0] : Buffer.concat(pending)) : Buffer.alloc(0);
      pending = [];
      pendingLen = 0;
      let tries = 0;
      const recover = async (e, res) => {
        if (tries >= RETRIES) throw e;
        await delay(backoff(tries++, res));
        // Ask the server how much it has, then resume from there.
        const st = await put('bytes */' + (final ? String(base + data.length) : totalStr()), Buffer.alloc(0)).catch(() => null);
        if (!st) return null;
        if (st.status === 200 || st.status === 201) return st.json || {};
        if (st.status === 308) adopt(committedOf(st));
        else if (st.status === 404 || st.status === 410) throw err('EIO', 'Upload session expired');
        return null;
      };
      const adopt = (c) => {
        if (c < base || c > base + data.length) throw err('EIO', 'Upload out of sync (server has ' + c + ' bytes, expected ' + base + ')');
        data = data.slice(c - base);
        base = c;
      };
      while (final || data.length >= CHUNK) {
        const n = final ? data.length : CHUNK;
        const total = final ? String(base + data.length) : totalStr();
        const range = n ? 'bytes ' + base + '-' + (base + n - 1) + '/' + total : 'bytes */' + total;
        let res;
        try {
          res = await put(range, data.slice(0, n));
        } catch (e) {
          if (!transient(e)) throw e;
          const done = await recover(e, null);
          if (done) return done;
          continue;
        }
        if (res.status === 200 || res.status === 201) {
          base += n;
          return res.json || {};
        }
        if (res.status === 308) {
          adopt(committedOf(res));
          tries = 0;
          continue;
        }
        if (res.status === 404 || res.status === 410) throw err('EIO', 'Upload session expired');
        if (res.status === 429 || res.status >= 500 || retryable(res)) {
          const done = await recover(self._err(res, 'upload'), res);
          if (done) return done;
          continue;
        }
        throw self._err(res, 'upload');
      }
      if (data.length) { pending = [data]; pendingLen = data.length; }
      return null;
    };
    const cancel = () => {
      if (!session) return;
      const s = session;
      session = null;
      self._req({ method: 'DELETE', url: s, headers: { 'Content-Length': 0 }, noRetry: true }).catch(() => {});
    };

    return {
      chunkSize: () => CHUNK,
      async write(offset, buf) {
        if (closed) throw err('EIO', 'Write after close');
        if (failed) throw failed;
        if (offset !== written) throw err('EIO', 'Non-sequential write');
        if (!buf.length) return;
        pending.push(Buffer.from(buf)); // copy: the caller may reuse its buffer
        pendingLen += buf.length;
        written += buf.length;
        if (pendingLen < CHUNK) return;
        try {
          if (!session) session = await start();
          await send(false);
        } catch (e) {
          failed = e;
          throw e;
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        if ((known && written !== size) || failed) {
          // Incomplete (cancelled/failed copy): drop the session so nothing is committed.
          cancel();
          if (failed && !(known && written !== size)) throw failed;
          return;
        }
        try {
          if (!session) session = await start();
          await send(true);
        } finally {
          self._invalidate(t.parent);
        }
      },
    };
  }

  async space() {
    const j = await this._json('GET', 'about', { fields: 'storageQuota' }, undefined, 'about');
    const q = j.storageQuota || {};
    if (q.limit === undefined || q.limit === null || q.limit === '') return null; // unlimited (Workspace pooled storage)
    const total = +q.limit;
    const used = +q.usage || 0;
    if (!(total >= 0)) return null;
    return { total, free: Math.max(0, total - used) };
  }

  async close() {
    this.cache.clear();
  }
}

module.exports = GDriveBackend;
