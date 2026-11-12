'use strict';
// Checks app/src/lang/<code>.js against en.js: same keys, same {placeholders},
// same array shapes. Usage: node tools/check-lang.js [code ...]
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'app', 'src', 'lang');
function load(code) {
  const src = fs.readFileSync(path.join(dir, code + '.js'), 'utf8').replace(/export default/, 'module.exports =');
  const m = {};
  new Function('module', src)(m);
  return m.exports;
}
const en = load('en');
const codes = process.argv.slice(2).length ? process.argv.slice(2) : fs.readdirSync(dir).map((f) => f.replace(/\.js$/, '')).filter((c) => c !== 'en');
let bad = 0;
const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(',');
function cmp(a, b, where, code) {
  for (const k of Object.keys(a)) {
    if (!(k in b)) { console.log(code + ': missing ' + where + k); bad++; continue; }
    if (typeof a[k] === 'object' && !Array.isArray(a[k])) { cmp(a[k], b[k], where + k + '.', code); continue; }
    if (Array.isArray(a[k])) {
      if (!Array.isArray(b[k]) || b[k].length !== a[k].length) { console.log(code + ': array shape ' + where + k); bad++; }
      continue;
    }
    if (typeof b[k] !== 'string' || !b[k].trim()) { console.log(code + ': empty ' + where + k); bad++; continue; }
    if (ph(a[k]) !== ph(b[k])) { console.log(code + ': placeholders differ in ' + where + k + ' (' + ph(a[k]) + ' vs ' + ph(b[k]) + ')'); bad++; }
  }
  for (const k of Object.keys(b)) if (!(k in a)) { console.log(code + ': extra key ' + where + k); bad++; }
}
for (const code of codes) {
  let pack;
  try { pack = load(code); } catch (e) { console.log(code + ': does not load: ' + e.message); bad++; continue; }
  cmp(en, pack, '', code);
  if (String(pack.sizeUnits).split(',').length !== 5) { console.log(code + ': sizeUnits needs 5 comma-separated units'); bad++; }
}
console.log(bad ? bad + ' problem(s)' : 'ok: ' + codes.join(', '));
process.exit(bad ? 1 : 0);
