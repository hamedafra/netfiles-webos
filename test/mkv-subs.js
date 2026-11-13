'use strict';
// node test/mkv-subs.js file.mkv [track] — lists tracks and extracts embedded subtitles from a local file.
const path = require('path');
const Local = require('../src/server/backends/local');
const { openReader } = require('../src/server/media/reader');
const embedded = require('../src/server/media/embedded');

(async () => {
  const file = path.resolve(process.argv[2]);
  const be = new Local({ root: path.dirname(file) });
  const p = '/' + path.basename(file);
  const reader = await openReader(be, p);
  const key = embedded.fileKey('t', p, reader);
  const tracks = await embedded.tracks(key, reader);
  console.log(tracks.map((t) => t.num + ' ' + t.type + " " + t.codec + ' ' + t.lang + ' ' + (t.name || '') + (t.sub ? ' [' + t.sub + ']' : '')).join('\n'));
  const want = process.argv[3] ? [+process.argv[3]] : tracks.filter((t) => t.sub).map((t) => t.num);
  for (const n of want) {
    const items = [];
    const t0 = Date.now();
    const r = await embedded.extract(key, reader, n, 0, (o) => items.push(o), () => false);
    items.sort((a, b) => a.s - b.s);
    const first = items[0] || {};
    console.log('track', n, r, 'items', items.length, 'ms', Date.now() - t0, 'first', first.s, first.e, first.text ? JSON.stringify(first.text) : first.pgs ? 'pgs ' + first.pgs.length : '');
  }
  await reader.close();
})().catch((e) => { console.error(e); process.exit(1); });
