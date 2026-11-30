'use strict';
// Local HTTP API used by the TV UI (JSON) and by the TV media player (Range streams).
const http = require('http');
const crypto = require('crypto');
const url = require('url');
const Jobs = require('./jobs');
const { mimeOf } = require('./mime');
const { toVtt, decode } = require('./subtitles');
const { discover } = require('./discover');
const wol = require('./wol');
const caps = require('./caps');
const vault = require('./vault');
const { openReader } = require('./media/reader');
const embedded = require('./media/embedded');
const dcaStream = require('./media/dca-stream');
const { readInfo: readMkvInfo } = require('./media/mkv');

const VERSION = require('../version');
// Protocol backends, loaded on first use. ftps uses the ftp backend with TLS.
const BACKENDS = {
  smb: () => require('./backends/smb'),
  ftp: () => require('./backends/ftp'),
  ftps: () => require('./backends/ftp'),
  sftp: () => require('./backends/sftp'),
  webdav: () => require('./backends/webdav'),
  s3: () => require('./backends/s3'),
  dlna: () => require('./backends/dlna'),
  onedrive: () => require('./backends/onedrive'),
  dropbox: () => require('./backends/dropbox'),
  gdrive: () => require('./backends/gdrive'),
  mega: () => require('./backends/mega'),
};
const STATUS = { ENOKEY: 501, ENOENT: 404, EACCES: 403, EPERM: 403, EAUTH: 401, EEXIST: 409, ENOTEMPTY: 409, EXDEV: 409, EBUSY: 423, ENOCONN: 404, EBADREQ: 400, EFBIG: 413, EINVAL: 400 };

function create(opts) {
  opts = opts || {};
  const token = opts.token || crypto.randomBytes(16).toString('hex');
  const conns = new Map(); // id -> { key, cfg, backend }
  const updatedConfigs = new Map(); // id -> cfg with new tokens, picked up by the app

  function makeBackend(cfg) {
    // Desktop demo mode can map a connection onto a local folder.
    if (opts.backendFor) { const b = opts.backendFor(cfg); if (b) return b; }
    const need = caps.needs[cfg.type || 'smb'];
    if (need) throw Object.assign(new Error('Needs ' + need + ' or newer'), { code: 'ENOTSUP', needs: need });
    const load = BACKENDS[cfg.type || 'smb'];
    if (!load) throw Object.assign(new Error('Unsupported type ' + cfg.type), { code: 'EBADREQ' });
    const B = load();
    // Cloud backends report refreshed tokens here; the app stores them.
    return new B(Object.assign({}, cfg), { onConfig: (c) => { if (cfg.id) updatedConfigs.set(String(cfg.id), Object.assign({}, c)); } });
  }

  function getBackend(id) {
    const c = conns.get(String(id));
    if (!c) throw Object.assign(new Error('Unknown connection'), { code: 'ENOCONN' });
    return c.backend;
  }

  function setConnections(list) {
    const seen = new Set();
    for (const cfg of list || []) {
      const id = String(cfg.id);
      seen.add(id);
      const key = JSON.stringify(cfg);
      const old = conns.get(id);
      if (old && old.key === key) continue;
      if (old) old.backend.close().catch(() => {});
      conns.set(id, { key, cfg, backend: makeBackend(cfg) });
    }
    for (const id of Array.from(conns.keys())) {
      if (!seen.has(id)) { conns.get(id).backend.close().catch(() => {}); conns.delete(id); }
    }
  }

  const jobs = new Jobs(getBackend);
  const { Linker } = require('./cloud/link');
  const oauth = require('./cloud/oauth');
  const linker = new Linker();

  function send(res, code, obj) {
    const body = Buffer.from(JSON.stringify(obj));
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function fail(res, e) {
    const code = (e && e.code) || 'EIO';
    if (res.headersSent) { res.destroy(); return; }
    send(res, STATUS[code] || 500, { error: code, message: (e && e.message) || String(e) });
  }

  function body(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (d) => {
        n += d.length;
        if (n > 1048576) { reject(Object.assign(new Error('Body too large'), { code: 'EBADREQ' })); req.destroy(); return; }
        chunks.push(d);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(Object.assign(e, { code: 'EBADREQ' })); }
      });
      req.on('error', reject);
    });
  }

  // /f/<conn>/<seg>/<seg>... -> { c, p }
  function filePath(pathname, prefix) {
    const segs = pathname.slice(prefix.length).split('/').map((s) => decodeURIComponent(s));
    return { c: segs[0], p: '/' + segs.slice(1).filter(Boolean).join('/') };
  }

  async function stream(req, res, c, p, q) {
    const b = getBackend(c);
    const st = await b.stat(p);
    if (st.isDirectory) throw Object.assign(new Error('Is a folder'), { code: 'EINVAL' });
    const size = st.size;
    let start = 0, end = size - 1, partial = false;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      partial = true;
      if (range[1]) {
        start = +range[1];
        if (range[2]) end = Math.min(+range[2], size - 1);
      } else {
        start = Math.max(0, size - +range[2]);
      }
      if (start >= size || start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }
    }
    const headers = {
      'Content-Type': mimeOf(p),
      'Accept-Ranges': 'bytes',
      'Content-Length': size ? end - start + 1 : 0,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    };
    if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    res.writeHead(partial ? 206 : 200, headers);
    if (req.method === 'HEAD' || !size) return res.end();
    const conv = q && q.convert !== '0' && /\.(mkv|mk3d)$/i.test(p) ? await dcaPrep(c, p, b, st) : null;
    if (conv) return streamConverted(res, b, p, conv, start, end);
    const rs = b.createReadStream(p, { start, end, parallel: 4 });
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  }

  // MKV files whose surround audio the TV cannot decode (DCA): per-file facts, cached (null = nothing to convert).
  const dcaCache = new Map();
  function dcaPrep(c, p, b, st) {
    const key = c + '|' + p + '|' + st.size + '|' + (st.mtime || 0);
    if (!dcaCache.has(key)) {
      const job = (async () => {
        const { openReader } = require('./media/reader');
        const reader = await openReader(b, p);
        try {
          const info = await readMkvInfo(reader);
          if (!info.tracks.some((t) => t.type === 'audio' && t.codec === dcaStream.MKV_DCA)) return null;
          const prep = await dcaStream.prepare(reader, info);
          return prep ? { prep, firstCluster: info.firstCluster } : null;
        } finally {
          reader.close();
        }
      })().catch((e) => { console.error('audio convert prepare', p, e.message); return null; });
      dcaCache.set(key, job);
      if (dcaCache.size > 32) dcaCache.delete(dcaCache.keys().next().value);
    }
    return dcaCache.get(key);
  }

  // Streams bytes start..end with the DCA track rewritten as AC-3 (same size and offsets).
  function streamConverted(res, b, p, conv, start, end) {
    const from = dcaStream.startFor(conv.prep, start, conv.firstCluster);
    let pos = from, done = false;
    const rs = b.createReadStream(p, { start: from, parallel: 4 });
    const finish = () => { if (!done) { done = true; rs.destroy(); res.end(); } };
    const tr = new dcaStream.Transformer(conv.prep, from, (buf) => {
      if (done) return;
      const s = pos, e = pos + buf.length; // [s, e)
      pos = e;
      if (e <= start) return;
      const a = Math.max(s, start) - s, z = Math.min(e, end + 1) - s;
      if (z > a && !res.write(buf.subarray(a, z))) rs.pause();
      if (e > end) finish();
    });
    res.on('drain', () => { if (!done) rs.resume(); });
    rs.on('data', (chunk) => { if (!done) tr.push(chunk); });
    rs.on('end', () => { if (!done) { tr.end(); finish(); } });
    rs.on('error', () => res.destroy());
    res.on('close', () => { done = true; rs.destroy(); });
  }

  // Tracks of an MKV file (for the embedded subtitle menu).
  async function mediaTracks(res, q) {
    const reader = await openReader(getBackend(q.c), q.p);
    try {
      return send(res, 200, { tracks: await embedded.tracks(embedded.fileKey(q.c, q.p, reader), reader) });
    } finally {
      reader.close();
    }
  }

  // One embedded subtitle track as NDJSON: {s, e, text} or {s, e, pgs}, then {done}.
  async function mediaSubs(req, res, q) {
    const reader = await openReader(getBackend(q.c), q.p);
    let closed = false;
    res.on('close', () => { closed = true; });
    try {
      const key = embedded.fileKey(q.c, q.p, reader);
      await embedded.tracks(key, reader); // fail before the 200 if the file is not MKV
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      let batch = [];
      const flush = () => { if (batch.length && !closed) res.write(batch.join('')); batch = []; };
      const timer = setInterval(flush, 300);
      try {
        const r = await embedded.extract(key, reader, +q.track, +q.from * 1000 || 0, (o) => {
          batch.push(JSON.stringify(o) + '\n');
          if (batch.length >= 50) flush();
        }, () => closed);
        flush();
        if (!closed) res.end(JSON.stringify({ done: true, count: r.count, indexed: r.indexed }) + '\n');
      } catch (e) {
        flush();
        if (!closed) res.end(JSON.stringify({ error: e.code || 'EIO', message: e.message }) + '\n');
      } finally {
        clearInterval(timer);
      }
    } finally {
      reader.close();
    }
  }

  // Recursive name search, streamed as NDJSON so results show up while the
  // walk is still running. Stops when the client disconnects.
  function norm(x) {
    return String(x || '').toLowerCase().replace(/\u064a/g, '\u06cc').replace(/\u0643/g, '\u06a9').replace(/\u200c/g, '');
  }
  async function search(req, res, q) {
    const be = getBackend(q.c);
    const needle = norm(q.q).trim();
    // all = this folder and everything below it; sub = only inside its subfolders.
    const start = q.p || '/';
    const skipTop = q.scope === 'sub';
    const max = Math.min(+q.max || 2000, 5000);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    let closed = false;
    res.on('close', () => { closed = true; });
    const line = (o) => { if (!closed) res.write(JSON.stringify(o) + '\n'); };
    if (!needle) { line({ done: true, scanned: 0 }); return res.end(); }
    const queue = [start];
    let found = 0, scanned = 0, active = 0, lastProgress = Date.now();
    await new Promise((resolve) => {
      const pump = () => {
        if (closed || found >= max) { if (!active) resolve(); return; }
        if (!queue.length && !active) { resolve(); return; }
        while (active < 4 && queue.length) {
          const dir = queue.shift();
          active++;
          be.list(dir).then((entries) => {
            scanned++;
            for (const e of entries) {
              if (e.isShare && e.hidden) continue;
              const path = (dir === '/' ? '' : dir) + '/' + e.name;
              if (e.isDirectory && !(e.hidden && e.name.charAt(0) === '.')) queue.push(path);
              if (found < max && !(skipTop && dir === start) && norm(e.name).indexOf(needle) >= 0) {
                found++;
                line({ item: { name: e.name, dir: dir, path, isDirectory: e.isDirectory, isShare: e.isShare, size: e.size, mtime: e.mtime, hidden: e.hidden } });
              }
            }
          }, () => { scanned++; }).then(() => {
            active--;
            if (Date.now() - lastProgress > 500) { lastProgress = Date.now(); line({ scanned, queued: queue.length }); }
            pump();
          });
        }
      };
      pump();
    });
    line({ done: true, scanned, truncated: found >= max });
    res.end();
  }

  async function handle(req, res) {
    const u = url.parse(req.url, true);
    const q = u.query;
    const path = u.pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Token, Range',
        'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
      });
      return res.end();
    }
    if (path === '/api/ping') return send(res, 200, { ok: true, version: VERSION });
    if ((q.t || req.headers['x-token']) !== token) return send(res, 401, { error: 'ETOKEN', message: 'Bad token' });

    if (path.indexOf('/f/') === 0) {
      const f = filePath(path, '/f/');
      return stream(req, res, f.c, f.p, q);
    }
    if (path.indexOf('/sub/') === 0) {
      const f = filePath(path, '/sub/');
      const data = await getBackend(f.c).readFile(f.p, 4 * 1048576);
      const vtt = Buffer.from(toVtt(data, f.p), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Content-Length': vtt.length, 'Access-Control-Allow-Origin': '*' });
      return res.end(vtt);
    }

    switch (req.method + ' ' + path) {
      case 'POST /api/connections': {
        const b = await body(req);
        setConnections(b.connections);
        return send(res, 200, { ok: true });
      }
      case 'POST /api/test': {
        const b = await body(req);
        const be = makeBackend(b.connection || {});
        try {
          const info = await be.test();
          const top = await be.list('/');
          return send(res, 200, { ok: true, info, entries: top.length });
        } finally {
          be.close().catch(() => {});
        }
      }
      case 'GET /api/list': {
        const entries = await getBackend(q.c).list(q.p || '/');
        return send(res, 200, { entries });
      }
      case 'POST /api/wol': {
        const b = await body(req);
        return send(res, 200, Object.assign({ ok: true }, await wol.wake(b.mac, b.host)));
      }
      case 'POST /api/vault/init': {
        const b = await body(req);
        vault.init(b.key, b.device);
        return send(res, 200, { ok: true, device: !!b.device });
      }
      case 'POST /api/vault/seal': {
        const b = await body(req);
        return send(res, 200, { conns: (b.conns || []).map((c) => vault.sealConn(c)) });
      }
      case 'POST /api/vault/open': {
        const b = await body(req);
        const r = (b.conns || []).map((c) => vault.openConn(c));
        return send(res, 200, { conns: r.map((x) => x.conn), failed: r.filter((x) => !x.ok).map((x) => x.conn.id), plain: r.some((x) => x.plain) });
      }
      case 'GET /api/caps':
        return send(res, 200, { node: caps.node, needs: caps.needs });
      case 'GET /api/arp':
        return send(res, 200, { mac: await wol.arp(q.host) });
      case 'GET /api/media/tracks':
        return mediaTracks(res, q);
      case 'GET /api/media/subs':
        return mediaSubs(req, res, q);
      case 'GET /api/stat':
        return send(res, 200, await getBackend(q.c).stat(q.p || '/'));
      case 'GET /api/space':
        return send(res, 200, (await getBackend(q.c).space(q.p || '/')) || {});
      case 'GET /api/text': {
        const data = await getBackend(q.c).readFile(q.p, 1048576);
        return send(res, 200, { text: decode(data) });
      }
      case 'POST /api/mkdir': {
        const b = await body(req);
        await getBackend(b.c).mkdir(b.p);
        return send(res, 200, { ok: true });
      }
      case 'POST /api/rename': {
        const b = await body(req);
        if (!b.name || /[\\/:*?"<>|]/.test(b.name)) throw Object.assign(new Error('Invalid name'), { code: 'EINVAL' });
        const dir = b.p.replace(/\/[^/]*\/?$/, '');
        await getBackend(b.c).rename(b.p, dir + '/' + b.name);
        return send(res, 200, { ok: true });
      }
      case 'POST /api/delete': {
        const b = await body(req);
        const be = getBackend(b.c);
        for (const p of b.paths || []) await be.remove(p);
        return send(res, 200, { ok: true });
      }
      case 'POST /api/jobs': {
        const b = await body(req);
        getBackend(b.c);
        getBackend(b.dest && b.dest.c);
        return send(res, 200, { id: jobs.start({ op: b.op === 'move' ? 'move' : 'copy', c: String(b.c), paths: b.paths || [], dest: { c: String(b.dest.c), p: b.dest.p } }) });
      }
      case 'GET /api/cloud':
        return send(res, 200, { google: oauth.configured('google'), onedrive: oauth.configured('onedrive'), dropbox: oauth.configured('dropbox') });
      case 'POST /api/link/start': {
        const b = await body(req);
        return send(res, 200, await linker.start(b.provider, { keys: b.keys, askKeys: !!b.askKeys }));
      }
      case 'GET /api/link/wait':
        return send(res, 200, await linker.wait(q.id, Math.min(+q.ms || 25000, 50000), q.seen === '1'));
      case 'POST /api/link/cancel': {
        const b = await body(req);
        linker.cancel(b.id);
        return send(res, 200, { ok: true });
      }
      case 'GET /api/updated': {
        const configs = Array.from(updatedConfigs.values());
        updatedConfigs.clear();
        for (const c of configs) { const e = conns.get(String(c.id)); if (e) { e.key = JSON.stringify(c); e.cfg = c; } }
        return send(res, 200, { configs });
      }
      case 'GET /api/jobs':
        return send(res, 200, { jobs: jobs.list() });
      case 'POST /api/jobs/cancel': {
        const b = await body(req);
        jobs.cancel(b.id);
        return send(res, 200, { ok: true });
      }
      case 'POST /api/jobs/clear':
        jobs.clear();
        return send(res, 200, { ok: true });
      case 'GET /api/search':
        return search(req, res, q);
      case 'POST /api/touch': {
        const b = await body(req);
        const w = await getBackend(b.c).openWrite(b.p, false);
        await w.close();
        return send(res, 200, { ok: true });
      }
      case 'GET /api/discover': {
        const dlnaFind = (() => {
          try { return require('./backends/dlna').discover(2500); } catch (e) { return Promise.resolve([]); }
        })().catch(() => []);
        const [hosts, dlna] = await Promise.all([discover(), dlnaFind]);
        return send(res, 200, { hosts, dlna });
      }
      default:
        return send(res, 404, { error: 'ENOENT', message: 'No such endpoint' });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => fail(res, e));
  });
  server.keepAliveTimeout = 60000;

  return {
    token,
    server,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host || '127.0.0.1', () => resolve(server.address().port));
      });
    },
  };
}

module.exports = { create };
