'use strict';
// AES-128-GCM / AES-128-CCM (16-byte tag) for SMB 3 encryption.
// Node < 10 (webOS 4-6) has no AES-CCM, so it is built here from the native
// AES-CTR and AES-CBC ciphers (NIST SP 800-38C / RFC 3610), which every Node has.
const crypto = require('crypto');

const NATIVE_CCM = !process.env.NF_JS_CCM && (() => {
  try {
    crypto.createCipheriv('aes-128-ccm', Buffer.alloc(16), Buffer.alloc(11), { authTagLength: 16 });
    return true;
  } catch (e) {
    return false;
  }
})();

function xor16(a, b) { const o = Buffer.alloc(16); for (let i = 0; i < 16; i++) o[i] = a[i] ^ b[i]; return o; }

// CBC-MAC over B0 || encoded AAD || message, zero-padded to blocks.
function cbcMac(key, nonce, aad, msg) {
  const L = 15 - nonce.length;
  const b0 = Buffer.alloc(16);
  b0[0] = (aad.length ? 0x40 : 0) | (((16 - 2) / 2) << 3) | (L - 1);
  nonce.copy(b0, 1);
  for (let i = 0, n = msg.length; i < L; i++, n = Math.floor(n / 256)) b0[15 - i] = n & 255;
  const parts = [b0];
  if (aad.length) {
    const head = Buffer.alloc(2);
    head.writeUInt16BE(aad.length, 0); // SMB's AAD is 32 bytes, far below 2^16 - 2^8
    const a = Buffer.concat([head, aad]);
    parts.push(a, Buffer.alloc((16 - (a.length % 16)) % 16));
  }
  parts.push(msg, Buffer.alloc((16 - (msg.length % 16)) % 16));
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16));
  c.setAutoPadding(false);
  const out = Buffer.concat([c.update(Buffer.concat(parts)), c.final()]);
  return out.slice(out.length - 16);
}

function counter(nonce, i) {
  const a = Buffer.alloc(16);
  a[0] = 15 - nonce.length - 1;
  nonce.copy(a, 1);
  a.writeUInt32BE(i, 12);
  return a;
}

function ctr(key, nonce, data) {
  const c = crypto.createCipheriv('aes-128-ctr', key, counter(nonce, 1));
  return Buffer.concat([c.update(data), c.final()]);
}

function s0(key, nonce) {
  const c = crypto.createCipheriv('aes-128-ecb', key, Buffer.alloc(0));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(counter(nonce, 0)), c.final()]);
}

// -> { data, tag }
function seal(gcm, key, nonce, aad, msg) {
  if (gcm || NATIVE_CCM) {
    const c = crypto.createCipheriv(gcm ? 'aes-128-gcm' : 'aes-128-ccm', key, nonce, { authTagLength: 16 });
    if (gcm) c.setAAD(aad); else c.setAAD(aad, { plaintextLength: msg.length });
    const data = Buffer.concat([c.update(msg), c.final()]);
    return { data, tag: c.getAuthTag() };
  }
  const tag = xor16(cbcMac(key, nonce, aad, msg), s0(key, nonce));
  return { data: ctr(key, nonce, msg), tag };
}

// Throws on a bad tag.
function open(gcm, key, nonce, aad, data, tag) {
  if (gcm || NATIVE_CCM) {
    const d = crypto.createDecipheriv(gcm ? 'aes-128-gcm' : 'aes-128-ccm', key, nonce, { authTagLength: 16 });
    d.setAuthTag(tag);
    if (gcm) d.setAAD(aad); else d.setAAD(aad, { plaintextLength: data.length });
    return Buffer.concat([d.update(data), d.final()]);
  }
  const msg = ctr(key, nonce, data);
  const want = xor16(cbcMac(key, nonce, aad, msg), s0(key, nonce));
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= want[i] ^ tag[i];
  if (diff) throw Object.assign(new Error('Unsupported state or unable to authenticate data'), { code: 'EAUTHTAG' });
  return msg;
}

module.exports = { seal, open, NATIVE_CCM, _test: { cbcMac, ctr, s0, xor16 } };
