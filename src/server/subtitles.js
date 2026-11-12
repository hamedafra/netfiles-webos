'use strict';
// SRT/VTT/ASS(dialogue only) -> WebVTT, with Windows-1256 fallback for Persian subtitles.
const CP1256 = "\u20ac\u067e\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0679\u2039\u0152\u0686\u0698\u0688\u06af\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u06a9\u2122\u0691\u203a\u0153\u200c\u200d\u06ba\u00a0\u060c\u00a2\u00a3\u00a4\u00a5\u00a6\u00a7\u00a8\u00a9\u06be\u00ab\u00ac\u00ad\u00ae\u00af\u00b0\u00b1\u00b2\u00b3\u00b4\u00b5\u00b6\u00b7\u00b8\u00b9\u061b\u00bb\u00bc\u00bd\u00be\u061f\u06c1\u0621\u0622\u0623\u0624\u0625\u0626\u0627\u0628\u0629\u062a\u062b\u062c\u062d\u062e\u062f\u0630\u0631\u0632\u0633\u0634\u0635\u0636\u00d7\u0637\u0638\u0639\u063a\u0640\u0641\u0642\u0643\u00e0\u0644\u00e2\u0645\u0646\u0647\u0648\u00e7\u00e8\u00e9\u00ea\u00eb\u0649\u064a\u00ee\u00ef\u064b\u064c\u064d\u064e\u00f4\u064f\u0650\u00f7\u0651\u00f9\u0652\u00fb\u00fc\u200e\u200f\u06d2";

function isUtf8(buf) {
  for (let i = 0; i < buf.length;) {
    const b = buf[i];
    let n = 0;
    if (b < 0x80) { i++; continue; }
    if ((b & 0xe0) === 0xc0) n = 1;
    else if ((b & 0xf0) === 0xe0) n = 2;
    else if ((b & 0xf8) === 0xf0) n = 3;
    else return false;
    if (i + n >= buf.length) return false; // files are read whole: a cut sequence is not UTF-8
    for (let k = 1; k <= n; k++) if ((buf[i + k] & 0xc0) !== 0x80) return false;
    i += n + 1;
  }
  return true;
}

function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.slice(2));
    for (let i = 0; i + 1 < sw.length; i += 2) { const t = sw[i]; sw[i] = sw[i + 1]; sw[i + 1] = t; }
    return sw.toString('utf16le');
  }
  if (isUtf8(buf)) return buf.toString('utf8').replace(/^\uFEFF/, '');
  let s = '';
  for (let i = 0; i < buf.length; i++) s += buf[i] < 0x80 ? String.fromCharCode(buf[i]) : CP1256[buf[i] - 0x80];
  // Windows-1256 has no Persian yeh/kaf; Persian files use the Arabic letters instead.
  return s.replace(/\u064A/g, '\u06CC').replace(/\u0643/g, '\u06A9');
}

function srtToVtt(text) {
  const body = text.replace(/\r\n?/g, '\n')
    .replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2')
    .replace(/(^|\n)(\d{1,2}):(\d\d),(\d\d\d)/g, '$1$2:$3.$4');
  return 'WEBVTT\n\n' + body.replace(/^\s*WEBVTT[^\n]*\n/, '');
}

function assTime(t) {
  const m = /(\d+):(\d\d):(\d\d)[.:](\d\d)/.exec(t);
  if (!m) return '00:00:00.000';
  return ('0' + m[1]).slice(-2) + ':' + m[2] + ':' + m[3] + '.' + m[4] + '0';
}

function assToVtt(text) {
  const out = ['WEBVTT', ''];
  let fmt = null;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^Format:/i.test(line) && !fmt) {
      const f = line.slice(7).split(',').map((s) => s.trim().toLowerCase());
      if (f.indexOf('text') >= 0) fmt = f;
    } else if (/^Dialogue:/i.test(line) && fmt) {
      const parts = line.slice(9).split(',');
      const textPart = parts.slice(fmt.length - 1).join(',');
      const get = (k) => (parts[fmt.indexOf(k)] || '').trim();
      const txt = textPart.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ').trim();
      if (txt) out.push(assTime(get('start')) + ' --> ' + assTime(get('end')), txt, '');
    }
  }
  return out.join('\n');
}

function toVtt(buf, name) {
  const text = decode(buf);
  if (/\.(ass|ssa)$/i.test(name)) return assToVtt(text);
  if (/^\s*WEBVTT/.test(text)) return text;
  return srtToVtt(text);
}

module.exports = { toVtt, decode };
