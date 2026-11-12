'use strict';
// Small HTTPS client for the cloud APIs: keep-alive, JSON helpers, streams.
const http = require('http');
const https = require('https');
const { URL } = require('url');

const agents = {
  'https:': new https.Agent({ keepAlive: true, maxSockets: 16, timeout: 120000 }),
  'http:': new http.Agent({ keepAlive: true, maxSockets: 16, timeout: 120000 }),
};

function errCode(status) {
  if (status === 401) return 'EAUTH';
  if (status === 403) return 'EACCES';
  if (status === 404) return 'ENOENT';
  if (status === 409) return 'EEXIST';
  if (status === 413) return 'EFBIG';
  if (status === 507) return 'ENOSPC';
  return 'EIO';
}

// opts: { method, url, headers, body (Buffer|string|object→JSON|Readable), stream (bool: resolve with the response stream), timeout }
// Resolves { status, headers, body (Buffer), json (parsed or null) } or { status, headers, stream }.
function request(opts) {
  return new Promise((resolve, reject) => {
    const u = new URL(opts.url);
    const headers = Object.assign({}, opts.headers || {});
    let body = opts.body;
    if (body && typeof body === 'object' && !Buffer.isBuffer(body) && typeof body.pipe !== 'function') {
      body = Buffer.from(JSON.stringify(body));
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    } else if (typeof body === 'string') {
      body = Buffer.from(body);
    }
    if (Buffer.isBuffer(body)) headers['Content-Length'] = body.length;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      method: opts.method || 'GET',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers,
      agent: agents[u.protocol],
    }, (res) => {
      if (opts.stream && res.statusCode < 300) {
        resolve({ status: res.statusCode, headers: res.headers, stream: res });
        return;
      }
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        let json = null;
        if (/json/.test(res.headers['content-type'] || '') || (buf[0] === 0x7b && buf.length < 4e6)) {
          try { json = JSON.parse(buf.toString('utf8')); } catch (e) { /* not JSON */ }
        }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
      res.on('error', reject);
    });
    req.setTimeout(opts.timeout || 60000, () => req.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body && typeof body.pipe === 'function') body.pipe(req);
    else req.end(body);
  });
}

function fail(res, what) {
  const j = res.json || {};
  const msg = (j.error && (j.error.message || j.error_description || j.error)) || j.error_summary || j.error_description || (res.body ? res.body.toString('utf8').slice(0, 200) : '');
  const e = new Error((what ? what + ': ' : '') + 'HTTP ' + res.status + (msg ? ' ' + (typeof msg === 'string' ? msg : JSON.stringify(msg)) : ''));
  e.code = errCode(res.status);
  e.status = res.status;
  e.body = j;
  return e;
}

function form(obj) {
  return Object.keys(obj).filter((k) => obj[k] !== undefined && obj[k] !== null).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k])).join('&');
}

module.exports = { request, fail, form, errCode };
