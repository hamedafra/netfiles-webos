'use strict';
// Crypto helpers for SMB2/3 + NTLM that must work on every webOS Node
// version. MD4 and RC4 are gone from OpenSSL 3 (Node 17+), so they are
// implemented here; AES-CMAC is built on AES-CBC.
const crypto = require('crypto');

function rotl(x, n) {
  return (x << n) | (x >>> (32 - n));
}

function md4(msg) {
  const len = msg.length;
  const blocks = ((len + 8) >> 6) + 1;
  const w = new Uint32Array(blocks * 16);
  for (let i = 0; i < len; i++) w[i >> 2] |= msg[i] << ((i % 4) * 8);
  w[len >> 2] |= 0x80 << ((len % 4) * 8);
  w[blocks * 16 - 2] = (len * 8) >>> 0;
  w[blocks * 16 - 1] = Math.floor(len / 0x20000000);
  let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  const F = (x, y, z) => (x & y) | (~x & z);
  const G = (x, y, z) => (x & y) | (x & z) | (y & z);
  const H = (x, y, z) => x ^ y ^ z;
  for (let i = 0; i < w.length; i += 16) {
    const X = w.subarray(i, i + 16);
    const aa = a, bb = b, cc = c, dd = d;
    for (const k of [0, 4, 8, 12]) {
      a = rotl((a + F(b, c, d) + X[k]) | 0, 3);
      d = rotl((d + F(a, b, c) + X[k + 1]) | 0, 7);
      c = rotl((c + F(d, a, b) + X[k + 2]) | 0, 11);
      b = rotl((b + F(c, d, a) + X[k + 3]) | 0, 19);
    }
    for (const k of [0, 1, 2, 3]) {
      a = rotl((a + G(b, c, d) + X[k] + 0x5a827999) | 0, 3);
      d = rotl((d + G(a, b, c) + X[k + 4] + 0x5a827999) | 0, 5);
      c = rotl((c + G(d, a, b) + X[k + 8] + 0x5a827999) | 0, 9);
      b = rotl((b + G(c, d, a) + X[k + 12] + 0x5a827999) | 0, 13);
    }
    for (const k of [0, 2, 1, 3]) {
      a = rotl((a + H(b, c, d) + X[k] + 0x6ed9eba1) | 0, 3);
      d = rotl((d + H(a, b, c) + X[k + 8] + 0x6ed9eba1) | 0, 9);
      c = rotl((c + H(d, a, b) + X[k + 4] + 0x6ed9eba1) | 0, 11);
      b = rotl((b + H(c, d, a) + X[k + 12] + 0x6ed9eba1) | 0, 15);
    }
    a = (a + aa) | 0; b = (b + bb) | 0; c = (c + cc) | 0; d = (d + dd) | 0;
  }
  const out = Buffer.alloc(16);
  out.writeInt32LE(a, 0); out.writeInt32LE(b, 4); out.writeInt32LE(c, 8); out.writeInt32LE(d, 12);
  return out;
}

function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const t = s[i]; s[i] = s[j]; s[j] = t;
  }
  const out = Buffer.alloc(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const t = s[i]; s[i] = s[j]; s[j] = t;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

function hmac(alg, key, ...parts) {
  const h = crypto.createHmac(alg, key);
  for (const p of parts) h.update(p);
  return h.digest();
}

function aesEcb(key, block) {
  const c = crypto.createCipheriv('aes-128-ecb', key, Buffer.alloc(0));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
}

function dbl(b) {
  const o = Buffer.alloc(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    o[i] = ((b[i] << 1) | carry) & 0xff;
    carry = b[i] >> 7;
  }
  if (b[0] & 0x80) o[15] ^= 0x87;
  return o;
}

// RFC 4493
function aesCmac(key, msg) {
  const k1 = dbl(aesEcb(key, Buffer.alloc(16)));
  const k2 = dbl(k1);
  const n = Math.max(1, Math.ceil(msg.length / 16));
  const complete = msg.length > 0 && msg.length % 16 === 0;
  const last = Buffer.alloc(16);
  const start = (n - 1) * 16;
  if (complete) {
    for (let i = 0; i < 16; i++) last[i] = msg[start + i] ^ k1[i];
  } else {
    msg.copy(last, 0, start);
    last[msg.length - start] = 0x80;
    for (let i = 0; i < 16; i++) last[i] ^= k2[i];
  }
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16));
  c.setAutoPadding(false);
  const out = Buffer.concat([c.update(msg.slice(0, start)), c.update(last)]);
  return out.slice(out.length - 16);
}

// SP800-108 counter-mode KDF with HMAC-SHA256, 128-bit output (MS-SMB2 3.1.4.2)
function kdf(key, label, context) {
  const i = Buffer.from([0, 0, 0, 1]);
  const l = Buffer.from([0, 0, 0, 128]);
  return hmac('sha256', key, i, label, Buffer.from([0]), context, l).slice(0, 16);
}

module.exports = { md4, rc4, hmac, aesCmac, kdf };
