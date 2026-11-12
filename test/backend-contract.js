'use strict';
// Shared live test for every protocol backend (see src/server/backends/CONTRACT.md).
//   node test/backend-contract.js '<cfg json>' [--readonly] [--dir=/some/existing/writable/dir]
// Writable mode creates and removes a temporary folder under --dir (default '/').
const crypto = require('crypto');

const cfg = JSON.parse(process.argv[2] || '{}');
const readonly = process.argv.indexOf('--readonly') >= 0;
const dirArg = (process.argv.find((a) => a.indexOf('--dir=') === 0) || '--dir=/').slice(6);
const B = require('../src/server/backends/' + (cfg.type === 'ftps' ? 'ftp' : cfg.type));

let failed = 0;
function check(name, ok, extra) {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? '  ' + extra : ''));
  if (!ok) failed++;
}
function readAll(stream) {
  return new Promise((resolve, reject) => {
    const parts = [];
    stream.on('data', (d) => parts.push(d));
    stream.on('end', () => resolve(Buffer.concat(parts)));
    stream.on('error', reject);
  });
}
const join = (d, n) => (d === '/' ? '' : d.replace(/\/+$/, '')) + '/' + n;

(async () => {
  const b = new B(cfg);
  const info = await b.test();
  check('test()', !!info, JSON.stringify(info));
  const root = await b.list('/');
  check('list(/)', Array.isArray(root), root.slice(0, 8).map((e) => e.name + (e.isDirectory ? '/' : '')).join(', '));
  check('root entries well-formed', root.every((e) => typeof e.name === 'string' && typeof e.isDirectory === 'boolean' && typeof e.size === 'number' && typeof e.mtime === 'number'));
  const st = await b.stat('/');
  check('stat(/) is dir', st.isDirectory);

  try {
    await b.stat('/definitely-missing-' + Date.now());
    check('ENOENT on missing', false);
  } catch (e) {
    check('ENOENT on missing', e.code === 'ENOENT', e.code + ' ' + e.message);
  }

  if (readonly) {
    // Find some file and read it in ranges.
    let file = null;
    const walk = async (dir, depth) => {
      if (file || depth > 4) return;
      const items = await b.list(dir);
      for (const it of items) if (!it.isDirectory && it.size > 1000) { file = { path: join(dir, it.name), size: it.size }; return; }
      for (const it of items) if (it.isDirectory && !file) await walk(join(dir, it.name), depth + 1);
    };
    await walk('/', 0);
    check('found a file to read', !!file, file && file.path);
    if (file) {
      const part = await readAll(b.createReadStream(file.path, { start: 100, end: 1099 }));
      check('range read length', part.length === 1000, part.length);
      const parts = await Promise.all([0, 1, 2].map((k) => readAll(b.createReadStream(file.path, { start: k * 300, end: k * 300 + 299 }))));
      check('3 concurrent ranges', parts.every((p) => p.length === 300) && Buffer.concat(parts).slice(100, 900).equals(part.slice(0, 800)));
      const s = b.createReadStream(file.path, {});
      await new Promise((r) => s.once('data', r));
      s.destroy();
      check('destroy mid-stream', true);
    }
    await b.close();
    console.log(failed ? failed + ' FAILED' : 'all passed');
    process.exit(failed ? 1 : 0);
  }

  const base = join(dirArg, 'nf-contract-' + Date.now() + '-فارسی');
  await b.mkdir(base);
  check('mkdir', (await b.stat(base)).isDirectory);
  const payload = crypto.randomBytes(3 * 1048576 + 12345);
  const w = await b.openWrite(join(base, 'data.bin'), false, payload.length);
  const chunk = Math.min(w.chunkSize(), 1048576);
  for (let o = 0; o < payload.length; o += chunk) await w.write(o, payload.slice(o, o + chunk));
  await w.close();
  const fst = await b.stat(join(base, 'data.bin'));
  check('write + stat size', fst.size === payload.length && !fst.isDirectory, fst.size);
  try {
    const w2 = await b.openWrite(join(base, 'data.bin'), false, 1);
    await w2.write(0, Buffer.from('x'));
    await w2.close();
    check('EEXIST without overwrite', false);
  } catch (e) {
    check('EEXIST without overwrite', e.code === 'EEXIST', e.code);
  }
  const whole = await readAll(b.createReadStream(join(base, 'data.bin'), {}));
  check('full read matches', whole.equals(payload), crypto.createHash('md5').update(whole).digest('hex'));
  const range = await readAll(b.createReadStream(join(base, 'data.bin'), { start: 1048570, end: 2097160 }));
  check('range read matches', range.equals(payload.slice(1048570, 2097161)), range.length);
  const tail = await readAll(b.createReadStream(join(base, 'data.bin'), { start: payload.length - 10 }));
  check('tail read', tail.equals(payload.slice(-10)));
  const conc = await Promise.all([0, 1, 2, 3].map((k) => readAll(b.createReadStream(join(base, 'data.bin'), { start: k * 500000, end: k * 500000 + 99999 }))));
  check('4 concurrent ranges', conc.every((p, k) => p.equals(payload.slice(k * 500000, k * 500000 + 100000))));
  const s = b.createReadStream(join(base, 'data.bin'), {});
  await new Promise((r) => s.once('data', r));
  s.destroy();
  const afterDestroy = await readAll(b.createReadStream(join(base, 'data.bin'), { start: 0, end: 9 }));
  check('usable after destroy', afterDestroy.equals(payload.slice(0, 10)));

  const small = Buffer.from('سلام netfiles\n');
  const w3 = await b.openWrite(join(base, 'یادداشت.txt'), true, small.length);
  await w3.write(0, small);
  await w3.close();
  check('readFile', (await b.readFile(join(base, 'یادداشت.txt'), 1000)).equals(small));
  try {
    await b.readFile(join(base, 'data.bin'), 10);
    check('readFile EFBIG', false);
  } catch (e) {
    check('readFile EFBIG', e.code === 'EFBIG', e.code);
  }
  const listed = await b.list(base);
  check('list unicode names', listed.some((e) => e.name === 'یادداشت.txt') && listed.some((e) => e.name === 'data.bin'), listed.map((e) => e.name).join(', '));
  await b.mkdir(join(base, 'sub'));
  await b.rename(join(base, 'یادداشت.txt'), join(join(base, 'sub'), 'renamed ✓.txt'));
  const subList = await b.list(join(base, 'sub'));
  check('rename into subfolder', subList.length === 1 && subList[0].name === 'renamed ✓.txt', subList.map((e) => e.name).join());
  check('canRename same tree', b.canRename(join(base, 'a'), join(base, 'b')) === true);
  const sp = await b.space(base);
  check('space() shape', sp === null || (typeof sp.total === 'number' && typeof sp.free === 'number'), JSON.stringify(sp));
  await b.remove(base);
  let gone = false;
  try { await b.stat(base); } catch (e) { gone = e.code === 'ENOENT'; }
  check('recursive remove', gone);
  await b.close();
  const again = await b.list('/');
  check('works again after close()', Array.isArray(again));
  await b.close();

  const bad = new B(Object.assign({}, cfg, { password: 'definitely-wrong-password', secretKey: cfg.secretKey ? 'wrong' : undefined }));
  if (cfg.password || cfg.secretKey) {
    try {
      await bad.test();
      check('wrong password -> EAUTH', false);
    } catch (e) {
      check('wrong password -> EAUTH', e.code === 'EAUTH', e.code + ' ' + e.message);
    }
    await bad.close();
  }
  console.log(failed ? failed + ' FAILED' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('CRASH', e && e.stack, e && e.code);
  process.exit(2);
});
