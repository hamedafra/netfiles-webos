'use strict';
// Dropbox backend (API v2). Generic "/a/b.mkv" paths map to Dropbox paths
// (root = ''), optionally below cfg.path. OAuth tokens are kept fresh by the
// shared TokenManager; new tokens are reported through hooks.onConfig.
const { Readable } = require('stream');
const { request } = require('../cloud/http');
const { TokenManager } = require('../cloud/oauth');

const API = 'https://api.dropboxapi.com/2';
const CONTENT = 'https://content.dropboxapi.com/2';
const CHUNK = 8 * 1048576; // upload call size (Dropbox allows up to 150 MB per call)
const TIMEOUT = 60000; // waiting for response headers / data while actively reading
const RETRIES = 5; // 429 / 503 / too_many_write_operations
const MAX_WAIT = 60000;

function err(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function segsOf(p) {
  return String(p || '').split('/').filter((s) => s && s !== '.');
}

// Dropbox-API-Arg must be plain ASCII: escape everything outside 0x20..0x7e as \uXXXX.
function headerJson(obj) {
  return JSON.stringify(obj).replace(/[\u007f-￿]/g, (c) => '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4));
}

function summaryOf(res) {
  const j = res.json;
  if (j && typeof j.error_summary === 'string') return j.error_summary;
  if (j && j.error && typeof j.error === 'object' && j.error['.tag']) return j.error['.tag'] + '/';
  if (j && typeof j.error === 'string') return j.error;
  return res.body ? res.body.toString('utf8').slice(0, 300) : '';
}

// Maps a failed Dropbox response to an Error with a contract code.
function dbxError(res, what) {
  const s = summaryOf(res);
  const msg = (what ? what + ': ' : '') + (s || 'HTTP ' + res.status);
  const extra = { status: res.status, summary: s, body: res.json };
  if (res.status === 401) return err('EAUTH', 'Dropbox sign-in expired or revoked (' + msg + ')', extra);
  if (res.status === 403) return err('EACCES', 'Permission denied (' + msg + ')', extra);
  if (res.status === 409) {
    if (/insufficient_space/.test(s)) return err('ENOSPC', 'Dropbox is full (' + msg + ')', extra);
    if (/not_found/.test(s)) return err('ENOENT', 'Not found (' + msg + ')', extra);
    if (/conflict/.test(s)) return err('EEXIST', 'Already exists (' + msg + ')', extra);
    if (/no_write_permission|restricted_content|team_folder|no_permission|cant_copy_shared_folder|cant_nest_shared_folder/.test(s)) return err('EACCES', 'Permission denied (' + msg + ')', extra);
    if (/not_folder/.test(s)) return err('EINVAL', 'Not a folder (' + msg + ')', extra);
    if (/not_file/.test(s)) return err('EINVAL', 'Is a folder (' + msg + ')', extra);
    if (/malformed_path|disallowed_name|invalid_path|too_long/.test(s)) return err('EINVAL', 'Invalid name (' + msg + ')', extra);
    if (/too_large|payload_too_large/.test(s)) return err('EFBIG', 'File too large (' + msg + ')', extra);
    if (/cant_move_folder_into_itself|duplicated_or_nested_paths/.test(s)) return err('EINVAL', 'Cannot move a folder into itself (' + msg + ')', extra);
    return err('EIO', msg, extra);
  }
  if (res.status === 404) return err('ENOENT', 'Not found (' + msg + ')', extra);
  if (res.status === 413) return err('EFBIG', 'File too large (' + msg + ')', extra);
  if (res.status === 429) return err('EBUSY', 'Dropbox rate limit (' + msg + ')', extra);
  if (res.status === 507) return err('ENOSPC', 'Dropbox is full (' + msg + ')', extra);
  if (res.status === 504) return err('ETIMEDOUT', 'Dropbox timed out (' + msg + ')', extra);
  return err('EIO', 'HTTP ' + res.status + ' ' + msg, extra);
}

function retryWait(res, attempt) {
  let s = parseFloat(res.headers && res.headers['retry-after']);
  if (!(s >= 0) && res.json && res.json.error && res.json.error.retry_after !== undefined) s = +res.json.error.retry_after;
  const ms = s >= 0 ? s * 1000 : 1000 * Math.pow(2, attempt);
  return Math.min(MAX_WAIT, Math.max(ms, 100));
}

function isRetryable(res) {
  if (res.status === 429 || res.status === 503) return true;
  return res.status === 409 && /too_many_write_operations/.test(summaryOf(res));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function entryOf(m) {
  const isDirectory = m['.tag'] === 'folder';
  return {
    isDirectory,
    size: isDirectory ? 0 : +m.size || 0,
    mtime: (!isDirectory && Date.parse(m.server_modified)) || 0,
  };
}

class DropboxBackend {
  constructor(cfg, hooks) {
    this.cfg = cfg || {};
    this.hooks = hooks;
    this.api = String(this.cfg.apiBase || API).replace(/\/+$/, '');
    this.content = String(this.cfg.contentBase || CONTENT).replace(/\/+$/, '');
    this.baseSegs = segsOf(this.cfg.path);
    this.tm = new TokenManager('dropbox', this.cfg, (c) => hooks && hooks.onConfig && hooks.onConfig(c));
  }

  // generic path -> Dropbox path ('' = root)
  dpath(p) {
    const segs = this.baseSegs.concat(segsOf(p));
    return segs.length ? '/' + segs.join('/') : '';
  }

  // One API call with auth refresh, rate-limit waits and one reconnect on a stale socket.
  // build(auth) returns request() options. Resolves the raw response (any status).
  async _send(build) {
    let netRetried = false;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.tm.withAuth((auth) => request(build(auth)));
      } catch (e) {
        if (!netRetried && (e.code === 'ECONNRESET' || e.code === 'EPIPE')) { netRetried = true; continue; }
        throw e;
      }
      if (attempt < RETRIES && isRetryable(res)) {
        if (res.stream) res.stream.destroy();
        await sleep(retryWait(res, attempt));
        continue;
      }
      return res;
    }
  }

  // RPC endpoint (JSON in, JSON out). Throws mapped errors.
  async rpc(endpoint, arg, what) {
    const res = await this._send((auth) => ({
      method: 'POST',
      url: this.api + '/' + endpoint,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: arg === undefined || arg === null ? 'null' : JSON.stringify(arg),
      timeout: TIMEOUT,
    }));
    if (res.status !== 200) throw dbxError(res, what || endpoint);
    return res.json || {};
  }

  // Content upload endpoint (Dropbox-API-Arg header, octet-stream body, JSON result body).
  async upload(endpoint, arg, data) {
    const res = await this._send((auth) => ({
      method: 'POST',
      url: this.content + '/' + endpoint,
      headers: { Authorization: auth, 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': headerJson(arg) },
      body: data,
      timeout: 300000,
    }));
    return res;
  }

  // Content download; resolves { status, headers, stream } (2xx) or a buffered failure.
  download(p, range) {
    return this._send((auth) => {
      const headers = { Authorization: auth, 'Dropbox-API-Arg': headerJson({ path: this.dpath(p) }) };
      if (range) headers.Range = range;
      return { method: 'POST', url: this.content + '/files/download', headers, body: '', stream: true, timeout: TIMEOUT };
    });
  }

  async test() {
    const a = await this.rpc('users/get_current_account', null, 'account');
    return { account: a.email || (a.name && a.name.display_name) || '', name: a.name && a.name.display_name, server: 'Dropbox' };
  }

  async list(p) {
    const out = [];
    let r = await this.rpc('files/list_folder', { path: this.dpath(p), recursive: false, include_deleted: false, include_non_downloadable_files: true, limit: 2000 }, 'list');
    for (;;) {
      for (const m of r.entries || []) {
        if (m['.tag'] !== 'file' && m['.tag'] !== 'folder') continue;
        out.push(Object.assign({ name: m.name, hidden: m.name[0] === '.' }, entryOf(m)));
      }
      if (!r.has_more || !r.cursor) break;
      r = await this.rpc('files/list_folder/continue', { cursor: r.cursor }, 'list');
    }
    return out;
  }

  async stat(p) {
    if (!this.dpath(p)) return { isDirectory: true, size: 0, mtime: 0 };
    const m = await this.rpc('files/get_metadata', { path: this.dpath(p), include_deleted: false }, 'stat');
    if (m['.tag'] === 'deleted') throw err('ENOENT', 'Not found');
    return entryOf(m);
  }

  createReadStream(p, opts) {
    opts = opts || {};
    const start = Math.max(0, +opts.start || 0);
    const end = opts.end !== undefined && opts.end !== null ? +opts.end : undefined;
    let res = null, skip = 0, ignoredRange = false, remaining = end !== undefined ? end - start + 1 : Infinity, done = false, paused = false, clean = false;
    const setIdle = (ms) => { if (res && res.socket) res.socket.setTimeout(ms); };
    const out = new Readable({
      read() {
        if (res && paused) { paused = false; setIdle(TIMEOUT); res.resume(); }
      },
      destroy(e, cb) {
        done = true;
        if (res && !clean) res.destroy(); // abort the transfer, drop the socket
        cb(e);
      },
    });
    if (remaining <= 0) { out.push(null); return out; }
    const range = start > 0 || end !== undefined ? 'bytes=' + start + '-' + (end !== undefined ? end : '') : null;
    const fail = (e) => { if (!done) { done = true; out.destroy(e); } };
    this.download(p, range).then((r) => {
      if (!r.stream) {
        if (r.status === 416) { done = clean = true; out.push(null); return; }
        fail(dbxError(r, 'download'));
        return;
      }
      res = r.stream;
      if (done) { res.destroy(); return; }
      if (r.status === 200 && range) { skip = start; ignoredRange = true; } // Range ignored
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
          if (!ignoredRange) { clean = true; res.resume(); } // let the (honoured) range finish: socket stays reusable
          out.push(d);
          out.push(null);
          if (ignoredRange) res.destroy(); // don't download the rest of the file
          return;
        }
        remaining -= d.length;
        if (!out.push(d)) {
          // Consumer is slow (paused video): no idle timeout while we hold the data back.
          paused = true;
          res.pause();
          setIdle(0);
        }
      });
      res.on('end', () => { if (!done) { done = clean = true; out.push(null); } });
      res.on('aborted', () => fail(err('ECONNRESET', 'Connection closed by Dropbox')));
      res.on('error', (e) => fail(e));
      res.on('close', () => { if (!done && !res.complete) fail(err('ECONNRESET', 'Connection closed by Dropbox')); });
    }, fail);
    return out;
  }

  async readFile(p, max) {
    const r = await this.download(p, null);
    if (!r.stream) throw dbxError(r, 'download');
    const res = r.stream;
    let size = NaN;
    try { size = +JSON.parse(r.headers['dropbox-api-result'] || '{}').size; } catch (e) { /* ignore */ }
    if (!(size >= 0)) size = +r.headers['content-length'];
    if (size > max) { res.destroy(); throw err('EFBIG', 'File too large'); }
    return new Promise((resolve, reject) => {
      const parts = [];
      let len = 0, finished = false;
      const finish = (e, v) => { if (finished) return; finished = true; if (e) reject(e); else resolve(v); };
      res.on('data', (d) => {
        len += d.length;
        if (len > max) { res.destroy(); finish(err('EFBIG', 'File too large')); return; }
        parts.push(d);
      });
      res.on('end', () => finish(null, Buffer.concat(parts)));
      res.on('aborted', () => finish(err('ECONNRESET', 'Connection closed by Dropbox')));
      res.on('error', (e) => finish(e));
      res.on('close', () => { if (!res.complete) finish(err('ECONNRESET', 'Connection closed by Dropbox')); });
    });
  }

  async mkdir(p) {
    if (!this.dpath(p) || !segsOf(p).length) throw err('EEXIST', 'Root exists');
    await this.rpc('files/create_folder_v2', { path: this.dpath(p), autorename: false }, 'mkdir');
  }

  async rename(from, to) {
    if (!segsOf(from).length || !segsOf(to).length) throw err('EPERM', 'Cannot rename the root');
    await this.rpc('files/move_v2', { from_path: this.dpath(from), to_path: this.dpath(to), autorename: false, allow_ownership_transfer: false }, 'move');
  }

  canRename(from, to) {
    return segsOf(from).length > 0 && segsOf(to).length > 0;
  }

  async remove(p) {
    if (!segsOf(p).length) throw err('EPERM', 'Cannot delete the root');
    await this.rpc('files/delete_v2', { path: this.dpath(p) }, 'delete');
  }

  async openWrite(p, overwrite, size) {
    if (!segsOf(p).length) throw err('EPERM', 'Invalid path');
    const path = this.dpath(p);
    // Fail early instead of after uploading gigabytes (the commit checks again).
    try {
      const st = await this.stat(p);
      if (st.isDirectory) throw err('EINVAL', 'Is a folder');
      if (!overwrite) throw err('EEXIST', 'Already exists');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const self = this;
    const known = typeof size === 'number' && size >= 0;
    const commit = { path, mode: overwrite ? 'overwrite' : 'add', autorename: false, mute: false, strict_conflict: !overwrite };
    let parts = [], buffered = 0, written = 0, session = null, offset = 0, closed = false, failure = null;

    const take = (n) => {
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      const chunk = all.slice(0, n);
      const rest = all.slice(n);
      parts = rest.length ? [rest] : [];
      buffered = rest.length;
      return chunk;
    };
    const check = (res, what) => {
      if (res.status === 200) return res.json || {};
      throw dbxError(res, what);
    };
    const flush = async (data) => {
      if (!session) {
        const j = check(await self.upload('files/upload_session/start', { close: false }, data), 'upload start');
        if (!j.session_id) throw err('EIO', 'Dropbox did not return an upload session');
        session = j.session_id;
        offset = data.length;
        return;
      }
      const res = await self.upload('files/upload_session/append_v2', { cursor: { session_id: session, offset }, close: false }, data);
      if (res.status !== 200) {
        // A retried append that had already landed: Dropbox reports the offset it expects.
        const e = res.json && res.json.error;
        const correct = e && e.correct_offset !== undefined ? +e.correct_offset : NaN;
        if (!(res.status === 409 && correct === offset + data.length)) throw dbxError(res, 'upload append');
      }
      offset += data.length;
    };

    return {
      chunkSize: () => 4 * 1048576,
      async write(off, buf) {
        if (closed) throw err('EIO', 'Write after close');
        if (failure) throw failure;
        if (off !== written) throw err('EIO', 'Non-sequential write');
        parts.push(buf);
        buffered += buf.length;
        written += buf.length;
        try {
          while (buffered > CHUNK) await flush(take(CHUNK));
        } catch (e) {
          failure = e;
          throw e;
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        if (failure) throw failure;
        // Incomplete (cancelled/failed copy): never commit a partial file. An open
        // upload session simply expires on Dropbox's side.
        if (known && written !== size) { parts = []; return; }
        const rest = take(buffered);
        if (!session) {
          check(await self.upload('files/upload', commit, rest), 'upload');
          return;
        }
        check(await self.upload('files/upload_session/finish', { cursor: { session_id: session, offset }, commit }, rest), 'upload finish');
      },
    };
  }

  async space() {
    try {
      const u = await this.rpc('users/get_space_usage', null, 'space');
      const a = u.allocation || {};
      let total = +a.allocated || 0;
      let used = +u.used || 0;
      if (a['.tag'] === 'team') {
        if (+a.user_within_team_space_allocated > 0) {
          total = +a.user_within_team_space_allocated;
          if (a.user_within_team_space_used_cached !== undefined) used = +a.user_within_team_space_used_cached;
        } else {
          used = +a.used || used;
        }
      }
      if (!(total > 0)) return null;
      return { total, free: Math.max(0, total - used) };
    } catch (e) {
      if (e.code === 'EAUTH') throw e;
      return null;
    }
  }

  async close() {
    // Connections live in the shared keep-alive agent of cloud/http.js (idle ones expire).
  }
}

DropboxBackend.headerJson = headerJson; // for tests
module.exports = DropboxBackend;
