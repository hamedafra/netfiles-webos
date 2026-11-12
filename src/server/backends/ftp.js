'use strict';
// FTP / FTPS backend on Node built-ins only (net + tls).
//  - type 'ftp': plain FTP; type 'ftps': explicit TLS (AUTH TLS, PBSZ 0, PROT P),
//    or implicit TLS on port 990 when cfg.implicit is set.
//  - Data channels are passive (EPSV, falling back to PASV). With TLS the data
//    socket resumes the control socket's TLS session (vsftpd's
//    require_ssl_reuse, FileZilla Server and others insist on it).
//  - FTP allows a single transfer per control connection, so a small pool of
//    logged-in control connections serves concurrent requests (the TV video
//    player opens several overlapping Range streams). Idle connections close
//    after ~2 minutes; connections the server dropped are replaced on demand.
//  - Listings use MLSD when the server advertises MLST, otherwise LIST with
//    Unix `ls -l` and Windows/IIS DOS formats.
const net = require('net');
const tls = require('tls');
const { Readable } = require('stream');

const IDLE_MS = 120000; // close pooled connections unused this long
const MAX_CONNS = 4; // control connections per backend instance
const CONNECT_TIMEOUT = 15000;
const REPLY_TIMEOUT = 30000; // ordinary command replies
const FINAL_TIMEOUT = 60000; // 226 after the data channel finished (server may still be flushing)
const ABORT_TIMEOUT = 8000; // resync after we dropped a data channel early
const STALE_CHECK_MS = 15000; // NOOP-probe pooled connections idle longer than this
const WRITE_CHUNK = 1048576;

function err(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

// Map an FTP reply to the contract's error codes.
function replyError(r, what) {
  const t = (r && r.text) || '';
  const c = (r && r.code) || 0;
  const msg = (what ? what + ': ' : '') + (c ? c + ' ' : '') + t.replace(/\s+/g, ' ').trim();
  let code = 'EIO';
  if (c === 530 || c === 532 || c === 331 || c === 332) code = 'EAUTH';
  else if (c === 421 || c === 425 || c === 426) code = 'ECONNRESET';
  else if (c === 521) code = /not empty/i.test(t) ? 'ENOTEMPTY' : 'EEXIST';
  else if (c === 450 || c === 550 || c === 553) {
    if (/not empty/i.test(t)) code = 'ENOTEMPTY';
    else if (/no such|not found|does ?n[o']t exist|not exist|cannot find|can't find|could ?n[o']t find|unavailable|no files/i.test(t)) code = 'ENOENT';
    else if (/exists/i.test(t)) code = 'EEXIST';
    else if (/permission|denied|not allowed|forbidden|read-?only|access|not permitted|refused/i.test(t)) code = 'EACCES';
    else if (c === 553) code = 'EACCES';
    else if (c === 550) code = 'ENOENT';
  }
  return err(code, msg, { ftpCode: c });
}

const isConnLoss = (e) => !!e && /^(ECONNRESET|EPIPE|ECONNABORTED|ETIMEDOUT|ERR_STREAM_DESTROYED)$/.test(e.code);

function withTimeout(p, ms, onTimeout) {
  if (!ms) return p;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      const e = err('ETIMEDOUT', 'Timed out waiting for the FTP server');
      if (onTimeout) onTimeout(e);
      reject(e);
    }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

// Addresses a PASV reply should not be trusted with (server behind NAT, docker, 0.0.0.0...).
function isUnroutable(ip) {
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(ip);
  if (!m) return true;
  const a = +m[1], b = +m[2];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

// "YYYYMMDDHHMMSS[.sss]" (UTC, MLSx/MDTM) -> ms
function parseFtpTime(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3}))?/.exec(String(s || '').trim());
  if (!m) return 0;
  const ms = m[7] ? +(m[7] + '00').slice(0, 3) : 0;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
  return isNaN(t) ? 0 : t;
}

// One MLSD line / MLST entry line: "type=file;size=12;modify=20240101120000; name"
function parseMlsxLine(line) {
  const sp = line.indexOf(' ');
  if (sp < 0) return null;
  const facts = {};
  for (const f of line.slice(0, sp).split(';')) {
    const eq = f.indexOf('=');
    if (eq > 0) facts[f.slice(0, eq).toLowerCase()] = f.slice(eq + 1);
  }
  const name = line.slice(sp + 1);
  const type = (facts.type || '').toLowerCase();
  if (!name || type === 'cdir' || type === 'pdir') return null;
  const link = /^os\.unix=(slink|symlink)/.test(type);
  return {
    name,
    isDirectory: type === 'dir' || type === 'os.unix=directory',
    size: Number(facts.size || facts.sizd) || 0,
    mtime: parseFtpTime(facts.modify),
    link,
  };
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const UNIX_RE = /^([-dlbcpsDw])\S*\s.*?\s(\d+)\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}:\d{2}(?::\d{2})?|\d{4})\s(.*)$/;
const DOS_RE = /^(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])?\s+(<DIR>|\d+)\s+(.+)$/;
const DOS_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])?\s+(<DIR>|\d+)\s+(.+)$/;

// One LIST line (Unix `ls -l` or Windows/IIS DOS style) -> entry, or null.
function parseListLine(line, now) {
  line = line.replace(/\r$/, '');
  if (!line.trim() || /^total\s+\d+/i.test(line)) return null;
  let m = UNIX_RE.exec(line);
  if (m && MONTHS[m[3].toLowerCase()] !== undefined) {
    const kind = m[1];
    let name = m[6];
    const link = kind === 'l';
    if (link) {
      const arrow = name.indexOf(' -> ');
      if (arrow >= 0) name = name.slice(0, arrow);
    }
    const mon = MONTHS[m[3].toLowerCase()], day = +m[4];
    let t;
    if (m[5].indexOf(':') >= 0) {
      const hm = m[5].split(':');
      const nowD = new Date(now || Date.now());
      let year = nowD.getUTCFullYear();
      t = Date.UTC(year, mon, day, +hm[0], +hm[1], +(hm[2] || 0));
      if (t > nowD.getTime() + 2 * 86400000) t = Date.UTC(year - 1, mon, day, +hm[0], +hm[1], +(hm[2] || 0));
    } else {
      t = Date.UTC(+m[5], mon, day);
    }
    if (name === '.' || name === '..') return null;
    return { name, isDirectory: kind === 'd' || kind === 'D', size: kind === 'd' ? 0 : Number(m[2]) || 0, mtime: isNaN(t) ? 0 : t, link };
  }
  let y, mo, d;
  if ((m = DOS_RE.exec(line))) {
    mo = +m[1]; d = +m[2]; y = +m[3];
    if (y < 100) y += y < 70 ? 2000 : 1900;
  } else if ((m = DOS_ISO_RE.exec(line))) {
    y = +m[1]; mo = +m[2]; d = +m[3];
  } else {
    return null;
  }
  let h = +m[4];
  if (m[6]) {
    const pm = m[6].toLowerCase() === 'pm';
    if (h === 12) h = pm ? 12 : 0;
    else if (pm) h += 12;
  }
  const dir = m[7] === '<DIR>';
  const t = Date.UTC(y, mo - 1, d, h, +m[5]);
  if (m[8] === '.' || m[8] === '..') return null;
  return { name: m[8], isDirectory: dir, size: dir ? 0 : Number(m[7]) || 0, mtime: isNaN(t) ? 0 : t, link: false };
}

// ---------------------------------------------------------------------------
// One control connection.

class Control {
  constructor(opts) {
    this.o = opts;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.cur = null; // multi-line reply being assembled
    this.queue = []; // replies nobody waited for yet
    this.waiters = [];
    this.dead = false;
    this.broken = false; // protocol state unknown; do not reuse
    this.secure = false;
    this.session = null;
    this.feat = {};
    this.noEpsv = false;
    this.uses = 0;
    this.lastUsed = Date.now();
    this.idleTimer = null;
  }

  tlsOptions(extra) {
    const o = Object.assign({ rejectUnauthorized: !this.o.insecure }, extra);
    if (!net.isIP(this.o.host)) o.servername = this.o.host;
    return o;
  }

  _waitConnect(sock, event) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { sock.destroy(); reject(err('ETIMEDOUT', 'Connection to ' + this.o.host + ' timed out')); }, CONNECT_TIMEOUT);
      const onErr = (e) => { clearTimeout(t); sock.destroy(); reject(e); };
      sock.once('error', onErr);
      sock.once(event, () => { clearTimeout(t); sock.removeListener('error', onErr); resolve(sock); });
    });
  }

  _attach(sock) {
    this.sock = sock;
    sock.setNoDelay(true);
    if (sock.setKeepAlive) sock.setKeepAlive(true, 30000);
    this._onData = (d) => this._data(d);
    sock.on('data', this._onData);
    sock.on('error', (e) => this._kill(e));
    sock.on('close', () => this._kill(err('ECONNRESET', 'FTP control connection closed')));
  }

  _data(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    let i;
    while ((i = this.buf.indexOf(10)) >= 0) {
      const line = this.buf.slice(0, i).toString('utf8').replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      this._line(line);
    }
  }

  _line(line) {
    if (this.cur) {
      this.cur.lines.push(line);
      if (line.length >= 4 && line.slice(0, 3) === String(this.cur.code) && line[3] === ' ') {
        const r = this.cur;
        this.cur = null;
        r.text = r.lines.map((l, k) => (k === 0 || k === r.lines.length - 1 ? l.slice(4) : l)).join('\n');
        this._reply(r);
      }
      return;
    }
    const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
    if (!m) return; // noise
    if (m[2] === '-') this.cur = { code: +m[1], lines: [line] };
    else this._reply({ code: +m[1], text: m[3], lines: [line] });
  }

  _reply(r) {
    if (r.code === 421) this.broken = true; // server is closing the connection
    const w = this.waiters.shift();
    if (w) w.resolve(r);
    else this.queue.push(r);
  }

  _kill(e) {
    if (this.dead) return;
    this.dead = true;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const ws = this.waiters;
    this.waiters = [];
    const er = e && e.code ? e : err('ECONNRESET', (e && e.message) || 'FTP connection lost');
    for (const w of ws) w.reject(er);
    if (this.sock) this.sock.destroy();
  }

  // Next complete reply. timeout 0 = wait forever.
  reply(timeout) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.dead) return Promise.reject(err('ECONNRESET', 'FTP connection lost'));
    const p = new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
    return withTimeout(p, timeout === undefined ? REPLY_TIMEOUT : timeout, () => this._kill(err('ETIMEDOUT', 'FTP server stopped answering')));
  }

  send(line, timeout) {
    if (/[\r\n]/.test(line)) return Promise.reject(err('EIO', 'Invalid characters in FTP path'));
    if (this.dead) return Promise.reject(err('ECONNRESET', 'FTP connection lost'));
    this.queue = []; // drop stale unsolicited replies
    this.sock.write(line + '\r\n', 'utf8');
    return this.reply(timeout);
  }

  async connect() {
    const o = this.o;
    let sock;
    if (o.implicit) {
      const ts = tls.connect(this.tlsOptions({ host: o.host, port: o.port }));
      ts.on('session', (s) => { this.session = s; });
      sock = await this._waitConnect(ts, 'secureConnect');
      this.secure = true;
    } else {
      sock = await this._waitConnect(net.connect({ host: o.host, port: o.port }), 'connect');
    }
    this._attach(sock);
    if (this.secure && !this.session) this.session = sock.getSession();
    let r = await this.reply();
    if (r.code === 120) r = await this.reply(120000);
    if (r.code !== 220) throw replyError(r, 'Connect');
    this.greeting = r.text.split('\n')[0].trim();

    if (o.tls && !o.implicit) {
      r = await this.send('AUTH TLS');
      if (r.code !== 234) throw err('EIO', 'Server does not support FTPS (AUTH TLS: ' + r.code + ' ' + r.text + ')', { ftpCode: r.code });
      await this._upgrade();
    }

    r = await this.send('USER ' + (o.user || 'anonymous'));
    if (r.code === 331 || r.code === 332) r = await this.send('PASS ' + (o.user ? o.password || '' : o.password || 'anonymous@'));
    if (r.code === 332) throw err('EAUTH', 'Server requires an FTP account (ACCT) login', { ftpCode: 332 });
    if (r.code !== 230 && r.code !== 202) {
      const e = replyError(r, 'Login');
      if (r.code >= 500 && e.code !== 'ECONNRESET') e.code = 'EAUTH';
      throw e;
    }

    if (this.secure) {
      await this.send('PBSZ 0');
      r = await this.send('PROT P');
      if (r.code !== 200) throw err('EIO', 'Server refused encrypted data channels (PROT P: ' + r.code + ' ' + r.text + ')', { ftpCode: r.code });
    }

    r = await this.send('FEAT');
    if (r.code === 211) {
      for (const l of r.lines.slice(1, -1)) {
        const t = l.trim();
        const sp = t.indexOf(' ');
        this.feat[(sp < 0 ? t : t.slice(0, sp)).toUpperCase()] = sp < 0 ? '' : t.slice(sp + 1);
      }
    }
    await this.send('OPTS UTF8 ON'); // result ignored: names are decoded as UTF-8 regardless
    if ('MLST' in this.feat) await this.send('OPTS MLST type;size;modify;');
    r = await this.send('TYPE I');
    if (r.code !== 200) throw replyError(r, 'TYPE I');
    r = await this.send('PWD');
    const m = /"((?:[^"]|"")*)"/.exec(r.text);
    this.pwd = m ? m[1].replace(/""/g, '"') : '/';
  }

  // Explicit TLS: wrap the existing control socket.
  _upgrade() {
    const raw = this.sock;
    raw.removeListener('data', this._onData);
    raw.removeAllListeners('error');
    raw.removeAllListeners('close');
    const sock = tls.connect(this.tlsOptions({ socket: raw }));
    sock.on('session', (s) => { this.session = s; });
    return this._waitConnect(sock, 'secureConnect').then(() => {
      this.secure = true;
      this._attach(sock);
      if (!this.session) this.session = sock.getSession();
    });
  }

  // Passive data socket (TCP connected; TLS-wrapped when PROT P).
  async openData() {
    let host = this.sock.remoteAddress;
    let port = 0;
    if (!this.noEpsv) {
      const r = await this.send('EPSV');
      const m = r.code === 229 && /\((.)\1\1(\d+)\1\)/.exec(r.text);
      if (m) port = +m[2];
      else if (r.code >= 500) this.noEpsv = true;
      else throw replyError(r, 'EPSV');
    }
    if (!port) {
      const r = await this.send('PASV');
      const m = r.code === 227 && /(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)/.exec(r.text);
      if (!m) throw replyError(r, 'PASV');
      const ip = [m[1], m[2], m[3], m[4]].join('.');
      if (!isUnroutable(ip) || ip === host) host = ip;
      port = +m[5] * 256 + +m[6];
    }
    const raw = await this._waitConnect(net.connect({ host, port }), 'connect');
    if (!this.secure) return raw;
    // Start the handshake now but don't wait for it: servers such as vsftpd only
    // run it after they've seen the transfer command.
    const s = tls.connect(this.tlsOptions({ socket: raw, session: this.session }));
    s.on('session', (sess) => { this.session = sess; });
    return s;
  }

  // Open a data channel and issue a transfer command. Resolves after the 1xx
  // reply with { ds, done } where done resolves with the final reply.
  async startTransfer(cmd, rest) {
    const ds = await this.openData();
    ds.on('error', () => {}); // surfaced through the caller's listeners / final reply
    try {
      if (rest) {
        const r = await this.send('REST ' + rest);
        if (r.code !== 350) throw replyError(r, 'REST');
      }
      const r = await this.send(cmd);
      let done;
      if (r.code >= 100 && r.code < 200) done = this.reply(0);
      else if (r.code >= 200 && r.code < 300) done = Promise.resolve(r);
      else throw replyError(r, cmd.split(' ')[0]);
      done.catch(() => {});
      return { ds, done };
    } catch (e) {
      ds.destroy();
      throw e;
    }
  }

  // Whole transfer into memory (listings).
  async readData(cmd) {
    const { ds, done } = await this.startTransfer(cmd);
    const chunks = [];
    try {
      await new Promise((resolve, reject) => {
        ds.on('data', (c) => chunks.push(c));
        ds.on('end', resolve);
        ds.on('close', resolve);
        ds.on('error', reject);
      });
    } catch (e) {
      this.broken = true;
      throw e;
    }
    const r = await withTimeout(done, FINAL_TIMEOUT, () => { this.broken = true; });
    if (r.code >= 300) throw replyError(r, cmd.split(' ')[0]);
    return Buffer.concat(chunks);
  }

  // After dropping a data channel early: swallow the transfer's final reply
  // (426/451/226, whichever the server sends) and line up with a NOOP.
  async resync() {
    try {
      this.queue = [];
      if (this.dead) return;
      this.sock.write('NOOP\r\n');
      const until = Date.now() + ABORT_TIMEOUT;
      for (;;) {
        const r = await this.reply(Math.max(1, until - Date.now()));
        if (r.code === 200) return;
        if (r.code === 421) throw err('ECONNRESET', 'closing');
      }
    } catch (e) {
      this.broken = true;
    }
  }

  quit() {
    if (this.dead) return;
    this.dead = true;
    const s = this.sock;
    if (s) {
      try { s.write('QUIT\r\n'); } catch (e) { /* gone */ }
      setTimeout(() => s.destroy(), 1000).unref();
    }
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    for (const w of this.waiters.splice(0)) w.reject(err('ECONNRESET', 'FTP connection closed'));
  }
}

// ---------------------------------------------------------------------------
// Range read stream: REST + RETR, cut off after `end`.

class FtpReadStream extends Readable {
  constructor(backend, p, start, end) {
    super({ highWaterMark: 262144 });
    this.be = backend;
    this.p = p;
    this.start = Math.max(0, start || 0);
    this.remaining = end === undefined || end === null ? Infinity : end - this.start + 1;
    this.started = false;
    this.finished = false;
    this.conn = null;
    this.ds = null;
    this.paused = false;
  }

  _read() {
    if (!this.started) {
      this.started = true;
      this._open().catch((e) => this.destroy(e));
    } else if (this.ds && this.paused) {
      this.paused = false;
      this.ds.resume();
    }
  }

  async _open() {
    if (this.remaining <= 0) { this.finished = true; this.push(null); return; }
    let t;
    for (let attempt = 0; ; attempt++) {
      const c = await this.be._acquire();
      if (this.destroyed) { this.be._release(c); return; }
      try {
        t = await c.startTransfer('RETR ' + this.be._full(this.p), this.start);
        this.conn = c;
        break;
      } catch (e) {
        const retry = c.dead && c.uses > 1 && attempt === 0;
        this.be._release(c);
        if (retry) continue;
        throw e;
      }
    }
    const ds = (this.ds = t.ds);
    this.done = t.done;
    if (this.destroyed) { this._abort(); return; }
    ds.on('data', (chunk) => {
      if (this.finished) return;
      if (chunk.length >= this.remaining) {
        const last = chunk.slice(0, this.remaining);
        this.remaining = 0;
        this.finished = true;
        this.push(last);
        this.push(null);
        this._abort();
        return;
      }
      this.remaining -= chunk.length;
      if (!this.push(chunk)) { this.paused = true; ds.pause(); }
    });
    ds.on('error', (e) => {
      if (this.finished) return;
      this.finished = true;
      this.conn.broken = true;
      this._abort();
      this.destroy(e);
    });
    ds.on('end', () => {
      if (this.finished) return;
      this.finished = true;
      const c = this.conn;
      this.conn = null;
      withTimeout(this.done, FINAL_TIMEOUT, () => { c.broken = true; }).then((r) => {
        this.be._release(c);
        if (r.code >= 300) this.destroy(replyError(r, 'RETR'));
        else this.push(null);
      }, (e) => {
        this.be._release(c);
        this.destroy(e);
      });
    });
  }

  // Stop the transfer early, then hand the connection back once it's in sync.
  _abort() {
    const c = this.conn;
    if (!c) return;
    this.conn = null;
    if (this.ds) this.ds.destroy();
    c.resync().then(() => this.be._release(c));
  }

  _destroy(e, cb) {
    this.finished = true;
    this._abort();
    cb(e);
  }
}

// ---------------------------------------------------------------------------

class FTPBackend {
  constructor(cfg) {
    this.cfg = cfg;
    const implicit = !!cfg.implicit;
    this.opts = {
      host: cfg.host,
      port: +cfg.port || (implicit ? 990 : 21),
      user: cfg.user || '',
      password: cfg.password || '',
      tls: cfg.type === 'ftps' || implicit,
      implicit,
      insecure: cfg.insecure === undefined ? true : !!cfg.insecure,
    };
    this.idle = [];
    this.total = 0;
    this.max = MAX_CONNS;
    this.waiting = [];
    this.base = null;
  }

  // ---- pool ----------------------------------------------------------------

  async _newConn() {
    const c = new Control(this.opts);
    try {
      await c.connect();
    } catch (e) {
      c.quit();
      if (c.sock) c.sock.destroy();
      throw e;
    }
    if (this.base === null) {
      const p = String(this.cfg.path || '').trim();
      this.base = p.charAt(0) === '/' ? p : p ? c.pwd.replace(/\/+$/, '') + '/' + p : c.pwd;
      this.base = '/' + this.base.split('/').filter(Boolean).join('/');
    }
    this.info = { server: c.greeting, tls: c.secure, mlsd: 'MLST' in c.feat, utf8: 'UTF8' in c.feat, home: c.pwd };
    return c;
  }

  async _acquire() {
    for (;;) {
      const c = this.idle.pop();
      if (!c) break;
      clearTimeout(c.idleTimer);
      c.idleTimer = null;
      if (c.dead || c.broken) { this._drop(c); continue; }
      if (Date.now() - c.lastUsed > STALE_CHECK_MS) {
        // The server (or a NAT box) may have dropped it while idle.
        try {
          const r = await c.send('NOOP', 5000);
          if (r.code >= 400) throw replyError(r);
        } catch (e) {
          this._drop(c);
          continue;
        }
      }
      c.uses++;
      return c;
    }
    if (this.total < this.max) {
      this.total++;
      try {
        const c = await this._newConn();
        c.uses++;
        return c;
      } catch (e) {
        this.total--;
        if (e.ftpCode === 421 && this.total > 0) {
          this.max = this.total; // server caps connections per client; share what we have
          return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
        }
        this._kick();
        throw e;
      }
    }
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  _drop(c) {
    c.quit();
    this.total--;
    this._kick();
  }

  _release(c) {
    c.lastUsed = Date.now();
    if (c.dead || c.broken) return this._drop(c);
    const w = this.waiting.shift();
    if (w) { c.uses++; return w.resolve(c); }
    this.idle.push(c);
    c.idleTimer = setTimeout(() => {
      const i = this.idle.indexOf(c);
      if (i >= 0) { this.idle.splice(i, 1); this._drop(c); }
    }, IDLE_MS);
    if (c.idleTimer.unref) c.idleTimer.unref();
  }

  // A slot freed up: open a fresh connection for the next waiter.
  _kick() {
    if (!this.waiting.length || this.total >= this.max) return;
    const w = this.waiting.shift();
    this.total++;
    this._newConn().then((c) => { c.uses++; w.resolve(c); }, (e) => { this.total--; w.reject(e); this._kick(); });
  }

  // Run fn(conn) on a pooled connection; retry once on a fresh one when a
  // reused connection turns out to be dead.
  async _run(fn) {
    for (let attempt = 0; ; attempt++) {
      const c = await this._acquire();
      try {
        const r = await fn(c);
        this._release(c);
        return r;
      } catch (e) {
        this._release(c);
        if (c.dead && c.uses > 1 && attempt === 0 && isConnLoss(e)) continue;
        throw e;
      }
    }
  }

  _full(p) {
    const segs = [];
    for (const s of String(p || '').split('/')) {
      if (!s || s === '.') continue;
      if (s === '..') segs.pop();
      else segs.push(s);
    }
    const base = this.base && this.base !== '/' ? this.base : '';
    return segs.length ? base + '/' + segs.join('/') : base || '/';
  }

  // ---- helpers on a connection ----------------------------------------------

  async _list(c, fp) {
    let r = await c.send('CWD ' + fp);
    if (r.code !== 250) throw replyError(r, 'CWD');
    let items;
    if ('MLST' in c.feat) {
      const data = await c.readData('MLSD');
      items = data.toString('utf8').split(/\r?\n/).map((l) => (l ? parseMlsxLine(l) : null));
    } else {
      let data;
      try {
        data = await c.readData('LIST');
      } catch (e) {
        if ((e.ftpCode === 450 || e.ftpCode === 550) && /no files|empty/i.test(e.message)) return [];
        throw e;
      }
      const now = Date.now();
      items = data.toString('utf8').split(/\r?\n/).map((l) => parseListLine(l, now));
    }
    items = items.filter(Boolean);
    // Symlinks: find out whether they point at folders.
    let probes = 0;
    for (const it of items) {
      if (!it.link || it.isDirectory || probes++ >= 64) continue;
      r = await c.send('CWD ' + (fp === '/' ? '' : fp) + '/' + it.name);
      if (r.code === 250) it.isDirectory = true;
    }
    for (const it of items) {
      it.hidden = it.name.charAt(0) === '.';
      if (it.isDirectory) it.size = 0;
    }
    return items;
  }

  async _stat(c, fp) {
    if ('MLST' in c.feat) {
      const r = await c.send('MLST ' + fp);
      if (r.code === 250) {
        const line = r.lines.find((l, k) => k > 0 && l.charAt(0) === ' ') || (r.lines.length === 1 ? null : r.lines[1]);
        const e = line && parseMlsxLine(line.replace(/^ /, ''));
        if (e) {
          if (e.link) { const cw = await c.send('CWD ' + fp); e.isDirectory = cw.code === 250; }
          return { isDirectory: e.isDirectory, size: e.isDirectory ? 0 : e.size, mtime: e.mtime };
        }
      } else if (r.code !== 500 && r.code !== 501 && r.code !== 502) {
        throw replyError(r, 'stat');
      }
    }
    let r = await c.send('CWD ' + fp);
    if (r.code === 250) return { isDirectory: true, size: 0, mtime: 0 };
    const cwdFail = r;
    r = await c.send('SIZE ' + fp);
    if (r.code === 213) {
      const size = Number(r.text.trim()) || 0;
      let mtime = 0;
      if ('MDTM' in c.feat || !c.noMdtm) {
        const m = await c.send('MDTM ' + fp);
        if (m.code === 213) mtime = parseFtpTime(m.text);
        else if (m.code >= 500 && m.code < 550) c.noMdtm = true;
      }
      return { isDirectory: false, size, mtime };
    }
    // Neither: look the name up in the parent listing.
    const i = fp.lastIndexOf('/');
    const parent = fp.slice(0, i) || '/';
    const name = fp.slice(i + 1);
    let items;
    try {
      items = await this._list(c, parent);
    } catch (e) {
      throw replyError(cwdFail, 'stat');
    }
    const it = items.find((x) => x.name === name);
    if (!it) throw err('ENOENT', 'No such file or directory: ' + fp);
    return { isDirectory: it.isDirectory, size: it.size, mtime: it.mtime };
  }

  async _remove(c, fp) {
    let r = await c.send('DELE ' + fp);
    if (r.code === 250 || r.code === 200) return;
    const deleErr = r;
    r = await c.send('CWD ' + fp);
    if (r.code !== 250) throw replyError(deleErr, 'delete');
    for (const it of await this._list(c, fp)) {
      const child = (fp === '/' ? '' : fp) + '/' + it.name;
      if (it.isDirectory && !it.link) await this._remove(c, child);
      else {
        const d = await c.send('DELE ' + child);
        if (d.code !== 250 && d.code !== 200) {
          // A symlink to a folder may need RMD on some servers.
          const rd = await c.send('RMD ' + child);
          if (rd.code !== 250) throw replyError(d, 'delete');
        }
      }
    }
    await c.send('CWD ' + (fp.slice(0, fp.lastIndexOf('/')) || '/'));
    r = await c.send('RMD ' + fp);
    if (r.code !== 250) throw replyError(r, 'rmdir');
  }

  // ---- contract --------------------------------------------------------------

  async test() {
    return this._run(async (c) => {
      const r = await c.send('SYST');
      return Object.assign({}, this.info, { system: r.code === 215 ? r.text.trim() : undefined });
    });
  }

  async list(p) {
    return this._run((c) => this._list(c, this._full(p)));
  }

  async stat(p) {
    if (!String(p || '').split('/').filter((s) => s && s !== '.').length) return { isDirectory: true, size: 0, mtime: 0 };
    return this._run((c) => this._stat(c, this._full(p)));
  }

  createReadStream(p, opts) {
    opts = opts || {};
    return new FtpReadStream(this, p, opts.start, opts.end);
  }

  async readFile(p, max) {
    const st = await this.stat(p);
    if (st.isDirectory) throw err('EIO', 'Is a directory');
    if (st.size > max) throw err('EFBIG', 'File too large');
    const parts = [];
    let len = 0;
    await new Promise((resolve, reject) => {
      const s = this.createReadStream(p, { start: 0, end: max });
      s.on('data', (d) => { parts.push(d); len += d.length; });
      s.on('end', resolve);
      s.on('error', reject);
    });
    if (len > max) throw err('EFBIG', 'File too large');
    return Buffer.concat(parts);
  }

  async mkdir(p) {
    return this._run(async (c) => {
      const r = await c.send('MKD ' + this._full(p));
      if (r.code !== 257 && r.code !== 250) throw replyError(r, 'mkdir');
    });
  }

  async rename(from, to) {
    return this._run(async (c) => {
      let r = await c.send('RNFR ' + this._full(from));
      if (r.code !== 350) throw replyError(r, 'rename');
      r = await c.send('RNTO ' + this._full(to));
      if (r.code !== 250 && r.code !== 200) throw replyError(r, 'rename');
    });
  }

  canRename(from, to) {
    return !!String(from || '').replace(/\//g, '') && !!String(to || '').replace(/\//g, '');
  }

  async remove(p) {
    if (!String(p || '').split('/').filter((s) => s && s !== '.').length) throw err('EACCES', 'Cannot delete the root folder');
    return this._run((c) => this._remove(c, this._full(p)));
  }

  async openWrite(p, overwrite) {
    if (!String(p || '').split('/').filter((s) => s && s !== '.').length) throw err('EACCES', 'Invalid path');
    if (!overwrite) {
      let exists = true;
      try { await this.stat(p); } catch (e) { if (e.code !== 'ENOENT') throw e; exists = false; }
      if (exists) throw err('EEXIST', 'File exists');
    }
    let c, t;
    for (let attempt = 0; ; attempt++) {
      c = await this._acquire();
      try {
        t = await c.startTransfer('STOR ' + this._full(p));
        break;
      } catch (e) {
        this._release(c);
        if (c.dead && c.uses > 1 && attempt === 0 && isConnLoss(e)) continue;
        throw e;
      }
    }
    const be = this;
    const ds = t.ds;
    let pos = 0;
    let failed = null;
    let closed = false;
    let finished = false;
    ds.on('error', (e) => { if (!failed) failed = e; });
    ds.on('close', () => { if (!finished && !failed) failed = err('ECONNRESET', 'Upload connection closed by the server'); });
    t.done.then((r) => {
      if (!finished && !failed) failed = r.code >= 300 ? replyError(r, 'upload') : err('EIO', 'Server ended the upload early');
    }, (e) => { if (!failed) failed = e; });
    const fail = () => {
      if (closed) return;
      closed = true;
      finished = true;
      ds.destroy();
      c.resync().then(() => be._release(c));
    };
    return {
      chunkSize: () => WRITE_CHUNK,
      async write(offset, buf) {
        if (closed) throw err('EIO', 'Upload already closed');
        if (failed) { const e = failed; fail(); throw e; }
        if (offset !== pos) { fail(); throw err('EIO', 'FTP uploads must be sequential'); }
        pos += buf.length;
        if (!ds.write(buf)) {
          await new Promise((resolve) => {
            const done = () => { ds.removeListener('drain', done); ds.removeListener('close', done); resolve(); };
            ds.on('drain', done);
            ds.on('close', done);
          });
        }
        if (failed) { const e = failed; fail(); throw e; }
      },
      async close() {
        if (closed) return;
        if (failed) { fail(); return; }
        finished = true;
        closed = true;
        try {
          await new Promise((resolve, reject) => {
            ds.once('error', reject);
            ds.end(resolve);
          });
          const r = await withTimeout(t.done, FINAL_TIMEOUT, () => { c.broken = true; });
          if (r.code >= 300) throw replyError(r, 'upload');
        } catch (e) {
          c.broken = c.broken || !c.dead;
          be._release(c);
          throw e;
        }
        be._release(c);
      },
    };
  }

  async space() {
    return null;
  }

  async close() {
    const idle = this.idle.splice(0);
    for (const c of idle) {
      clearTimeout(c.idleTimer);
      c.quit();
      this.total--;
    }
  }
}

FTPBackend.parseListLine = parseListLine;
FTPBackend.parseMlsxLine = parseMlsxLine;
module.exports = FTPBackend;
