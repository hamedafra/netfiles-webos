'use strict';
// Live test against a real SMB server. Usage:
//   SMB_HOST=... SMB_PORT=4445 SMB_USER=... SMB_PASS=... SMB_SHARE=test node test/smb-live.js [expectedMd5OfRandomBin]
const crypto = require('crypto');
const SMBClient = require('../src/smb/client');

const env = process.env;
const opts = { host: env.SMB_HOST, port: +env.SMB_PORT || 445, user: env.SMB_USER, password: env.SMB_PASS };
const share = env.SMB_SHARE || 'test';
let failed = 0;
function check(name, ok, extra) {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (extra ? '  ' + extra : ''));
  if (!ok) failed++;
}

(async () => {
  const c = new SMBClient(opts);
  const info = await c.connect();
  check('login', !info.guest, JSON.stringify(info));

  const shares = await c.listShares();
  check('listShares', shares.some((s) => s.name === share), shares.map((s) => s.name).join(','));

  const root = await c.readdir(share, '');
  check('readdir root', root.length > 0, root.map((e) => e.name + (e.isDirectory ? '/' : '')).join(', '));

  const photos = await c.readdir(share, 'Photos');
  check('readdir 300+ entries', photos.length >= 301, String(photos.length));

  const fa = root.find((e) => e.name === 'فیلم‌ها');
  check('unicode dir name', !!fa);
  const fa2 = await c.readdir(share, 'فیلم‌ها');
  check('readdir unicode', fa2.length === 1 && fa2[0].name === 'یادداشت.txt', fa2.map((e) => e.name).join());

  const st = await c.stat(share, 'random.bin');
  check('stat', st.size === 3000000 && !st.isDirectory, JSON.stringify(st));

  const t0 = Date.now();
  const chunks = [];
  await new Promise((res, rej) => c.createReadStream(share, 'random.bin').on('data', (d) => chunks.push(d)).on('end', res).on('error', rej));
  const all = Buffer.concat(chunks);
  const md5 = crypto.createHash('md5').update(all).digest('hex');
  check('stream whole file', all.length === 3000000 && (!process.argv[2] || md5 === process.argv[2]), md5 + ' ' + (Date.now() - t0) + 'ms');

  const part = [];
  await new Promise((res, rej) => c.createReadStream(share, 'random.bin', { start: 1000000, end: 1000099 }).on('data', (d) => part.push(d)).on('end', res).on('error', rej));
  check('range read', Buffer.concat(part).equals(all.slice(1000000, 1000100)));

  const dir = 'nf-tmp-' + Date.now();
  await c.mkdir(share, dir);
  const w = await c.openWrite(share, dir + '/up.bin', true);
  const payload = crypto.randomBytes(2500000);
  await w.write(0, payload);
  await w.close();
  const back = [];
  await new Promise((res, rej) => c.createReadStream(share, dir + '/up.bin').on('data', (d) => back.push(d)).on('end', res).on('error', rej));
  check('write + read back', Buffer.concat(back).equals(payload));
  await c.rename(share, dir + '/up.bin', dir + '/renamed ✓.bin');
  const after = await c.readdir(share, dir);
  check('rename', after.length === 1 && after[0].name === 'renamed ✓.bin', after.map((e) => e.name).join());
  await c.remove(share, dir);
  const gone = (await c.readdir(share, '')).every((e) => e.name !== dir);
  check('recursive delete', gone);

  try {
    await c.readdir(share, 'does-not-exist');
    check('missing path error', false);
  } catch (e) {
    check('missing path error', e.code === 'ENOENT', e.code + ' ' + e.message);
  }

  const space = await c.diskSpace(share);
  check('disk space', space.total > 0, JSON.stringify(space));

  if (env.SMB_ENC_SHARE) {
    const enc = await c.readdir(env.SMB_ENC_SHARE, 'Movies');
    check('encrypted share readdir', enc.length >= 1, enc.map((e) => e.name).join());
  }

  // Simulate a dropped connection: the next call must reconnect transparently.
  c.conn.sock.destroy();
  const again = await c.readdir(share, '');
  check('reconnect after drop', again.length === root.length);

  await c.close();

  const bad = new SMBClient(Object.assign({}, opts, { password: 'wrong' }));
  try {
    await bad.connect();
    check('wrong password rejected', false);
  } catch (e) {
    check('wrong password rejected', e.code === 'EAUTH', e.message);
  }

  if (env.SMB_GUEST_SHARE) {
    const g = new SMBClient({ host: opts.host, port: opts.port, user: 'guest', password: '' });
    const gi = await g.connect();
    const files = await g.readdir(env.SMB_GUEST_SHARE, '');
    check('guest share', gi.guest && files.some((f) => f.name === 'readme.txt'), files.map((f) => f.name).join());
    await g.close();
  }
  console.log(failed ? failed + ' FAILED' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('CRASH', e && e.stack, e && e.code);
  process.exit(2);
});
