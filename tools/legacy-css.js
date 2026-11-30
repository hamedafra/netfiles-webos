'use strict';
// Fallback CSS for old TV browsers (webOS 4-6: Chromium 53-79), generated from
// app/style.css at build time and appended to it. Modern engines skip all of it:
//  - `inset`, `inset-inline-*`            (Chromium 87)  -> inside @supports not (inset: 0)
//  - margin/padding/border-inline-*       (Chromium 69-87) -> inside @supports not (margin-inline-start: 0)
//  - flex `gap`                           (Chromium 84)  -> under html.no-flexgap (set by the app at start)

function stripComments(css) { return css.replace(/\/\*[\s\S]*?\*\//g, ''); }

// Top-level rules only: [{ sel, decls: [[prop, value]] }]; at-rule blocks are skipped.
function parse(css) {
  css = stripComments(css);
  const rules = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open < 0) break;
    const head = css.slice(i, open).trim();
    let depth = 1, j = open + 1;
    while (j < css.length && depth) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; j++; }
    const body = css.slice(open + 1, j - 1);
    i = j;
    if (head.charAt(0) === '@') continue;
    const decls = [];
    body.split(';').forEach((d) => {
      const c = d.indexOf(':');
      if (c < 0) return;
      decls.push([d.slice(0, c).trim().toLowerCase(), d.slice(c + 1).trim()]);
    });
    rules.push({ sel: head.replace(/\s+/g, ' '), decls });
  }
  return rules;
}

const parts = (sel) => sel.split(',').map((s) => s.trim()).filter(Boolean);
// The player is always laid out left-to-right (dir="ltr" on .player), whatever the UI language.
const LTR_ONLY = /^\.(player|osd|seek-toast|big-state|audio-art)\b/;
// html[dir=x] prefix for each selector in a list (selectors already starting at html are left alone).
function withDir(sel, dir) {
  const list = parts(sel).filter((s) => !LTR_ONLY.test(s) || dir === 'ltr');
  return list.map((s) => (LTR_ONLY.test(s) ? 'html ' + s : /^html\b/.test(s) ? s.replace(/^html/, 'html[dir="' + dir + '"]') : 'html[dir="' + dir + '"] ' + s)).join(', ');
}
function boxValues(v) {
  const p = v.split(/\s+/);
  const t = p[0], r = p[1] || t, b = p[2] || t, l = p[3] || r;
  return { top: t, right: r, bottom: b, left: l };
}
const side = (logical, dir) => ((logical === 'start') === (dir === 'ltr') ? 'left' : 'right');

function generate(css) {
  const rules = parse(css);
  const inset = [], logical = [], gaps = [];
  // merged declarations per selector (flex-direction may sit in another rule)
  const bySel = {};
  rules.forEach((r) => { (bySel[r.sel] = bySel[r.sel] || []).push(...r.decls); });

  rules.forEach((r) => {
    const flat = [], ltr = [], rtl = [];
    const lflat = [], lltr = [], lrtl = [];
    r.decls.forEach(([p, v]) => {
      let m;
      if (p === 'inset') {
        const b = boxValues(v);
        flat.push('top:' + b.top, 'right:' + b.right, 'bottom:' + b.bottom, 'left:' + b.left);
      } else if ((m = /^inset-inline-(start|end)$/.exec(p))) {
        ltr.push(side(m[1], 'ltr') + ':' + v);
        rtl.push(side(m[1], 'rtl') + ':' + v);
      } else if (p === 'inset-block-start') flat.push('top:' + v);
      else if (p === 'inset-block-end') flat.push('bottom:' + v);
      else if ((m = /^(margin|padding)-inline-(start|end)$/.exec(p)) || (m = /^(border)-inline-(start|end)(-width|-color|-style)?$/.exec(p))) {
        const suffix = m[3] || '';
        lltr.push(m[1] + '-' + side(m[2], 'ltr') + suffix + ':' + v);
        lrtl.push(m[1] + '-' + side(m[2], 'rtl') + suffix + ':' + v);
      } else if ((m = /^(margin|padding)-inline$/.exec(p))) {
        const s = v.split(/\s+/), a = s[0], b = s[1] || a;
        lflat.push(m[1] + '-left:' + (a), m[1] + '-right:' + b);
        lrtl.push(m[1] + '-right:' + a, m[1] + '-left:' + b);
        lltr.push(m[1] + '-left:' + a, m[1] + '-right:' + b);
      }
    });
    if (flat.length) inset.push(r.sel + '{' + flat.join(';') + '}');
    const both = (arr, a, b) => { [['ltr', a], ['rtl', b]].forEach(([d, decls]) => { const sel = withDir(r.sel, d); if (sel) arr.push(sel + '{' + decls.join(';') + '}'); }); };
    if (ltr.length) both(inset, ltr, rtl);
    if (lltr.length) both(logical, lltr, lrtl);

    // flex gap -> margins between children
    const gap = r.decls.filter(([p]) => p === 'gap' || p === 'column-gap' || p === 'row-gap').pop();
    if (gap) {
      const all = bySel[r.sel];
      const dirDecl = all.filter(([p]) => p === 'flex-direction').pop();
      const column = dirDecl && /column/.test(dirDecl[1]);
      const g = gap[1].split(/\s+/);
      const val = gap[0] === 'gap' ? (column ? g[0] : g[1] || g[0]) : g[0];
      if (gap[0] === 'row-gap' && !column) return;
      if (gap[0] === 'column-gap' && column) return;
      const kids = (dir) => parts(r.sel).filter((s) => !dir || !LTR_ONLY.test(s) || dir === 'ltr')
        .map((s) => 'html.no-flexgap' + (dir && !LTR_ONLY.test(s) ? '[dir="' + dir + '"]' : '') + ' ' + s + ' > * + *').join(', ');
      if (column) gaps.push(kids('') + '{margin-top:' + val + '}');
      else {
        const l = kids('ltr'), rr = kids('rtl');
        if (l) gaps.push(l + '{margin-left:' + val + '}');
        if (rr) gaps.push(rr + '{margin-right:' + val + '}');
      }
    }
  });
  // children that push themselves with an auto inline margin keep it
  rules.forEach((r) => {
    r.decls.forEach(([p, v]) => {
      const m = /^margin-inline-(start|end)$/.exec(p);
      if (!m || v !== 'auto') return;
      ['ltr', 'rtl'].forEach((dir) => {
        gaps.push(parts(r.sel).map((s) => 'html.no-flexgap[dir="' + dir + '"] ' + s).join(', ') + '{margin-' + side(m[1], dir) + ':auto}');
      });
    });
  });

  let out = '\n/* ---- generated by tools/legacy-css.js: fallbacks for older TV browsers ---- */\n';
  if (inset.length) out += '@supports not (inset: 0) {\n' + inset.join('\n') + '\n}\n';
  if (logical.length) out += '@supports not (margin-inline-start: 0) {\n' + logical.join('\n') + '\n}\n';
  if (gaps.length) out += gaps.join('\n') + '\n';
  return out;
}

module.exports = { generate, parse };

if (require.main === module) {
  const fs = require('fs');
  process.stdout.write(generate(fs.readFileSync(process.argv[2] || 'app/style.css', 'utf8')));
}
