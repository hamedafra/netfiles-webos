'use strict';
// Read-only DLNA / UPnP MediaServer backend. Browses the ContentDirectory
// service over SOAP, maps the DIDL-Lite tree onto generic paths ('/' is
// ObjectID 0) and streams items from their <res> URLs with HTTP Range.
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const os = require('os');
const { Readable } = require('stream');
const { URL } = require('url');

const CDS = 'urn:schemas-upnp-org:service:ContentDirectory:1';
const MEDIA_SERVER = 'urn:schemas-upnp-org:device:MediaServer:1';
const CACHE_MS = 60000;
const PAGE = 200;
const MAX_ENTRIES = 50000;
const SOAP_TIMEOUT = 15000;
const STREAM_TIMEOUT = 30000;

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// ---------------------------------------------------------------- XML helpers

function unescapeXml(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (m, ent) => {
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'amp') return '&';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    const cp = ent[1] === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
    try { return String.fromCodePoint(cp); } catch (e) { return m; }
  });
}

// Text content of an element (namespace prefix ignored), CDATA-aware.
function textOf(xml, tag) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?' + tag + '\\s*>', 'i');
  const m = re.exec(xml);
  if (!m) return null;
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(m[1]);
  return cdata ? cdata[1] : unescapeXml(m[1]).trim();
}

function attrsOf(s) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(s))) {
    const key = m[1].replace(/^[\w.-]+:/, '');
    out[key] = unescapeXml(m[2] !== undefined ? m[2] : m[3]);
  }
  return out;
}

// All elements of a given local name: [{ attrs, body }]
function elements(xml, tag) {
  const out = [];
  const re = new RegExp('<((?:[\\w.-]+:)?' + tag + ')(\\s[^>]*?)?(/>|>([\\s\\S]*?)</\\1\\s*>)', 'gi');
  let m;
  while ((m = re.exec(xml))) out.push({ attrs: attrsOf(m[2] || ''), body: m[4] || '' });
  return out;
}

// ------------------------------------------------------------- file naming

const MIME_EXT = {
  'video/mp4': '.mp4', 'video/x-matroska': '.mkv', 'video/matroska': '.mkv', 'video/x-mkv': '.mkv',
  'video/avi': '.avi', 'video/x-msvideo': '.avi', 'video/divx': '.avi', 'video/quicktime': '.mov',
  'video/x-ms-wmv': '.wmv', 'video/x-flv': '.flv', 'video/webm': '.webm', 'video/mpeg': '.mpg',
  'video/mp2t': '.ts', 'video/vnd.dlna.mpeg-tts': '.ts', 'video/3gpp': '.3gp', 'video/x-m4v': '.m4v',
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
  'audio/flac': '.flac', 'audio/x-flac': '.flac', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/l16': '.wav',
  'audio/ogg': '.ogg', 'audio/x-ms-wma': '.wma', 'audio/opus': '.opus',
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/bmp': '.bmp', 'image/webp': '.webp',
  'image/heic': '.heic', 'text/srt': '.srt', 'application/x-subrip': '.srt', 'text/vtt': '.vtt',
};

function extFor(url, protocolInfo) {
  try {
    const p = decodeURIComponent(new URL(url).pathname);
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(p);
    if (m && !/^(php|cgi|asp|aspx|jsp|do|dll|exe)$/i.test(m[1])) return '.' + m[1].toLowerCase();
  } catch (e) { /* bad url */ }
  const mime = String(protocolInfo || '').split(':')[2];
  return (mime && MIME_EXT[mime.toLowerCase().split(';')[0]]) || '';
}

function parseDuration(s) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s || '');
  return m ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) : undefined;
}

function cleanName(s) {
  return String(s || '').replace(/[\/\\\x00-\x1f]/g, '_').replace(/^\s+|\s+$/g, '');
}

const MEDIA_EXTS = new Set(Object.keys(MIME_EXT).map((k) => MIME_EXT[k]).concat([
  '.mpeg', '.m2ts', '.mts', '.vob', '.ogv', '.rmvb', '.rm', '.asf', '.f4v', '.mpg4', '.alac', '.aiff', '.ape',
  '.mka', '.ac3', '.dts', '.jpeg', '.tif', '.tiff', '.ass', '.ssa', '.sub', '.idx', '.smi',
]));

// True when the title already ends in a recognised media extension.
function hasMediaExt(name) {
  const m = /(\.[A-Za-z0-9]{1,5})$/.exec(name);
  return !!m && MEDIA_EXTS.has(m[1].toLowerCase());
}

function splitExt(name) {
  const m = /^(.+?)(\.[A-Za-z0-9]{1,5})$/.exec(name);
  return m ? [m[1], m[2]] : [name, ''];
}

// Parses a DIDL-Lite document into listing entries (names not yet unique).
function parseDidl(didl) {
  const out = [];
  const re = /<((?:[\w.-]+:)?(container|item))(\s[^>]*?)?(\/>|>([\s\S]*?)<\/\1\s*>)/gi;
  let m;
  while ((m = re.exec(didl))) {
    const isDir = m[2].toLowerCase() === 'container';
    const attrs = attrsOf(m[3] || '');
    const body = m[5] || '';
    const title = cleanName(textOf(body, 'title')) || attrs.id || 'untitled';
    const date = textOf(body, 'date');
    const t = date ? Date.parse(date) : NaN;
    const e = {
      name: title, id: attrs.id, isDirectory: isDir, size: 0, mtime: isFinite(t) ? t : 0,
      cls: textOf(body, 'class') || '',
    };
    if (isDir) {
      if (attrs.childCount !== undefined) e.childCount = +attrs.childCount || 0;
    } else {
      // Pick the first HTTP resource that is not a transcode (DLNA.ORG_CI=1).
      const res = elements(body, 'res')
        .map((r) => ({ url: unescapeXml(r.body).trim(), a: r.attrs }))
        .filter((r) => /^https?:\/\//i.test(r.url));
      const pick = res.find((r) => !/DLNA\.ORG_CI=1/.test(r.a.protocolInfo || '') && !/^image\//i.test(((r.a.protocolInfo || '').split(':')[2]) || '') ) ||
        res.find((r) => !/DLNA\.ORG_CI=1/.test(r.a.protocolInfo || '')) || res[0];
      if (!pick) continue; // nothing playable
      e.url = pick.url;
      e.protocolInfo = pick.a.protocolInfo || '';
      e.mime = (e.protocolInfo.split(':')[2] || '').toLowerCase() || undefined;
      e.size = +pick.a.size || 0;
      const d = parseDuration(pick.a.duration);
      if (d !== undefined) e.duration = d;
      if (pick.a.resolution) e.resolution = pick.a.resolution;
      const ext = extFor(e.url, e.protocolInfo);
      if (ext && !hasMediaExt(e.name)) e.name += ext;
    }
    e.hidden = e.name[0] === '.';
    out.push(e);
  }
  return out;
}

function uniquify(entries) {
  const used = new Set();
  for (const e of entries) {
    let name = e.name;
    if (used.has(name.toLowerCase())) {
      const parts = e.isDirectory ? [name, ''] : splitExt(name);
      for (let n = 2; ; n++) {
        name = parts[0] + ' (' + n + ')' + parts[1];
        if (!used.has(name.toLowerCase())) break;
      }
      e.name = name;
    }
    used.add(name.toLowerCase());
  }
  return entries;
}

// ------------------------------------------------------------------- HTTP

function mod(u) { return u.protocol === 'https:' ? https : http; }

function netError(e) {
  if (e && e.code) return e;
  return err('EIO', (e && e.message) || String(e));
}

function request(url, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(err('EIO', 'Invalid URL ' + url)); }
    const req = mod(u).request({
      protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method: opts.method || 'GET', headers: opts.headers || {}, agent: opts.agent,
    }, (res) => {
      const parts = [];
      let len = 0;
      res.on('data', (d) => {
        len += d.length;
        if (len > (opts.max || 32 * 1048576)) { req.abort(); reject(err('EFBIG', 'Response too large')); return; }
        parts.push(d);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', (e) => reject(netError(e)));
    });
    req.setTimeout(opts.timeout || SOAP_TIMEOUT, () => { req.abort(); reject(err('ETIMEDOUT', 'Timed out: ' + url)); });
    req.on('error', (e) => reject(netError(e)));
    req.end(opts.body);
  });
}

async function fetchDescription(location, agent, timeout) {
  const r = await request(location, { agent, timeout: timeout || 8000, max: 1048576 });
  if (r.status !== 200) throw err(r.status === 404 ? 'ENOENT' : 'EIO', 'Description: HTTP ' + r.status);
  const xml = r.body.toString('utf8');
  if (!/<root[\s>]/i.test(xml) && !/<device[\s>]/i.test(xml)) throw err('EIO', 'Not a UPnP device description');
  const base = textOf(xml, 'URLBase') || location;
  const dev = xml;
  let control = null;
  for (const s of elements(xml, 'service')) {
    const type = textOf(s.body, 'serviceType') || '';
    if (/:service:ContentDirectory:/i.test(type)) {
      control = new URL(textOf(s.body, 'controlURL') || '', base).toString();
      break;
    }
  }
  return {
    friendlyName: textOf(dev, 'friendlyName') || '',
    udn: textOf(dev, 'UDN') || '',
    deviceType: textOf(dev, 'deviceType') || '',
    manufacturer: textOf(dev, 'manufacturer') || '',
    modelName: textOf(dev, 'modelName') || '',
    server: r.headers.server || '',
    control,
    cdsType: (elements(xml, 'service').map((s) => textOf(s.body, 'serviceType') || '').find((t) => /ContentDirectory/i.test(t))) || CDS,
  };
}

// ---------------------------------------------------------------- backend

class DLNABackend {
  constructor(cfg) {
    this.cfg = cfg || {};
    this.location = this.cfg.location || this.cfg.url;
    if (!this.location && this.cfg.host) this.location = 'http://' + this.cfg.host + (this.cfg.port ? ':' + this.cfg.port : '') + '/description.xml';
    this.cache = new Map(); // objectID -> { at, entries, byName }
    this.pending = new Map(); // objectID -> Promise
    this.desc = null;
    this.newAgent();
  }

  newAgent() {
    const opts = { keepAlive: true, maxSockets: 8, keepAliveMsecs: 10000 };
    this.httpAgent = new http.Agent(opts);
    this.httpsAgent = new https.Agent(opts);
  }

  agentFor(url) { return /^https:/i.test(url) ? this.httpsAgent : this.httpAgent; }

  async description() {
    if (this.desc) return this.desc;
    if (!this.location) throw err('EIO', 'No device description URL (location)');
    const d = await fetchDescription(this.location, this.agentFor(this.location));
    if (!d.control) throw err('EIO', 'Device has no ContentDirectory service');
    this.desc = d;
    return d;
  }

  async browse(objectId, start, count) {
    const d = await this.description();
    const body = '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      '<s:Body><u:Browse xmlns:u="' + d.cdsType + '">' +
      '<ObjectID>' + String(objectId).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</ObjectID>' +
      '<BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter>' +
      '<StartingIndex>' + start + '</StartingIndex><RequestedCount>' + count + '</RequestedCount>' +
      '<SortCriteria></SortCriteria></u:Browse></s:Body></s:Envelope>';
    const buf = Buffer.from(body, 'utf8');
    const r = await request(d.control, {
      method: 'POST', body: buf, agent: this.agentFor(d.control),
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        'Content-Length': buf.length,
        SOAPACTION: '"' + d.cdsType + '#Browse"',
        'User-Agent': 'Netfiles/1.0 UPnP/1.0 DLNADOC/1.50',
      },
    });
    const xml = r.body.toString('utf8');
    if (r.status !== 200) {
      const code = textOf(xml, 'errorCode');
      if (code === '701' || code === '710') throw err('ENOENT', 'No such object');
      if (r.status === 401 || r.status === 403) throw err('EACCES', 'Browse: HTTP ' + r.status);
      throw err('EIO', 'Browse failed: HTTP ' + r.status + (code ? ' UPnP ' + code + ' ' + (textOf(xml, 'errorDescription') || '') : ''));
    }
    const result = textOf(xml, 'Result') || '';
    return {
      entries: parseDidl(result),
      returned: +(textOf(xml, 'NumberReturned') || 0),
      total: +(textOf(xml, 'TotalMatches') || 0),
    };
  }

  async listId(objectId) {
    const c = this.cache.get(objectId);
    if (c && Date.now() - c.at < CACHE_MS) return c;
    if (this.pending.has(objectId)) return this.pending.get(objectId);
    const p = (async () => {
      const entries = [];
      let start = 0;
      for (;;) {
        const page = await this.browse(objectId, start, PAGE);
        for (const e of page.entries) entries.push(e);
        const got = page.returned || page.entries.length;
        start += got;
        if (!got || (page.total && start >= page.total) || start >= MAX_ENTRIES) break;
      }
      uniquify(entries);
      const byName = new Map();
      for (const e of entries) byName.set(e.name, e);
      const val = { at: Date.now(), entries, byName };
      this.cache.set(objectId, val);
      if (this.cache.size > 500) {
        for (const [k, v] of this.cache) if (Date.now() - v.at >= CACHE_MS) this.cache.delete(k);
      }
      return val;
    })();
    this.pending.set(objectId, p);
    try { return await p; } finally { this.pending.delete(objectId); }
  }

  // Resolves a generic path to its DIDL entry; '/' is the root container.
  async resolve(p) {
    const segs = String(p || '').split('/').filter(Boolean);
    let cur = { id: '0', isDirectory: true, name: '', size: 0, mtime: 0 };
    for (const seg of segs) {
      if (!cur.isDirectory) throw err('ENOENT', 'Not a folder: ' + p);
      const l = await this.listId(cur.id);
      let next = l.byName.get(seg);
      if (!next) {
        const low = seg.toLowerCase();
        next = l.entries.find((e) => e.name.toLowerCase() === low);
      }
      if (!next) throw err('ENOENT', 'Not found: ' + p);
      cur = next;
    }
    return cur;
  }

  async test() {
    this.desc = null;
    const d = await this.description();
    const root = await this.listId('0');
    return { server: d.server, name: d.friendlyName, model: [d.manufacturer, d.modelName].filter(Boolean).join(' '), udn: d.udn, folders: root.entries.length, readonly: true };
  }

  async list(p) {
    const e = await this.resolve(p);
    if (!e.isDirectory) throw err('ENOTDIR', 'Not a folder: ' + p);
    const l = await this.listId(e.id);
    return l.entries.map((x) => {
      const o = { name: x.name, isDirectory: x.isDirectory, size: x.size, mtime: x.mtime, hidden: x.hidden };
      if (x.duration !== undefined) o.duration = x.duration;
      if (x.mime) o.mime = x.mime;
      if (x.resolution) o.resolution = x.resolution;
      return o;
    });
  }

  async stat(p) {
    const e = await this.resolve(p);
    const o = { isDirectory: e.isDirectory, size: e.size || 0, mtime: e.mtime || 0 };
    if (e.duration !== undefined) o.duration = e.duration;
    if (e.mime) o.mime = e.mime;
    return o;
  }

  createReadStream(p, opts) {
    opts = opts || {};
    const start = Math.max(0, +opts.start || 0);
    const end = opts.end === undefined || opts.end === null ? undefined : +opts.end;
    let req = null;
    let res = null;
    let done = false;
    const self = this;
    const stream = new Readable({
      read() { if (res) res.resume(); },
      destroy(e, cb) {
        done = true;
        if (req) { try { req.abort(); } catch (x) { /* gone */ } }
        if (res) { try { res.destroy(); } catch (x) { /* gone */ } }
        cb(e);
      },
    });
    const fail = (e) => { if (!done) { done = true; stream.destroy(netError(e)); } };
    const finish = () => {
      if (done) return;
      done = true;
      stream.push(null);
      if (res && !res.complete) { try { req.abort(); } catch (x) { /* gone */ } }
    };
    if (end !== undefined && end < start) { process.nextTick(finish); return stream; }

    const open = (url, useRange, redirects) => {
      let u;
      try { u = new URL(url); } catch (e) { return fail(err('EIO', 'Invalid URL')); }
      const headers = { 'User-Agent': 'Netfiles/1.0 UPnP/1.0 DLNADOC/1.50' };
      if (useRange) headers.Range = 'bytes=' + start + '-' + (end !== undefined ? end : '');
      req = mod(u).request({
        protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
        method: 'GET', headers, agent: self.agentFor(url),
      }, (r) => {
        if (done) { r.resume(); req.abort(); return; }
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && redirects < 5) {
          r.resume();
          return open(new URL(r.headers.location, url).toString(), useRange, redirects + 1);
        }
        if (r.statusCode === 416 && start > 0) { r.resume(); return finish(); }
        if (r.statusCode !== 200 && r.statusCode !== 206) {
          r.resume();
          if (useRange && (r.statusCode === 400 || r.statusCode === 416 || r.statusCode === 501 || r.statusCode >= 500)) return open(url, false, redirects);
          return fail(err(r.statusCode === 404 ? 'ENOENT' : (r.statusCode === 401 || r.statusCode === 403 ? 'EACCES' : 'EIO'), 'HTTP ' + r.statusCode));
        }
        // Bytes to drop before `start` (server ignored or misread the Range).
        let skip = start;
        if (r.statusCode === 206) {
          const cr = /bytes\s+(\d+)-/i.exec(r.headers['content-range'] || '');
          skip = cr ? start - +cr[1] : 0;
          if (skip < 0) { r.resume(); return useRange ? open(url, false, redirects) : fail(err('EIO', 'Bad Content-Range')); }
        }
        let left = end !== undefined ? end - start + 1 : Infinity;
        res = r;
        r.setTimeout && r.setTimeout(STREAM_TIMEOUT, () => fail(err('ETIMEDOUT', 'Stream timed out')));
        r.on('data', (d) => {
          if (done) return;
          if (skip > 0) {
            if (d.length <= skip) { skip -= d.length; return; }
            d = d.slice(skip);
            skip = 0;
          }
          if (d.length >= left) { stream.push(d.slice(0, left)); left = 0; return finish(); }
          left -= d.length;
          if (!stream.push(d)) r.pause();
        });
        r.on('end', () => {
          if (done) return;
          if (left !== Infinity && left > 0 && r.headers['content-length'] && end !== undefined) {
            // Short body: the file ended before `end`; treat as EOF.
          }
          finish();
        });
        r.on('error', fail);
        r.on('aborted', () => { if (!done) fail(err('ECONNRESET', 'Connection closed')); });
      });
      req.setTimeout(STREAM_TIMEOUT, () => fail(err('ETIMEDOUT', 'Stream timed out')));
      req.on('error', fail);
      req.end();
    };

    this.resolve(p).then((e) => {
      if (done) return;
      if (e.isDirectory) return fail(err('EISDIR', 'Is a folder: ' + p));
      if (e.size && start >= e.size) return finish();
      open(e.url, start > 0 || end !== undefined, 0);
    }, fail);
    return stream;
  }

  async readFile(p, max) {
    const e = await this.resolve(p);
    if (e.isDirectory) throw err('EISDIR', 'Is a folder: ' + p);
    if (max !== undefined && e.size > max) throw err('EFBIG', 'File too large');
    return new Promise((resolve, reject) => {
      const s = this.createReadStream(p, {});
      const parts = [];
      let len = 0;
      s.on('data', (d) => {
        len += d.length;
        if (max !== undefined && len > max) { s.destroy(); reject(err('EFBIG', 'File too large')); return; }
        parts.push(d);
      });
      s.on('end', () => resolve(Buffer.concat(parts)));
      s.on('error', reject);
    });
  }

  async mkdir() { throw err('EROFS', 'DLNA servers are read-only'); }
  async rename() { throw err('EROFS', 'DLNA servers are read-only'); }
  canRename() { return false; }
  async remove() { throw err('EROFS', 'DLNA servers are read-only'); }
  async openWrite() { throw err('EROFS', 'DLNA servers are read-only'); }
  async space() { return null; }

  async close() {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.newAgent();
  }
}

// --------------------------------------------------------------- discovery

function localAddrs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !/^169\.254\./.test(a.address)) out.push(a.address);
    }
  }
  return out;
}

// SSDP M-SEARCH for MediaServer devices: [{ location, name, host, udn }]
async function discover(timeoutMs) {
  const timeout = +timeoutMs || 3000;
  const mx = Math.max(1, Math.min(5, Math.floor(timeout / 1000) - 1 || 1));
  const msg = Buffer.from(
    'M-SEARCH * HTTP/1.1\r\n' +
    'HOST: 239.255.255.250:1900\r\n' +
    'MAN: "ssdp:discover"\r\n' +
    'MX: ' + mx + '\r\n' +
    'ST: ' + MEDIA_SERVER + '\r\n' +
    'USER-AGENT: Netfiles/1.0 UPnP/1.1 DLNADOC/1.50\r\n\r\n');
  const locations = new Map(); // location -> usn uuid
  const sockets = [];
  const addrs = localAddrs();
  const binds = addrs.length ? addrs : [null];

  await Promise.all(binds.map((addr) => new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sockets.push(sock);
    sock.on('error', () => resolve());
    sock.on('message', (m, rinfo) => {
      const text = m.toString('utf8');
      if (!/^HTTP\/1\.\d\s+200/i.test(text) && !/^NOTIFY/i.test(text)) return;
      const h = {};
      for (const line of text.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      if (!h.location) return;
      if (h.st && !/MediaServer|ContentDirectory/i.test(h.st)) return;
      const usn = /^(uuid:[^:]+)/i.exec(h.usn || '');
      if (!locations.has(h.location)) locations.set(h.location, { udn: usn ? usn[1] : '', host: rinfo.address });
    });
    const send = () => {
      sock.send(msg, 0, msg.length, 1900, '239.255.255.250', () => {});
    };
    const onBound = () => {
      try { if (addr) sock.setMulticastInterface(addr); } catch (e) { /* older node */ }
      try { sock.setMulticastTTL(4); } catch (e) { /* ignore */ }
      send();
      setTimeout(send, 300);
      setTimeout(send, Math.min(1000, timeout / 3));
      resolve();
    };
    try {
      if (addr) sock.bind(0, addr, onBound); else sock.bind(0, onBound);
    } catch (e) { resolve(); }
  })));

  await new Promise((r) => setTimeout(r, timeout));
  for (const s of sockets) { try { s.close(); } catch (e) { /* closed */ } }

  const byUdn = new Map();
  await Promise.all(Array.from(locations.keys()).map(async (location) => {
    const info = locations.get(location);
    let host = info.host;
    try { host = new URL(location).hostname; } catch (e) { /* keep */ }
    let name = '', udn = info.udn, ok = true;
    try {
      const d = await fetchDescription(location, undefined, 3000);
      name = d.friendlyName;
      udn = d.udn || udn;
      ok = !!d.control;
    } catch (e) { ok = false; }
    if (!ok) return;
    const key = udn || location;
    if (!byUdn.has(key)) byUdn.set(key, { location, name: name || host, host, udn });
  }));
  return Array.from(byUdn.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

module.exports = DLNABackend;
module.exports.discover = discover;
module.exports.parseDidl = parseDidl;
