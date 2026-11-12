'use strict';
// Low-level SMB2/3 connection: transport framing, negotiate, NTLM session
// setup, credits, signing (HMAC-SHA256 / AES-CMAC) and encryption (AES-CCM/GCM).
const net = require('net');
const crypto = require('crypto');
const EventEmitter = require('events');
const { hmac, aesCmac, kdf } = require('./crypto');
const ntlm = require('./ntlm');
const { CMD, STATUS, SMBError } = require('./constants');

const D202 = 0x0202, D210 = 0x0210, D300 = 0x0300, D302 = 0x0302, D311 = 0x0311;
const PROTO = Buffer.from([0xfe, 0x53, 0x4d, 0x42]);
const TRANSFORM = Buffer.from([0xfd, 0x53, 0x4d, 0x42]);
const FLAG_RESPONSE = 0x1, FLAG_ASYNC = 0x2, FLAG_SIGNED = 0x8;
const CIPHER_CCM = 1, CIPHER_GCM = 2;

function u64(buf, off) {
  return buf.readUInt32LE(off) + buf.readUInt32LE(off + 4) * 4294967296;
}
function w64(buf, v, off) {
  const hi = Math.floor(v / 4294967296);
  buf.writeUInt32LE((v - hi * 4294967296) >>> 0, off);
  buf.writeUInt32LE(hi >>> 0, off + 4);
}

class Connection extends EventEmitter {
  constructor(opts) {
    super();
    this.host = opts.host;
    this.port = opts.port || 445;
    this.timeout = opts.timeout || 30000;
    this.connectTimeout = opts.connectTimeout || 8000;
    this.messageId = 0;
    this.credits = 1;
    this.waiters = [];
    this.pending = new Map();
    this.rx = Buffer.alloc(0);
    this.closed = false;
    this.sessionId = 0;
    this.sessionIdBuf = Buffer.alloc(8);
    this.signingKey = null;
    this.sign = false;
    this.encryptSession = false;
    this.encKey = this.decKey = null;
    this.cipher = CIPHER_CCM;
    this.preauth = Buffer.alloc(64);
    this.clientGuid = crypto.randomBytes(16);
  }

  // ---------------- transport ----------------
  open() {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: this.host, port: this.port });
      this.sock = sock;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        sock.destroy();
        reject(new SMBError('connect timeout to ' + this.host, 'ETIMEDOUT'));
      }, this.connectTimeout);
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 30000);
      sock.on('connect', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      });
      sock.on('data', (d) => this._onData(d));
      sock.on('error', (e) => {
        if (!done) { done = true; clearTimeout(timer); reject(e); }
        this._fail(e);
      });
      sock.on('close', () => this._fail(new SMBError('connection closed', 'ECONNRESET')));
    });
  }

  close() {
    if (this.sock) this.sock.destroy();
    this._fail(new SMBError('connection closed', 'ECONNRESET'));
  }

  _fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    for (const w of this.waiters) w.reject(err);
    this.waiters = [];
    this.emit('close', err);
  }

  _onData(d) {
    this.rx = this.rx.length ? Buffer.concat([this.rx, d]) : d;
    while (this.rx.length >= 4) {
      const len = (this.rx[1] << 16) | (this.rx[2] << 8) | this.rx[3];
      if (this.rx.length < 4 + len) break;
      const frame = this.rx.slice(4, 4 + len);
      this.rx = this.rx.slice(4 + len);
      try {
        this._onFrame(frame);
      } catch (e) {
        this.sock.destroy();
        this._fail(e);
        return;
      }
    }
  }

  _onFrame(frame) {
    if (frame.slice(0, 4).equals(TRANSFORM)) frame = this._decrypt(frame);
    // Compounded responses are split by NextCommand.
    for (let off = 0; off < frame.length;) {
      if (!frame.slice(off, off + 4).equals(PROTO)) throw new SMBError('bad SMB2 frame', 'EPROTO');
      const next = frame.readUInt32LE(off + 20);
      const msg = next ? frame.slice(off, off + next) : frame.slice(off);
      this._onMessage(msg);
      if (!next) break;
      off += next;
    }
  }

  _onMessage(msg) {
    const status = msg.readUInt32LE(8);
    const flags = msg.readUInt32LE(16);
    const grant = msg.readUInt16LE(14);
    const mid = u64(msg, 24);
    if (grant) { this.credits += grant; this._wake(); }
    const p = this.pending.get(mid);
    if (!p) return; // oplock break or unknown
    if (status === STATUS.PENDING && (flags & FLAG_ASYNC)) {
      p.asyncId = msg.slice(32, 40);
      return;
    }
    this.pending.delete(mid);
    clearTimeout(p.timer);
    p.resolve({ status, flags, raw: msg, body: msg.slice(64), header: msg.slice(0, 64) });
  }

  _wake() {
    while (this.waiters.length && this.credits >= this.waiters[0].charge) {
      const w = this.waiters.shift();
      this.credits -= w.charge;
      w.resolve();
    }
  }

  _takeCredits(charge) {
    if (this.closed) return Promise.reject(new SMBError('connection closed', 'ECONNRESET'));
    if (!this.waiters.length && this.credits >= charge) {
      this.credits -= charge;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => this.waiters.push({ charge, resolve, reject }));
  }

  // ---------------- requests ----------------
  async request(cmd, body, opts) {
    opts = opts || {};
    const charge = this.multiCredit ? Math.max(1, opts.creditCharge || 1) : 1;
    await this._takeCredits(charge);
    if (this.closed) throw new SMBError('connection closed', 'ECONNRESET');
    const mid = this.messageId;
    this.messageId += charge;
    const hdr = Buffer.alloc(64);
    PROTO.copy(hdr, 0);
    hdr.writeUInt16LE(64, 4);
    hdr.writeUInt16LE(this.multiCredit ? charge : 0, 6);
    hdr.writeUInt16LE(cmd, 12);
    hdr.writeUInt16LE(Math.min(charge + 64, 512), 14);
    w64(hdr, mid, 24);
    hdr.writeUInt32LE(0xfeff, 32);
    hdr.writeUInt32LE(opts.treeId || 0, 36);
    this.sessionIdBuf.copy(hdr, 40);
    let msg = Buffer.concat([hdr, body]);
    const encrypt = this.encKey && (this.encryptSession || opts.encrypt);
    // SMB 3.1.1 servers reject an unsigned TREE_CONNECT even when signing is optional.
    const mustSign = this.sign || (cmd === CMD.TREE_CONNECT && this.dialect === D311);
    if (!encrypt && mustSign && this.signingKey && cmd !== CMD.NEGOTIATE) {
      msg.writeUInt32LE(FLAG_SIGNED, 16);
      this._signInto(msg);
    }
    if (opts.onRequest) opts.onRequest(msg);
    const wire = encrypt ? this._encrypt(msg) : msg;
    const res = new Promise((resolve, reject) => {
      const p = { resolve, reject, timer: null };
      p.timer = setTimeout(() => {
        this.pending.delete(mid);
        reject(new SMBError('request timed out (' + cmd + ')', 'ETIMEDOUT'));
        // The server never answered: the connection is unusable from here.
        this.close();
      }, opts.timeout || this.timeout);
      this.pending.set(mid, p);
    });
    const len = Buffer.alloc(4);
    len.writeUInt32BE(wire.length, 0);
    this.sock.write(Buffer.concat([len, wire]));
    const r = await res;
    if (!opts.allow || opts.allow.indexOf(r.status) < 0) {
      if (r.status !== STATUS.SUCCESS) throw new SMBError(null, r.status);
    }
    return r;
  }

  _signInto(msg) {
    msg.fill(0, 48, 64);
    const sig = this.dialect >= D300
      ? aesCmac(this.signingKey, msg)
      : hmac('sha256', this.signingKey, msg).slice(0, 16);
    sig.copy(msg, 48, 0, 16);
  }

  _encrypt(msg) {
    const th = Buffer.alloc(52);
    TRANSFORM.copy(th, 0);
    const nonceLen = this.cipher === CIPHER_GCM ? 12 : 11;
    const nonce = crypto.randomBytes(nonceLen);
    nonce.copy(th, 20);
    th.writeUInt32LE(msg.length, 36);
    th.writeUInt16LE(1, 42);
    this.sessionIdBuf.copy(th, 44);
    const aad = th.slice(20, 52);
    const alg = this.cipher === CIPHER_GCM ? 'aes-128-gcm' : 'aes-128-ccm';
    const c = crypto.createCipheriv(alg, this.encKey, nonce, { authTagLength: 16 });
    if (this.cipher === CIPHER_GCM) c.setAAD(aad); else c.setAAD(aad, { plaintextLength: msg.length });
    const enc = Buffer.concat([c.update(msg), c.final()]);
    c.getAuthTag().copy(th, 4);
    return Buffer.concat([th, enc]);
  }

  _decrypt(frame) {
    if (!this.decKey) throw new SMBError('encrypted message without key', 'EPROTO');
    const th = frame.slice(0, 52);
    const size = th.readUInt32LE(36);
    const nonceLen = this.cipher === CIPHER_GCM ? 12 : 11;
    const nonce = th.slice(20, 20 + nonceLen);
    const alg = this.cipher === CIPHER_GCM ? 'aes-128-gcm' : 'aes-128-ccm';
    const d = crypto.createDecipheriv(alg, this.decKey, nonce, { authTagLength: 16 });
    d.setAuthTag(th.slice(4, 20));
    const data = frame.slice(52, 52 + size);
    if (this.cipher === CIPHER_GCM) d.setAAD(th.slice(20, 52)); else d.setAAD(th.slice(20, 52), { plaintextLength: data.length });
    return Buffer.concat([d.update(data), d.final()]);
  }

  // ---------------- negotiate ----------------
  async negotiate() {
    const dialects = [D202, D210, D300, D302, D311];
    const fixed = Buffer.alloc(36);
    fixed.writeUInt16LE(36, 0);
    fixed.writeUInt16LE(dialects.length, 2);
    fixed.writeUInt16LE(1, 4); // signing enabled
    fixed.writeUInt32LE(0x44, 8); // LARGE_MTU | ENCRYPTION
    this.clientGuid.copy(fixed, 12);
    const dl = Buffer.alloc(dialects.length * 2);
    dialects.forEach((d, i) => dl.writeUInt16LE(d, i * 2));
    let body = Buffer.concat([fixed, dl]);
    // Negotiate contexts (SMB 3.1.1) start 8-byte aligned from the header start.
    const pad = (8 - ((64 + body.length) % 8)) % 8;
    body = Buffer.concat([body, Buffer.alloc(pad)]);
    const ctxOff = 64 + body.length;
    const preauthData = Buffer.concat([Buffer.from([1, 0, 32, 0, 1, 0]), crypto.randomBytes(32)]);
    const encData = Buffer.from([2, 0, CIPHER_GCM, 0, CIPHER_CCM, 0]);
    const ctx = (type, data, last) => {
      const h = Buffer.alloc(8);
      h.writeUInt16LE(type, 0);
      h.writeUInt16LE(data.length, 2);
      const p = last ? 0 : (8 - (data.length % 8)) % 8;
      return Buffer.concat([h, data, Buffer.alloc(p)]);
    };
    body = Buffer.concat([body, ctx(1, preauthData), ctx(2, encData, true)]);
    body.writeUInt32LE(ctxOff, 28);
    body.writeUInt16LE(2, 32);

    let reqMsg;
    const r = await this.request(CMD.NEGOTIATE, body, { onRequest: (m) => { reqMsg = m; } });
    const b = r.body;
    this.dialect = b.readUInt16LE(4);
    if (dialects.indexOf(this.dialect) < 0) throw new SMBError('server chose unsupported dialect 0x' + this.dialect.toString(16), 'EPROTO');
    this.serverSecurityMode = b.readUInt16LE(2);
    this.serverCaps = b.readUInt32LE(24);
    this.maxTransact = b.readUInt32LE(28);
    this.maxRead = b.readUInt32LE(32);
    this.maxWrite = b.readUInt32LE(36);
    this.multiCredit = this.dialect >= D210 && !!(this.serverCaps & 0x4);
    const secOff = b.readUInt16LE(56), secLen = b.readUInt16LE(58);
    this.serverGssToken = r.raw.slice(secOff, secOff + secLen);
    this.cipher = CIPHER_CCM;
    if (this.dialect === D311) {
      const count = b.readUInt16LE(6);
      let off = b.readUInt32LE(60);
      for (let i = 0; i < count; i++) {
        const type = r.raw.readUInt16LE(off);
        const len = r.raw.readUInt16LE(off + 2);
        const data = r.raw.slice(off + 8, off + 8 + len);
        if (type === 2 && data.readUInt16LE(0) >= 1) this.cipher = data.readUInt16LE(2);
        off += 8 + len;
        off += (8 - (off % 8)) % 8;
      }
      this.preauth = this._hash(this._hash(this.preauth, reqMsg), r.raw);
    }
    this.canEncrypt = this.dialect >= D300 && (this.dialect === D311 ? (this.cipher === CIPHER_GCM || this.cipher === CIPHER_CCM) : !!(this.serverCaps & 0x40));
  }

  _hash(prev, msg) {
    return crypto.createHash('sha512').update(prev).update(msg).digest();
  }

  // ---------------- session setup ----------------
  async login(cred) {
    cred = cred || {};
    let user = cred.user || '';
    let domain = cred.domain || '';
    const m = /^([^\\/]+)[\\/](.+)$/.exec(user);
    if (m) { domain = m[1]; user = m[2]; }
    const at = /^([^@]+)@(.+)$/.exec(user);
    if (at && !domain) { user = at[1]; domain = at[2]; }

    let preauth = this.preauth;
    const neg = ntlm.negotiateMessage();
    const setup = (token) => {
      const f = Buffer.alloc(24);
      f.writeUInt16LE(25, 0);
      f[3] = 1; // signing enabled
      f.writeUInt16LE(64 + 24, 12);
      f.writeUInt16LE(token.length, 14);
      return Buffer.concat([f, token]);
    };
    let req1;
    const r1 = await this.request(CMD.SESSION_SETUP, setup(ntlm.spnegoInit(neg)), {
      allow: [STATUS.MORE_PROCESSING_REQUIRED], onRequest: (msg) => { req1 = msg; },
    });
    if (r1.status !== STATUS.MORE_PROCESSING_REQUIRED) throw new SMBError('unexpected session setup reply', r1.status);
    this.sessionIdBuf = Buffer.from(r1.header.slice(40, 48));
    this.sessionId = u64(r1.header, 40);
    if (this.dialect === D311) preauth = this._hash(this._hash(preauth, req1), r1.raw);
    const secOff = r1.body.readUInt16LE(4), secLen = r1.body.readUInt16LE(6);
    const tok = ntlm.findNtlmToken(r1.raw.slice(secOff, secOff + secLen));
    if (!tok) throw new SMBError('server did not offer NTLM', 'EAUTH');
    const chal = ntlm.parseChallenge(tok);
    this.serverName = chal.dnsComputer || chal.computer;
    const v = cred.variant || {};
    const useDomain = v.domain === 'server' ? chal.domain : v.domain !== undefined ? v.domain : domain;
    this.ntlmInfo = { serverDomain: chal.domain, computer: chal.computer, dns: chal.dnsComputer, flags: chal.flags.toString(16), timestamp: !!chal.timestamp };
    // Send the NTLM MIC by default (macOS requires it); callers can turn it off.
    const wantMic = v.mic !== undefined ? v.mic : true;
    const auth = ntlm.authenticateMessage(chal, { user, password: cred.password, domain: useDomain, mic: wantMic, noKeyExch: v.noKeyExch, negotiate: neg });
    const listMic = auth.mic && v.mechListMic !== false ? ntlm.mechListMic(auth.sessionKey, auth.flags) : null;
    let req2;
    const r2 = await this.request(CMD.SESSION_SETUP, setup(ntlm.spnegoResp(auth.message, listMic)), {
      onRequest: (msg) => { req2 = msg; },
    });
    if (this.dialect === D311) preauth = this._hash(preauth, req2);
    const sflags = r2.body.readUInt16LE(2);
    this.guest = !!(sflags & 0x3) || !user;
    const sk = auth.sessionKey;
    if (sk && !this.guest) {
      if (this.dialect >= D300) {
        const L = (s) => Buffer.from(s + '\0', 'latin1');
        if (this.dialect === D311) {
          this.signingKey = kdf(sk, L('SMBSigningKey'), preauth);
          this.encKey = kdf(sk, L('SMBC2SCipherKey'), preauth);
          this.decKey = kdf(sk, L('SMBS2CCipherKey'), preauth);
        } else {
          this.signingKey = kdf(sk, L('SMB2AESCMAC'), L('SmbSign'));
          this.encKey = kdf(sk, L('SMB2AESCCM'), L('ServerIn '));
          this.decKey = kdf(sk, L('SMB2AESCCM'), L('ServerOut'));
        }
      } else {
        this.signingKey = sk;
      }
      if (!this.canEncrypt) this.encKey = this.decKey = null;
      this.sign = !!(this.serverSecurityMode & 0x2) || !!cred.requireSigning;
      this.encryptSession = !!(sflags & 0x4) && !!this.encKey;
    }
    if ((sflags & 0x4) && !this.encKey) throw new SMBError('server requires encryption the client cannot provide', 'EAUTH');
    return { guest: this.guest, dialect: this.dialect, signing: this.sign, encrypted: this.encryptSession };
  }

  async logoff() {
    try { await this.request(CMD.LOGOFF, Buffer.from([4, 0, 0, 0]), { timeout: 3000 }); } catch (e) { /* ignore */ }
  }

  async echo() {
    await this.request(CMD.ECHO, Buffer.from([4, 0, 0, 0]), { timeout: 10000 });
  }
}

Connection.u64 = u64;
Connection.w64 = w64;
Connection.DIALECT_NAMES = { 0x202: '2.0.2', 0x210: '2.1', 0x300: '3.0', 0x302: '3.0.2', 0x311: '3.1.1' };
module.exports = Connection;
