'use strict';
// ZIP writer/reader through the local backend, checked against the system's
// unzip and Python's zipfile. Run: node test/zip.js  (and with NF_ZIP_FORCE64=1)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const zip = require('../src/server/zip');
const Local = require('../src/server/backends/local');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-zip-'));
const src = path.join(root, 'src');
fs.mkdirSync(path.join(src, 'Album', 'فیلم‌ها', 'empty'), { recursive: true });
const files = {
  'Album/notes.txt': Buffer.from('hello zip\n'.repeat(5000)),
  'Album/فیلم‌ها/clip.mp4': crypto.randomBytes(3 * 1048576 + 17),
  'Album/zero.bin': Buffer.alloc(0),
  'Album/random.bin': crypto.randomBytes(200000),
  'single.txt': Buffer.from('one file'),
};
for (const k of Object.keys(files)) fs.writeFileSync(path.join(src, k), files[k]);
const be = new Local({ root });

(async () => {
  assert.strictEqual(zip.crc32(Buffer.from('123456789')), 0xCBF43926);
  assert.strictEqual(zip.safeName('../../etc/passwd'), 'etc/passwd');
  assert.strictEqual(zip.safeName('C:\\x\\..\\y.txt'), 'x/y.txt');

  // Write: two top-level items, as the job does.
  const out = path.join(root, 'out.zip');
  const w = await be.openWrite('/out.zip', false);
  let bytes = 0, done = 0;
  try {
    await zip.writeZip(be, ['/src/Album', '/src/single.txt'], w, { cancelled: () => false, onBytes: (n) => { bytes += n; }, done: () => { done++; } });
  } finally { await w.close(); }
  const total = Object.keys(files).reduce((a, k) => a + files[k].length, 0);
  assert.strictEqual(bytes, total);
  assert.strictEqual(done, Object.keys(files).length);
  execFileSync('unzip', ['-tq', out], { stdio: 'pipe' });
  const py = "import zipfile,sys,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename:[i.file_size,i.compress_type] for i in z.infolist()}))";
  const info = JSON.parse(execFileSync('python3', ['-c', py, out]).toString());
  assert.deepStrictEqual(info['Album/notes.txt'], [50000, 8]);
  assert.deepStrictEqual(info['Album/فیلم‌ها/clip.mp4'], [files['Album/فیلم‌ها/clip.mp4'].length, 0]);
  assert.ok(info['Album/فیلم‌ها/empty/']);
  assert.ok(info['single.txt']);

  // Read back our own archive, and one made by Python (deflate, no data descriptors).
  const check = async (zipPath, dest) => {
    await zip.extractZip(be, zipPath, be, dest, { cancelled: () => false });
    for (const k of Object.keys(files)) {
      assert.ok(fs.readFileSync(path.join(root, dest, k)).equals(files[k]), dest + ' ' + k);
    }
    assert.ok(fs.statSync(path.join(root, dest, 'Album', 'فیلم‌ها', 'empty')).isDirectory());
  };
  await check('/out.zip', '/x1', true);
  const pyZip = path.join(root, 'py.zip');
  execFileSync('python3', ['-c', "import zipfile,sys,os\nz=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)\nos.chdir(sys.argv[2])\nfor d,ds,fs in os.walk('.'):\n  for x in ds: z.write(os.path.join(d,x)[2:])\n  for f in fs: z.write(os.path.join(d,f)[2:])\nz.close()", pyZip, src]);
  await check('/py.zip', '/x2', true);

  // Cancel removes nothing it should not and stops.
  const w2 = await be.openWrite('/cancel.zip', false);
  let n = 0;
  await assert.rejects(zip.writeZip(be, ['/src/Album'], w2, { cancelled: () => ++n > 3 }), (e) => e.code === 'ECANCELED');
  await w2.close();

  // Not a zip.
  await assert.rejects(zip.extractZip(be, '/src/single.txt', be, '/x3', {}), (e) => e.code === 'EINVAL');
  fs.rmSync(root, { recursive: true, force: true });
  console.log('zip tests passed' + (process.env.NF_ZIP_FORCE64 ? ' (ZIP64 entries)' : ''));
})().catch((e) => { console.error(e); process.exit(1); });
