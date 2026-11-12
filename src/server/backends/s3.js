'use strict';
// S3 and S3-compatible storage (AWS, MinIO, Wasabi, Backblaze B2, Cloudflare R2, Ceph, ...).
// Folders are emulated on top of keys with '/': "a/b/" prefixes, plus zero-byte "a/b/" markers.
// With no bucket configured, "/" lists the buckets as folders.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { Readable } = require('stream');
const { URL } = require('url');

const TIMEOUT = 60000; // waiting for response headers
const IDLE = 120000; // idle keep-alive sockets are dropped after this
const MB = 1048576;
const SINGLE_PUT_MAX = 64 * MB;
const COPY_MAX = 5 * 1024 * MB; // CopyObject limit; bigger objects use UploadPartCopy
const EMPTY_SHA = crypto.createHash('sha256').update('').digest('hex');

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// ---- tiny namespace-agnostic XML parser ----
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
const rawText = (node) => (node ? node.text : ''); // keys may start/end with spaces: no trim
const textOf = (node) => rawText(node).trim();
const xmlEsc = (s) => String(s).replace(/[&<>"']/g, (c) => '&' + { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' }[c] + ';');

function errorOf(body) {
  if (!body || !body.length) return null;
  const doc = parseXml(body.toString('utf8'));
  const e = doc.children.find((c) => c.name === 'error');
  if (!e) return null;
  return { code: textOf(child(e, 'code')), message: textOf(child(e, 'message')), region: textOf(child(e, 'region')) };
}

const AUTH_CODES = ['SignatureDoesNotMatch', 'InvalidAccessKeyId', 'InvalidSecurity', 'InvalidToken', 'ExpiredToken',
  'AuthorizationHeaderMalformed', 'InvalidClientTokenId', 'MissingSecurityHeader', 'Unauthorized', 'AccountProblem'];
function s3Error(status, x, what) {
  const code = (x && x.code) || '';
  const msg = (what ? what + ': ' : '') + (code || 'HTTP ' + status) + (x && x.message ? ' - ' + x.message : '');
  if (AUTH_CODES.indexOf(code) >= 0 || status === 401) return err('EAUTH', 'Wrong access key or secret key (' + msg + ')');
  if (code === 'NoSuchKey' || code === 'NoSuchBucket' || code === 'NoSuchUpload' || status === 404) return err('ENOENT', 'Not found (' + msg + ')');
  if (code === 'BucketAlreadyOwnedByYou' || code === 'BucketAlreadyExists' || code === 'PreconditionFailed' || status === 412) return err('EEXIST', 'Already exists (' + msg + ')');
  if (code === 'BucketNotEmpty') return err('ENOTEMPTY', msg);
  if (code === 'EntityTooLarge') return err('EFBIG', msg);
  if (code === 'RequestTimeout' || status === 408 || status === 504) return err('ETIMEDOUT', msg);
  if (status === 403) return err('EACCES', 'Permission denied (' + msg + ')');
  return err('EIO', msg);
}

// ---- paths and SigV4 encoding ----
function segsOf(p) {
  return String(p || '').split('/').filter((s) => s && s !== '.');
}
const uriEnc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encKey = (key) => key.split('/').map(uriEnc).join('/');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest();
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function pool(items, n, fn) {
  let i = 0;
  const run = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

class S3Backend {
  constructor(cfg) {
    this.cfg = cfg || {};
    let ep = String(this.cfg.endpoint || this.cfg.url || '').trim();
    if (!ep && this.cfg.host) ep = (this.cfg.secure === false || (!this.cfg.secure && this.cfg.port && +this.cfg.port !== 443) ? 'http' : 'https') + '://' + this.cfg.host + (this.cfg.port ? ':' + this.cfg.port : '');
    if (!ep) ep = 'https://s3.amazonaws.com';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(ep)) ep = (this.cfg.secure === false ? 'http://' : 'https://') + ep;
    const u = new URL(ep);
    this.region = String(this.cfg.region || '').trim() || 'us-east-1';
    this.secure = u.protocol === 'https:';
    this.hostname = u.hostname.replace(/^\[|\]$/g, '');
    this.port = +u.port || (this.secure ? 443 : 80);
    this.isAws = /(^|\.)amazonaws\.com(\.cn)?$/i.test(this.hostname);
    if (!String(this.cfg.region || '').trim()) {
      // Guess the region from well-known endpoint names (B2/Wasabi/AWS need it to sign).
      const m = /^s3[.-]([a-z]{2}(?:-[a-z]+)+-\d+)\.(?:amazonaws\.com|backblazeb2\.com|wasabisys\.com)$/i.exec(this.hostname);
      if (m) this.region = m[1].toLowerCase();
      else if (/\.r2\.cloudflarestorage\.com$/i.test(this.hostname)) this.region = 'auto';
    }
    if (this.hostname === 's3.amazonaws.com' && this.region !== 'us-east-1') this.hostname = 's3.' + this.region + '.amazonaws.com';
    this.basePath = u.pathname.replace(/\/+$/, '');
    this.pathStyle = this.cfg.pathStyle !== undefined && this.cfg.pathStyle !== null && this.cfg.pathStyle !== '' ? !!this.cfg.pathStyle && this.cfg.pathStyle !== 'false' : !this.isAws;
    this.accessKey = String(this.cfg.accessKey || this.cfg.user || '');
    this.secretKey = String(this.cfg.secretKey || this.cfg.password || '');
    this.bucket = String(this.cfg.bucket || '').replace(/^\/+|\/+$/g, '');
    this.baseSegs = segsOf(this.cfg.path);
    this.insecure = this.cfg.insecure !== false;
    this.skew = 0; // server clock - our clock (TVs often have a wrong clock)
    this.agent = null;
    this.keyCache = null;
  }

  _agent() {
    if (!this.agent) {
      const opts = { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 16, maxFreeSockets: 4, timeout: IDLE };
      this.agent = this.secure ? new https.Agent(Object.assign({ rejectUnauthorized: !this.insecure }, opts)) : new http.Agent(opts);
    }
    return this.agent;
  }

  // generic path -> { bucket, key } ('' key = bucket root)
  loc(p) {
    const segs = this.baseSegs.concat(segsOf(p));
    if (this.bucket) return { bucket: this.bucket, key: segs.join('/') };
    return { bucket: segs[0] || '', key: segs.slice(1).join('/') };
  }

  _virtual(bucket) {
    if (!bucket || this.pathStyle) return false;
    // Bucket names that are not DNS-safe (or contain dots under TLS) only work path-style.
    return /^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bucket);
  }

  // Signed request options. payloadHash: hex, or 'UNSIGNED-PAYLOAD'.
  _build(method, bucket, key, query, headers, payloadHash) {
    const virt = this._virtual(bucket);
    const host = virt ? bucket + '.' + this.hostname : this.hostname;
    let path = this.basePath;
    if (bucket && !virt) path += '/' + uriEnc(bucket);
    if (key) path += '/' + encKey(key);
    else if (!bucket || virt) path += '/';
    const q = Object.keys(query || {}).filter((k) => query[k] !== undefined && query[k] !== null)
      .map((k) => [uriEnc(k), uriEnc(String(query[k]))]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
      .map((kv) => kv[0] + '=' + kv[1]).join('&');
    const now = new Date(Date.now() + this.skew).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = now.slice(0, 8);
    const hostHeader = host.indexOf(':') >= 0 ? '[' + host + ']' : host;
    const h = Object.assign({}, headers, {
      host: hostHeader + ((this.secure && this.port === 443) || (!this.secure && this.port === 80) ? '' : ':' + this.port),
      'x-amz-date': now,
      'x-amz-content-sha256': payloadHash,
    });
    const names = Object.keys(h).map((k) => k.toLowerCase());
    const lower = {};
    Object.keys(h).forEach((k) => { lower[k.toLowerCase()] = String(h[k]).trim().replace(/\s+/g, ' '); });
    const signed = names.filter((n) => n === 'host' || n === 'content-md5' || n === 'content-type' || n.indexOf('x-amz-') === 0).sort();
    const canonical = [method, path, q, signed.map((n) => n + ':' + lower[n] + '\n').join(''), signed.join(';'), payloadHash].join('\n');
    const scope = day + '/' + this.region + '/s3/aws4_request';
    const toSign = ['AWS4-HMAC-SHA256', now, scope, sha256hex(canonical)].join('\n');
    if (!this.keyCache || this.keyCache.id !== scope + this.secretKey) {
      const k = hmac(hmac(hmac(hmac('AWS4' + this.secretKey, day), this.region), 's3'), 'aws4_request');
      this.keyCache = { id: scope + this.secretKey, key: k };
    }
    const sig = crypto.createHmac('sha256', this.keyCache.key).update(toSign, 'utf8').digest('hex');
    h.Authorization = 'AWS4-HMAC-SHA256 Credential=' + this.accessKey + '/' + scope + ', SignedHeaders=' + signed.join(';') + ', Signature=' + sig;
    return {
      host: host, port: this.port, method, path: path + (q ? '?' + q : ''), headers: h, agent: this._agent(),
      servername: this.secure && !/^[\d.]+$|:/.test(host) ? host : undefined,
    };
  }

  _raw(opts, body) {
    return new Promise((resolve, reject) => {
      const req = (this.secure ? https : http).request(opts);
      const timer = setTimeout(() => req.destroy(err('ETIMEDOUT', 'S3 server did not answer')), TIMEOUT);
      req.on('response', (res) => { clearTimeout(timer); resolve({ req, res }); });
      req.on('error', (e) => { clearTimeout(timer); reject(e); });
      req.end(body);
    });
  }

  _noteClock(res) {
    const d = Date.parse(res.headers.date);
    if (!d) return false;
    const diff = d - Date.now();
    if (Math.abs(diff - this.skew) > 60000) { this.skew = diff; return true; }
    return false;
  }

  // Signed request with retries (stale socket, wrong region, clock skew, 5xx).
  // opts: { query, headers, body (Buffer|string), stream, what }
  async request(method, bucket, key, opts) {
    opts = opts || {};
    const body = opts.body === undefined ? undefined : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');
    let tries = 0;
    for (;;) {
      tries++;
      const headers = Object.assign({}, opts.headers);
      if (body) headers['Content-Length'] = body.length;
      else if (method !== 'GET' && method !== 'HEAD') headers['Content-Length'] = 0;
      const ro = this._build(method, bucket, key, opts.query, headers, body ? (opts.unsigned ? 'UNSIGNED-PAYLOAD' : sha256hex(body)) : EMPTY_SHA);
      let req, res;
      try {
        ({ req, res } = await this._raw(ro, body));
      } catch (e) {
        if (tries < 3 && (e.code === 'ECONNRESET' || e.code === 'EPIPE')) continue;
        throw e;
      }
      const st = res.statusCode;
      const clockMoved = this._noteClock(res);
      const regionHdr = res.headers['x-amz-bucket-region'];
      if (opts.stream && st < 300) return { status: st, headers: res.headers, res, req };
      const parts = [];
      await new Promise((resolve, reject) => {
        res.on('data', (d) => parts.push(d));
        res.on('end', resolve);
        res.on('error', reject);
        res.on('aborted', () => reject(err('ECONNRESET', 'Connection closed by server')));
      });
      const buf = Buffer.concat(parts);
      if (st >= 300 && tries < 4) {
        const x = errorOf(buf) || {};
        const region = regionHdr || x.region;
        if ((st === 301 || st === 400 || st === 403) && region && region !== this.region && (x.code !== 'SignatureDoesNotMatch')) {
          this.region = region;
          if (this.isAws && /^s3[.-]/.test(this.hostname)) this.hostname = region === 'us-east-1' ? 's3.amazonaws.com' : 's3.' + region + '.amazonaws.com';
          continue;
        }
        if (st === 403 && (x.code === 'RequestTimeTooSkewed' || (clockMoved && !x.code))) continue;
        if ((st === 500 || st === 503 || x.code === 'SlowDown' || x.code === 'InternalError') && tries < 3) {
          await new Promise((r) => setTimeout(r, 300 * tries));
          continue;
        }
      }
      return { status: st, headers: res.headers, body: buf };
    }
  }

  async _ok(method, bucket, key, opts) {
    const r = await this.request(method, bucket, key, opts);
    if (r.status >= 300) throw s3Error(r.status, errorOf(r.body), (opts && opts.what) || method);
    const x = r.body && r.status === 200 ? errorOf(r.body) : null; // CopyObject/Complete can fail with 200
    if (x) throw s3Error(500, x, (opts && opts.what) || method);
    return r;
  }

  // ListObjectsV2, all pages. Returns { prefixes: [str], objects: [{ key, size, mtime }] }.
  async _listAll(bucket, prefix, delimiter, limit) {
    const out = { prefixes: [], objects: [] };
    let token;
    do {
      const query = { 'list-type': '2', prefix, delimiter, 'continuation-token': token, 'max-keys': String(limit && limit < 1000 ? limit : 1000) };
      const r = await this._ok('GET', bucket, '', { query, what: 'List' });
      const doc = parseXml(r.body.toString('utf8'));
      const top = doc.children[0] || doc;
      for (const c of findAll(top, 'contents')) {
        out.objects.push({ key: rawText(child(c, 'key')), size: parseInt(textOf(child(c, 'size')), 10) || 0, mtime: Date.parse(textOf(child(c, 'lastmodified'))) || 0 });
      }
      for (const c of findAll(top, 'commonprefixes')) out.prefixes.push(rawText(child(c, 'prefix')));
      token = textOf(child(top, 'istruncated')) === 'true' ? rawText(child(top, 'nextcontinuationtoken')) : null;
      if (limit && out.objects.length + out.prefixes.length >= limit) break;
    } while (token);
    return out;
  }

  async _head(bucket, key) {
    const r = await this.request('HEAD', bucket, key, {});
    if (r.status === 404) return null;
    if (r.status >= 300) throw s3Error(r.status, null, 'HEAD');
    return { size: parseInt(r.headers['content-length'], 10) || 0, mtime: Date.parse(r.headers['last-modified']) || 0 };
  }

  async _prefixExists(bucket, key) {
    const l = await this._listAll(bucket, key + '/', undefined, 1);
    return l.objects.length > 0 || l.prefixes.length > 0;
  }

  async test() {
    if (this.bucket) {
      const r = await this._ok('GET', this.bucket, '', { query: { 'list-type': '2', 'max-keys': '1', prefix: this.baseSegs.length ? this.baseSegs.join('/') + '/' : undefined }, what: 'List' });
      return { server: r.headers.server || 'S3', bucket: this.bucket, region: this.region, pathStyle: this.pathStyle, tls: this.secure };
    }
    const r = await this._ok('GET', '', '', { what: 'ListBuckets' });
    return { server: r.headers.server || 'S3', buckets: findAll(parseXml(r.body.toString('utf8')), 'bucket').length, region: this.region, tls: this.secure };
  }

  async list(p) {
    const { bucket, key } = this.loc(p);
    if (!bucket) {
      const r = await this._ok('GET', '', '', { what: 'ListBuckets' });
      return findAll(parseXml(r.body.toString('utf8')), 'bucket').map((b) => {
        const name = textOf(child(b, 'name'));
        return { name, isDirectory: true, size: 0, mtime: Date.parse(textOf(child(b, 'creationdate'))) || 0, hidden: name[0] === '.' };
      }).filter((e) => e.name);
    }
    const prefix = key ? key + '/' : '';
    const l = await this._listAll(bucket, prefix, '/');
    const out = [];
    const seen = new Set();
    for (const pr of l.prefixes) {
      const name = pr.slice(prefix.length).replace(/\/+$/, '');
      if (!name || name.indexOf('/') >= 0 || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, isDirectory: true, size: 0, mtime: 0, hidden: name[0] === '.' });
    }
    for (const o of l.objects) {
      const name = o.key.slice(prefix.length);
      if (!name || name.indexOf('/') >= 0 || seen.has(name)) continue; // the folder's own marker
      seen.add(name);
      out.push({ name, isDirectory: false, size: o.size, mtime: o.mtime, hidden: name[0] === '.' });
    }
    if (key && !out.length && !l.objects.length && !(await this._head(bucket, key + '/'))) {
      if (await this._head(bucket, key)) throw err('ENOTDIR', 'Not a folder');
      throw err('ENOENT', 'Folder not found');
    }
    return out;
  }

  async stat(p) {
    const { bucket, key } = this.loc(p);
    if (!bucket || (!key && this.bucket)) return { isDirectory: true, size: 0, mtime: 0 };
    if (!key) {
      const r = await this.request('HEAD', bucket, '', {});
      if (r.status === 404) throw err('ENOENT', 'No such bucket');
      if (r.status >= 300 && r.status !== 403) throw s3Error(r.status, null, 'HEAD bucket');
      return { isDirectory: true, size: 0, mtime: 0, isShare: true };
    }
    const h = await this._head(bucket, key);
    if (h) return { isDirectory: false, size: h.size, mtime: h.mtime };
    if (await this._prefixExists(bucket, key)) return { isDirectory: true, size: 0, mtime: 0 };
    throw err('ENOENT', 'Not found');
  }

  createReadStream(p, opts) {
    opts = opts || {};
    const { bucket, key } = this.loc(p);
    const start = Math.max(0, +opts.start || 0);
    const end = opts.end !== undefined && opts.end !== null ? +opts.end : undefined;
    let res = null, req = null, skip = 0, ignoredRange = false, remaining = end !== undefined ? end - start + 1 : Infinity, done = false;
    const out = new Readable({
      read() { if (res) res.resume(); },
      destroy(e, cb) { done = true; if (req) req.destroy(); cb(e); },
    });
    if (remaining <= 0 || !key) {
      if (!key) process.nextTick(() => out.destroy(err('EISDIR', 'Is a folder')));
      else out.push(null);
      return out;
    }
    const headers = {};
    if (start > 0 || end !== undefined) headers.Range = 'bytes=' + start + '-' + (end !== undefined ? end : '');
    const fail = (e) => { if (!done) { done = true; out.destroy(e); } };
    this.request('GET', bucket, key, { headers, stream: true }).then((r) => {
      if (!r.res) {
        if (r.status === 416) { done = true; out.push(null); return; }
        fail(s3Error(r.status, errorOf(r.body), 'GET'));
        return;
      }
      req = r.req; res = r.res;
      if (done) { req.destroy(); return; }
      if (r.status === 200 && headers.Range) { skip = start; ignoredRange = true; }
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
          if (ignoredRange) req.destroy();
          else res.resume();
          return;
        }
        remaining -= d.length;
        if (!out.push(d)) res.pause();
      });
      res.on('end', () => { if (!done) { done = true; out.push(null); } });
      res.on('aborted', () => fail(err('ECONNRESET', 'Connection closed by server')));
      res.on('close', () => { if (!res.complete) fail(err('ECONNRESET', 'Connection closed by server')); });
      res.on('error', fail);
    }, fail);
    return out;
  }

  async readFile(p, max) {
    const { bucket, key } = this.loc(p);
    if (!key) throw err('EISDIR', 'Is a folder');
    const r = await this.request('GET', bucket, key, { stream: true });
    if (!r.res) throw s3Error(r.status, errorOf(r.body), 'GET');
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
    const { bucket, key } = this.loc(p);
    if (!bucket) throw err('EEXIST', 'Root exists');
    if (!key) {
      if (this.bucket) throw err('EEXIST', 'Root exists');
      // No bucket configured: a folder at the top level is a new bucket.
      const body = this.region !== 'us-east-1' && this.region !== 'auto'
        ? '<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>' + xmlEsc(this.region) + '</LocationConstraint></CreateBucketConfiguration>'
        : undefined;
      await this._ok('PUT', bucket, '', { body, what: 'CreateBucket' });
      return;
    }
    if (await this._head(bucket, key)) throw err('EEXIST', 'A file with this name exists');
    if (await this._prefixExists(bucket, key)) throw err('EEXIST', 'Already exists');
    await this._ok('PUT', bucket, key + '/', { body: Buffer.alloc(0), what: 'PUT' });
  }

  // Every key that makes up path p: the object itself and/or everything under "p/".
  async _keysOf(bucket, key) {
    const keys = (await this._listAll(bucket, key + '/')).objects;
    const h = await this._head(bucket, key);
    if (h) keys.unshift({ key, size: h.size, file: true });
    return keys;
  }

  async _deleteKeys(bucket, keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      if (!this.noBatchDelete) {
        const xml = '<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>' +
          batch.map((k) => '<Object><Key>' + xmlEsc(k) + '</Key></Object>').join('') + '</Delete>';
        const body = Buffer.from(xml, 'utf8');
        const r = await this.request('POST', bucket, '', { query: { delete: '' }, body, headers: { 'Content-MD5': crypto.createHash('md5').update(body).digest('base64'), 'Content-Type': 'application/xml' } });
        const x = errorOf(r.body);
        if (r.status < 300 && !x) {
          const failed = findAll(parseXml(r.body.toString('utf8')), 'error');
          if (failed.length) throw s3Error(403, { code: textOf(child(failed[0], 'code')), message: textOf(child(failed[0], 'key')) }, 'Delete');
          continue;
        }
        if (!(r.status === 501 || r.status === 405 || (x && /NotImplemented|MalformedXML|InvalidArgument|InvalidRequest/.test(x.code)))) throw s3Error(r.status, x, 'Delete');
        this.noBatchDelete = true; // e.g. GCS interop: fall back to one by one
      }
      await pool(batch, 8, async (k) => {
        const r = await this.request('DELETE', bucket, k, {});
        if (r.status >= 300 && r.status !== 404) throw s3Error(r.status, errorOf(r.body), 'DELETE');
      });
    }
  }

  async remove(p) {
    const { bucket, key } = this.loc(p);
    if (!key) throw err('EPERM', 'Cannot delete a bucket');
    const keys = await this._keysOf(bucket, key);
    if (!keys.length) throw err('ENOENT', 'Not found');
    await this._deleteKeys(bucket, keys.map((k) => k.key));
  }

  async _copy(sb, sk, db, dk, size) {
    const source = '/' + sb + '/' + encKey(sk);
    if (size <= (this.copyMax || COPY_MAX)) {
      await this._ok('PUT', db, dk, { headers: { 'x-amz-copy-source': source }, what: 'Copy' });
      return;
    }
    // > 5 GB: multipart copy in 512 MB ranges.
    const init = await this._ok('POST', db, dk, { query: { uploads: '' }, what: 'Copy' });
    const uploadId = textOf(findAll(parseXml(init.body.toString('utf8')), 'uploadid')[0]);
    const part = this.copyPart || 512 * MB;
    const ranges = [];
    for (let o = 0; o < size; o += part) ranges.push([o, Math.min(size, o + part) - 1]);
    const etags = [];
    try {
      await pool(ranges, 4, async (rg, k) => {
        const r = await this._ok('PUT', db, dk, { query: { partNumber: String(k + 1), uploadId }, headers: { 'x-amz-copy-source': source, 'x-amz-copy-source-range': 'bytes=' + rg[0] + '-' + rg[1] }, what: 'Copy' });
        etags[k] = textOf(findAll(parseXml(r.body.toString('utf8')), 'etag')[0]);
      });
      await this._complete(db, dk, uploadId, etags);
    } catch (e) {
      this.request('DELETE', db, dk, { query: { uploadId } }).catch(() => {});
      throw e;
    }
  }

  _complete(bucket, key, uploadId, etags) {
    const xml = '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      etags.map((t, i) => '<Part><PartNumber>' + (i + 1) + '</PartNumber><ETag>' + xmlEsc(t) + '</ETag></Part>').join('') + '</CompleteMultipartUpload>';
    return this._ok('POST', bucket, key, { query: { uploadId }, body: xml, headers: { 'Content-Type': 'application/xml' }, what: 'CompleteMultipartUpload' });
  }

  async rename(from, to) {
    const a = this.loc(from), b = this.loc(to);
    if (!a.key || !b.key) throw err('EPERM', 'Cannot rename a bucket');
    if (a.bucket === b.bucket && (b.key === a.key || b.key.indexOf(a.key + '/') === 0)) throw err('EINVAL', 'Cannot move a folder into itself');
    if ((await this._head(b.bucket, b.key)) || (await this._prefixExists(b.bucket, b.key))) throw err('EEXIST', 'Target already exists');
    const keys = await this._keysOf(a.bucket, a.key);
    if (!keys.length) throw err('ENOENT', 'Not found');
    await pool(keys, 4, (k) => this._copy(a.bucket, k.key, b.bucket, k.file ? b.key : b.key + k.key.slice(a.key.length), k.size));
    await this._deleteKeys(a.bucket, keys.map((k) => k.key));
  }

  canRename(from, to) {
    return !!this.loc(from).key && !!this.loc(to).key;
  }

  async openWrite(p, overwrite, size) {
    const { bucket, key } = this.loc(p);
    if (!key) throw err('EPERM', 'Invalid path');
    // HEAD first: the EEXIST check, and it settles region/clock before the body is sent.
    if ((await this._head(bucket, key)) && !overwrite) throw err('EEXIST', 'Already exists');
    const known = typeof size === 'number' && size >= 0;
    if (known && size <= SINGLE_PUT_MAX) return this._singlePut(bucket, key, size);
    return this._multipart(bucket, key, known ? size : undefined);
  }

  // One streaming PUT with Content-Length (UNSIGNED-PAYLOAD).
  _singlePut(bucket, key, size) {
    const self = this;
    let req = null, response = null, failure = null, written = 0, closed = false;
    const start = () => {
      req = (self.secure ? https : http).request(self._build('PUT', bucket, key, null, { 'Content-Length': size, 'Content-Type': 'application/octet-stream' }, 'UNSIGNED-PAYLOAD'));
      response = new Promise((resolve) => {
        req.on('response', (res) => {
          const parts = [];
          res.on('data', (d) => parts.push(d));
          res.on('end', () => {
            const body = Buffer.concat(parts);
            if (res.statusCode >= 300) failure = failure || s3Error(res.statusCode, errorOf(body), 'PUT');
            resolve({ status: res.statusCode });
          });
          res.on('aborted', () => resolve({ error: err('ECONNRESET', 'Connection closed by server') }));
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
      chunkSize: () => MB,
      async write(offset, buf) {
        if (closed) throw err('EIO', 'Write after close');
        if (offset !== written) throw err('EIO', 'Non-sequential write');
        if (written + buf.length > size) throw err('EIO', 'More data than announced');
        if (!req) start();
        if (failure) throw failure;
        written += buf.length;
        if (!req.write(buf)) await waitDrain();
        if (failure) throw failure;
      },
      async close() {
        if (closed) return;
        closed = true;
        if (written !== size) { if (req) req.destroy(); return; } // cancelled/failed: commit nothing
        if (!req) start();
        req.end();
        const r = await response;
        if (failure) throw failure;
        if (r.error) throw r.error;
      },
    };
  }

  // Multipart upload; parts go up two at a time while the next one fills.
  _multipart(bucket, key, size) {
    const self = this;
    // <= 10000 parts: grow the part size for huge (or unknown-size) files.
    const fixed = size !== undefined ? Math.max(8 * MB, Math.ceil(size / 9000 / MB) * MB) : 0;
    const partSize = (n) => fixed || (n <= 1000 ? 8 * MB : n <= 2000 ? 64 * MB : 512 * MB);
    let bufs = [], buffered = 0, written = 0, closed = false, failure = null, uploadId = null;
    const etags = [];
    const inflight = new Set();
    const upload = async (n, body) => {
      if (!uploadId) {
        const init = await self._ok('POST', bucket, key, { query: { uploads: '' }, headers: { 'Content-Type': 'application/octet-stream' }, what: 'CreateMultipartUpload' });
        uploadId = textOf(findAll(parseXml(init.body.toString('utf8')), 'uploadid')[0]);
        if (!uploadId) throw err('EIO', 'No UploadId from server');
      }
      const r = await self._ok('PUT', bucket, key, { query: { partNumber: String(n), uploadId }, body, unsigned: true, what: 'UploadPart' });
      etags[n - 1] = r.headers.etag;
    };
    const take = (len) => {
      const all = Buffer.concat(bufs);
      bufs = len < all.length ? [all.slice(len)] : [];
      buffered = all.length - len;
      return all.slice(0, len);
    };
    let partNo = 0;
    let initP = null; // the first part creates the upload; others wait for it
    const send = (body) => {
      const n = ++partNo;
      const run = (initP ? initP.then(() => upload(n, body)) : upload(n, body));
      if (!initP) initP = run.catch(() => {});
      const pr = run.catch((e) => { failure = failure || e; }).then(() => inflight.delete(pr));
      inflight.add(pr);
    };
    const abort = () => { if (uploadId) self.request('DELETE', bucket, key, { query: { uploadId } }).catch(() => {}); };
    return {
      chunkSize: () => MB,
      async write(offset, buf) {
        if (closed) throw err('EIO', 'Write after close');
        if (offset !== written) throw err('EIO', 'Non-sequential write');
        if (failure) throw failure;
        bufs.push(buf);
        buffered += buf.length;
        written += buf.length;
        while (buffered >= partSize(partNo + 1)) {
          while (inflight.size >= 2) await Promise.race(inflight);
          if (failure) throw failure;
          send(take(partSize(partNo + 1)));
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        if (failure || (size !== undefined && written !== size)) {
          await Promise.all(inflight);
          abort();
          if (failure) throw failure;
          return; // cancelled/failed copy: commit nothing
        }
        if (!partNo) {
          // Small file of unknown size: plain PUT.
          await self._ok('PUT', bucket, key, { body: take(buffered), unsigned: true, headers: { 'Content-Type': 'application/octet-stream' }, what: 'PUT' });
          return;
        }
        if (buffered) send(take(buffered));
        await Promise.all(inflight);
        if (failure) { abort(); throw failure; }
        try {
          await self._complete(bucket, key, uploadId, etags);
        } catch (e) {
          abort();
          throw e;
        }
      },
    };
  }

  async space() {
    return null;
  }

  async close() {
    if (this.agent) {
      this.agent.destroy();
      this.agent = null;
    }
  }
}

module.exports = S3Backend;
