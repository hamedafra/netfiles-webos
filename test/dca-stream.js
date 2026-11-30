'use strict';
// node test/dca-stream.js in.mkv out.mkv [startByte]
// Runs the live DCA -> AC-3 audio converter over a local MKV (from 0 or from the cluster
// before startByte) and writes the result, which must have the same size.
const fs = require('fs');
const path = require('path');
const Local = require('../src/server/backends/local');
const { openReader } = require('../src/server/media/reader');
const { readInfo } = require('../src/server/media/mkv');
const ds = require('../src/server/media/dca-stream');

(async () => {
  const [inp, outp, startArg] = process.argv.slice(2);
  const file = path.resolve(inp);
  const reader = await openReader(new Local({ root: path.dirname(file) }), '/' + path.basename(file));
  const info = await readInfo(reader);
  const prep = await ds.prepare(reader, info);
  if (!prep) { console.log('nothing to convert'); process.exit(1); }
  console.log('prep', { track: prep.track, t0: prep.t0, frameDur: prep.frameDur, bitrate: prep.bitrate, speakers: prep.speakers, lfe: prep.lfe, clusters: prep.clusters.length });
  const start = startArg ? ds.startFor(prep, +startArg, info.firstCluster) : 0;
  const out = fs.openSync(outp, 'w');
  let wpos = start;
  const t0 = Date.now();
  const tr = new ds.Transformer(prep, start, (b) => { fs.writeSync(out, b, 0, b.length, wpos); wpos += b.length; });
  const CH = 1048576;
  for (let p = start; p < reader.size; p += CH) tr.push(await reader.read(p, Math.min(CH, reader.size - p)));
  tr.end();
  fs.closeSync(out);
  console.log('in', reader.size - start, 'out', wpos - start, 'same size', wpos === reader.size, 'error', tr.error ? tr.error.message : null, 'secs', (Date.now() - t0) / 1000);
  await reader.close();
})().catch((e) => { console.error(e); process.exit(1); });
