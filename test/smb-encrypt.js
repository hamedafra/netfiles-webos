'use strict';
// Encrypted-share test: SMB_HOST/PORT/USER/PASS, SMB_ENC_SHARE with hello.txt and random.bin.
// node test/smb-encrypt.js <md5 of random.bin>   (NF_JS_CCM=1 forces the JS AES-CCM)
const crypto = require('crypto');
const SMBClient = require('../src/smb/client');
const aead = require('../src/smb/aead');
const env = process.env;
(async () => {
  const c = new SMBClient({ host: env.SMB_HOST, port: +env.SMB_PORT || 445, user: env.SMB_USER, password: env.SMB_PASS });
  const info = await c.connect();
  const share = env.SMB_ENC_SHARE || 'secret';
  const list = await c.readdir(share, '');
  const h = await c.openRead(share, 'hello.txt');
  const hello = (await h.read(0, h.size)).toString();
  await h.close();
  const t0 = Date.now();
  const md5 = crypto.createHash('md5');
  let n = 0;
  await new Promise((res, rej) => c.createReadStream(share, 'random.bin').on('data', (d) => { md5.update(d); n += d.length; }).on('end', res).on('error', rej));
  const ms = Date.now() - t0;
  const w = await c.openWrite(share, 'written.txt', true);
  const payload = Buffer.from('written through ' + (aead.NATIVE_CCM ? 'native' : 'JS') + ' AES-CCM ' + Date.now());
  await w.write(0, payload);
  await w.close();
  const r = await c.openRead(share, 'written.txt');
  const back = await r.read(0, r.size);
  await r.close();
  await c.remove(share, 'written.txt');
  const sum = md5.digest('hex');
  console.log({ dialect: info.dialect, encrypted: info.encrypted, cipher: aead.NATIVE_CCM ? 'native CCM' : 'JS CCM', files: list.map((e) => e.name).join(','), hello, streamed: n, md5ok: sum === process.argv[2], MBps: (n / 1048576 / (ms / 1000)).toFixed(1), writeReadBack: back.equals(payload) });
  await c.close();
})().catch((e) => { console.error('FAIL', e.code, e.message); process.exit(1); });
