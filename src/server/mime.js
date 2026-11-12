'use strict';

const TYPES = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm',
  avi: 'video/x-msvideo', ts: 'video/mp2t', m2ts: 'video/mp2t', mts: 'video/mp2t', mpg: 'video/mpeg',
  mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', '3gp': 'video/3gpp', vob: 'video/mpeg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav',
  ogg: 'audio/ogg', opus: 'audio/ogg', wma: 'audio/x-ms-wma', ac3: 'audio/ac3', alac: 'audio/mp4',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', heic: 'image/heic', avif: 'image/avif', svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  json: 'application/json', xml: 'text/xml', html: 'text/plain; charset=utf-8', nfo: 'text/plain; charset=utf-8',
  srt: 'text/plain; charset=utf-8', vtt: 'text/vtt', ass: 'text/plain; charset=utf-8', ssa: 'text/plain; charset=utf-8',
  pdf: 'application/pdf',
};

function ext(name) {
  const m = /\.([^./]+)$/.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

function mimeOf(name) {
  return TYPES[ext(name)] || 'application/octet-stream';
}

module.exports = { mimeOf, ext };
