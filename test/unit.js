'use strict';
// Offline tests: crypto vectors, NTLM structure, subtitles. Live SMB tests: test/smb-live.js
const assert = require('assert');
const c = require('../src/smb/crypto');
const ntlm = require('../src/smb/ntlm');
const subs = require('../src/server/subtitles');

const hex = (b) => b.toString('hex');
assert.strictEqual(hex(c.md4(Buffer.from('abc'))), 'a448017aaf21d8525fc10ae87aa6729d');
const k = Buffer.from('2b7e151628aed2a6abf7158809cf4f3c', 'hex');
assert.strictEqual(hex(c.aesCmac(k, Buffer.alloc(0))), 'bb1d6929e95937287fa37d129b756746');
assert.strictEqual(hex(c.aesCmac(k, Buffer.from('6bc1bee22e409f96e93d7e117393172a', 'hex'))), '070a16b46b4d4144f79bdd9dd04a287c');
assert.strictEqual(hex(c.rc4(Buffer.from('Key'), Buffer.from('Plaintext'))), 'bbf316e8d940af0ad3');

// MS-NLMP 4.2.4.1.1 NTOWFv2("Password", "User", "Domain")
const ntowf2 = c.hmac('md5', c.md4(Buffer.from('Password', 'utf16le')), Buffer.from('USERDomain', 'utf16le'));
assert.strictEqual(hex(ntowf2), '0c868a403bfd7a93a3001ef22ef02e3f');

const neg = ntlm.negotiateMessage();
assert.strictEqual(neg.slice(0, 8).toString('latin1'), 'NTLMSSP\0');
const wrapped = ntlm.spnegoInit(neg);
assert.ok(ntlm.findNtlmToken(wrapped).equals(neg));

assert.strictEqual(subs.decode(Buffer.from([0xd3, 0xe1, 0xc7, 0xe3])), 'سلام');
assert.strictEqual(subs.decode(Buffer.from([0xed])), 'ی');
assert.ok(subs.toVtt(Buffer.from('1\r\n00:00:01,500 --> 00:00:02,000\r\nhi\r\n'), 'a.srt').indexOf('00:00:01.500 --> 00:00:02.000') > 0);
console.log('unit tests passed');
