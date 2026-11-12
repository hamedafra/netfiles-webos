'use strict';
// NTLMv2 (MS-NLMP) wrapped in SPNEGO, enough for SMB2/3 session setup.
const crypto = require('crypto');
const { md4, rc4, hmac } = require('./crypto');

const F = {
  UNICODE: 0x00000001,
  REQUEST_TARGET: 0x00000004,
  SIGN: 0x00000010,
  SEAL: 0x00000020,
  NTLM: 0x00000200,
  ANONYMOUS: 0x00000800,
  ALWAYS_SIGN: 0x00008000,
  EXTENDED_SESSIONSECURITY: 0x00080000,
  TARGET_INFO: 0x00800000,
  VERSION: 0x02000000,
  N128: 0x20000000,
  KEY_EXCH: 0x40000000,
  N56: 0x80000000,
};

const CLIENT_FLAGS = (F.UNICODE | F.REQUEST_TARGET | F.SIGN | F.SEAL | F.NTLM | F.ALWAYS_SIGN |
  F.EXTENDED_SESSIONSECURITY | F.VERSION | F.N128 | F.KEY_EXCH | F.N56) >>> 0;

const SIG = Buffer.from('NTLMSSP\0', 'latin1');
const VERSION = Buffer.from([10, 0, 0x61, 0x4a, 0, 0, 0, 15]); // 10.0.19041, NTLM rev 15

function utf16(s) {
  return Buffer.from(s || '', 'utf16le');
}

function negotiateMessage() {
  const b = Buffer.alloc(40);
  SIG.copy(b, 0);
  b.writeUInt32LE(1, 8);
  b.writeUInt32LE(CLIENT_FLAGS, 12);
  VERSION.copy(b, 32);
  return b;
}

function field(buf, off) {
  const len = buf.readUInt16LE(off);
  const at = buf.readUInt32LE(off + 4);
  return buf.slice(at, at + len);
}

function parseChallenge(buf) {
  if (buf.length < 48 || !buf.slice(0, 8).equals(SIG) || buf.readUInt32LE(8) !== 2) {
    throw new Error('bad NTLM challenge');
  }
  const flags = buf.readUInt32LE(20);
  const challenge = buf.slice(24, 32);
  const targetInfo = flags & F.TARGET_INFO ? field(buf, 40) : Buffer.alloc(0);
  const av = {};
  for (let o = 0; o + 4 <= targetInfo.length;) {
    const id = targetInfo.readUInt16LE(o);
    const len = targetInfo.readUInt16LE(o + 2);
    if (id === 0) break;
    av[id] = targetInfo.slice(o + 4, o + 4 + len);
    o += 4 + len;
  }
  return {
    raw: buf, flags, challenge, targetInfo,
    timestamp: av[7] || null,
    domain: av[2] ? av[2].toString('utf16le') : '',
    computer: av[1] ? av[1].toString('utf16le') : '',
    dnsComputer: av[3] ? av[3].toString('utf16le') : '',
  };
}

function filetimeNow() {
  const t = BigIntSafeFiletime(Date.now());
  return t;
}

// FILETIME (100 ns since 1601) without BigInt, for old Node.
function BigIntSafeFiletime(ms) {
  const b = Buffer.alloc(8);
  const ticks = ms * 10000 + 116444736000000000;
  const hi = Math.floor(ticks / 4294967296);
  const lo = ticks - hi * 4294967296;
  b.writeUInt32LE(lo >>> 0, 0);
  b.writeUInt32LE(hi >>> 0, 4);
  return b;
}

// Returns { message, sessionKey } for the AUTHENTICATE step.
function authenticateMessage(chal, opts) {
  const user = opts.user || '';
  const domain = opts.domain || '';
  const workstation = (opts.workstation || 'LGTV').toUpperCase();
  const anonymous = !user;
  let flags = (CLIENT_FLAGS & chal.flags) | F.UNICODE;
  if (anonymous) flags |= F.ANONYMOUS;
  if (opts.noKeyExch) flags &= ~F.KEY_EXCH;
  flags >>>= 0;
  // With a MIC, MsvAvFlags (id 6) gets bit 0x2 in the target info we echo back.
  const useMic = !!opts.mic && !anonymous && !!chal.timestamp && !!opts.negotiate;
  let targetInfo = chal.targetInfo;
  if (useMic) targetInfo = withAvFlags(chal.targetInfo, 0x2);

  let lm, nt, sessionKey = null, encKey = Buffer.alloc(0);
  if (anonymous) {
    lm = Buffer.alloc(1);
    nt = Buffer.alloc(0);
  } else {
    const ntHash = md4(utf16(opts.password || ''));
    const ntowf2 = hmac('md5', ntHash, utf16(user.toUpperCase() + domain));
    const cc = crypto.randomBytes(8);
    const time = chal.timestamp || filetimeNow();
    const temp = Buffer.concat([
      Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]), time, cc, Buffer.alloc(4), targetInfo, Buffer.alloc(4),
    ]);
    const proof = hmac('md5', ntowf2, chal.challenge, temp);
    nt = Buffer.concat([proof, temp]);
    lm = chal.timestamp ? Buffer.alloc(24) : Buffer.concat([hmac('md5', ntowf2, chal.challenge, cc), cc]);
    const baseKey = hmac('md5', ntowf2, proof);
    if (flags & F.KEY_EXCH) {
      sessionKey = crypto.randomBytes(16);
      encKey = rc4(baseKey, sessionKey);
    } else {
      sessionKey = baseKey;
    }
  }

  const dom = utf16(domain), usr = utf16(user), ws = utf16(workstation);
  const payload = [lm, nt, dom, usr, ws, encKey];
  const head = Buffer.alloc(88);
  SIG.copy(head, 0);
  head.writeUInt32LE(3, 8);
  let off = 88;
  const at = [12, 20, 28, 36, 44, 52];
  payload.forEach((p, i) => {
    head.writeUInt16LE(p.length, at[i]);
    head.writeUInt16LE(p.length, at[i] + 2);
    head.writeUInt32LE(off, at[i] + 4);
    off += p.length;
  });
  head.writeUInt32LE(flags, 60);
  VERSION.copy(head, 64);
  const message = Buffer.concat([head].concat(payload));
  if (useMic && sessionKey) hmac('md5', sessionKey, opts.negotiate, chal.raw, message).copy(message, 72);
  return { message, sessionKey, flags, mic: useMic && !!sessionKey };
}

// SPNEGO mechListMIC: an NTLMSSP signature (sequence 0) over the DER mechTypes
// list from our NegTokenInit. Required by servers once the NTLM MIC is present.
function mechListMic(sessionKey, flags) {
  const crypto2 = require('crypto');
  const md5 = (a, b) => crypto2.createHash('md5').update(a).update(b).digest();
  const signKey = md5(sessionKey, Buffer.from('session key to client-to-server signing key magic constant\0', 'latin1'));
  const sealKey = md5(sessionKey, Buffer.from('session key to client-to-server sealing key magic constant\0', 'latin1'));
  const seq = Buffer.alloc(4);
  let checksum = hmac('md5', signKey, seq, MECH_TYPES).slice(0, 8);
  if (flags & F.KEY_EXCH) checksum = rc4(sealKey, checksum);
  const sig = Buffer.alloc(16);
  sig.writeUInt32LE(1, 0);
  checksum.copy(sig, 4);
  seq.copy(sig, 12);
  return sig;
}

function withAvFlags(info, bits) {
  const out = [];
  let have = false;
  for (let o = 0; o + 4 <= info.length;) {
    const id = info.readUInt16LE(o), len = info.readUInt16LE(o + 2);
    if (id === 0) break;
    let v = info.slice(o + 4, o + 4 + len);
    if (id === 6) { v = Buffer.from(v); v.writeUInt32LE((v.readUInt32LE(0) | bits) >>> 0, 0); have = true; }
    const h = Buffer.alloc(4); h.writeUInt16LE(id, 0); h.writeUInt16LE(v.length, 2);
    out.push(h, v);
    o += 4 + len;
  }
  if (!have) { const f = Buffer.alloc(8); f.writeUInt16LE(6, 0); f.writeUInt16LE(4, 2); f.writeUInt32LE(bits, 4); out.push(f); }
  out.push(Buffer.alloc(4));
  return Buffer.concat(out);
}

// ---- minimal DER for SPNEGO ----
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  if (n < 0x10000) return Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]);
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
const OID_SPNEGO = Buffer.from('06062b0601050502', 'hex');
const OID_NTLM = Buffer.from('060a2b06010401823702020a', 'hex');

const MECH_TYPES = tlv(0x30, OID_NTLM);

function spnegoInit(ntlmToken) {
  const mechTypes = tlv(0xa0, MECH_TYPES);
  const token = tlv(0xa2, tlv(0x04, ntlmToken));
  return tlv(0x60, Buffer.concat([OID_SPNEGO, tlv(0xa0, tlv(0x30, Buffer.concat([mechTypes, token])))]));
}

function spnegoResp(ntlmToken, mic) {
  const parts = [tlv(0xa2, tlv(0x04, ntlmToken))];
  if (mic) parts.push(tlv(0xa3, tlv(0x04, mic)));
  return tlv(0xa1, tlv(0x30, Buffer.concat(parts)));
}

// Walks the DER tree and returns the first OCTET STRING that holds an NTLMSSP message.
function findNtlmToken(buf) {
  if (buf.slice(0, 8).equals(SIG)) return buf;
  let found = null;
  (function walk(b) {
    let o = 0;
    while (o + 2 <= b.length && !found) {
      const tag = b[o];
      let len = b[o + 1];
      let hdr = 2;
      if (len & 0x80) {
        const n = len & 0x7f;
        len = 0;
        for (let i = 0; i < n; i++) len = len * 256 + b[o + 2 + i];
        hdr = 2 + n;
      }
      const content = b.slice(o + hdr, o + hdr + len);
      if (tag === 0x04 && content.slice(0, 8).equals(SIG)) { found = content; return; }
      if (tag & 0x20) walk(tag === 0x60 ? content : content);
      o += hdr + len;
    }
  })(buf);
  return found;
}

module.exports = { negotiateMessage, parseChallenge, authenticateMessage, mechListMic, spnegoInit, spnegoResp, findNtlmToken };
