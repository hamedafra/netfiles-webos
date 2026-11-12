'use strict';
// Signing in to cloud services from a TV.
//
// OneDrive: Microsoft's device-code flow (the TV shows a code; the user enters
// it at microsoft.com/devicelogin on a phone).
// Google Drive / Dropbox: the TV shows a QR code for a page served by this
// service on the home network (only while a sign-in is in progress). The phone
// opens the provider's consent page from there and sends the result back.
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { URL } = require('url');
const { request, form } = require('./http');
const oauth = require('./oauth');

const LAN_PORT = 7792;
const TTL = 10 * 60 * 1000;

function lanIp() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !/^169\.254\./.test(a.address)) return a.address;
    }
  }
  return '127.0.0.1';
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const NAMES = { google: 'Google Drive', dropbox: 'Dropbox', onedrive: 'OneDrive' };
const TYPES = { google: 'gdrive', dropbox: 'dropbox', onedrive: 'onedrive' };

async function accountName(provider, token) {
  try {
    if (provider === 'google') {
      const r = await request({ url: 'https://www.googleapis.com/drive/v3/about?fields=user', headers: { Authorization: 'Bearer ' + token } });
      return r.json && r.json.user ? r.json.user.emailAddress || r.json.user.displayName : '';
    }
    if (provider === 'dropbox') {
      const r = await request({ method: 'POST', url: 'https://api.dropboxapi.com/2/users/get_current_account', headers: { Authorization: 'Bearer ' + token } });
      return r.json ? r.json.email || (r.json.name && r.json.name.display_name) : '';
    }
    const r = await request({ url: 'https://graph.microsoft.com/v1.0/me', headers: { Authorization: 'Bearer ' + token } });
    return r.json ? r.json.mail || r.json.userPrincipalName || r.json.displayName : '';
  } catch (e) {
    return '';
  }
}

class Linker {
  constructor() {
    this.links = new Map();
    this.server = null;
  }

  async start(provider) {
    if (!NAMES[provider]) throw Object.assign(new Error('Unknown provider'), { code: 'EINVAL' });
    const keys = oauth.keys(provider);
    const id = crypto.randomBytes(16).toString('hex');
    const link = { id, provider, state: 'pending', created: Date.now(), waiters: [] };
    this.links.set(id, link);
    link.timer = setTimeout(() => this._finish(link, 'error', null, { code: 'ETIMEDOUT', message: 'Sign-in timed out' }), TTL);
    if (link.timer.unref) link.timer.unref();

    if (provider === 'onedrive') {
      const p = oauth.PROVIDERS.onedrive;
      const r = await request({ method: 'POST', url: p.device, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ client_id: keys.clientId, scope: p.scope }) });
      if (r.status >= 300 || !r.json || !r.json.device_code) {
        this.links.delete(id);
        throw Object.assign(new Error('Microsoft sign-in failed: ' + ((r.json && (r.json.error_description || r.json.error)) || r.status)), { code: 'EIO' });
      }
      link.device = r.json;
      this._pollDevice(link);
      return { id, mode: 'device', userCode: r.json.user_code, verificationUri: r.json.verification_uri, expiresIn: r.json.expires_in };
    }

    link.pkce = oauth.pkce();
    await this._ensureServer();
    const url = 'http://' + lanIp() + ':' + LAN_PORT + '/p/' + id;
    return { id, mode: 'phone', url, expiresIn: TTL / 1000 };
  }

  authUrl(link) {
    const keys = oauth.keys(link.provider);
    if (link.provider === 'dropbox') {
      return oauth.PROVIDERS.dropbox.auth + '?' + form({
        client_id: keys.clientId, response_type: 'code', token_access_type: 'offline',
        code_challenge: link.pkce.challenge, code_challenge_method: 'S256',
      });
    }
    const p = oauth.PROVIDERS.google;
    return p.auth + '?' + form({
      client_id: keys.clientId, redirect_uri: p.redirect, response_type: 'code', scope: p.scope,
      access_type: 'offline', prompt: 'consent', code_challenge: link.pkce.challenge, code_challenge_method: 'S256', state: link.id,
    });
  }

  async _pollDevice(link) {
    const p = oauth.PROVIDERS.onedrive;
    let interval = (link.device.interval || 5) * 1000;
    while (link.state === 'pending') {
      await new Promise((r) => setTimeout(r, interval));
      if (link.state !== 'pending') return;
      try {
        const t = await oauth.tokenRequest('onedrive', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: link.device.device_code });
        await this._complete(link, t);
        return;
      } catch (e) {
        const err = e.body && e.body.error;
        if (err === 'authorization_pending') continue;
        if (err === 'slow_down') { interval += 5000; continue; }
        this._finish(link, 'error', null, { code: err === 'expired_token' ? 'ETIMEDOUT' : 'EAUTH', message: (e.body && e.body.error_description) || e.message });
        return;
      }
    }
  }

  async _complete(link, tokens) {
    const cfg = oauth.applyTokens({ type: TYPES[link.provider] }, tokens);
    cfg.account = await accountName(link.provider, cfg.accessToken);
    cfg.name = NAMES[link.provider] + (cfg.account ? ' — ' + cfg.account : '');
    this._finish(link, 'done', cfg, null);
  }

  // Takes what the user pasted on the phone: a bare code (Dropbox) or the
  // address of the page Google redirected to (contains ?code=...).
  async submit(link, text) {
    let code = String(text || '').trim();
    const m = /[?&]code=([^&#\s]+)/.exec(code);
    if (m) code = decodeURIComponent(m[1]);
    if (!code) throw Object.assign(new Error('Empty code'), { code: 'EINVAL' });
    const params = { grant_type: 'authorization_code', code, code_verifier: link.pkce.verifier };
    if (link.provider === 'google') params.redirect_uri = oauth.PROVIDERS.google.redirect;
    const t = await oauth.tokenRequest(link.provider, params);
    await this._complete(link, t);
  }

  _finish(link, state, cfg, error) {
    if (link.state !== 'pending') return;
    link.state = state;
    link.cfg = cfg;
    link.error = error;
    clearTimeout(link.timer);
    for (const w of link.waiters) w();
    link.waiters = [];
    setTimeout(() => { this.links.delete(link.id); this._maybeStopServer(); }, 60000).unref();
  }

  wait(id, ms) {
    const link = this.links.get(id);
    if (!link) return Promise.resolve({ state: 'error', error: { code: 'ENOENT', message: 'Unknown sign-in' } });
    const out = () => ({ state: link.state, cfg: link.cfg || undefined, error: link.error || undefined });
    if (link.state !== 'pending') return Promise.resolve(out());
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(out()); };
      const timer = setTimeout(() => { link.waiters = link.waiters.filter((w) => w !== done); resolve(out()); }, ms || 25000);
      link.waiters.push(done);
    });
  }

  cancel(id) {
    const link = this.links.get(id);
    if (link) this._finish(link, 'error', null, { code: 'ECANCELED', message: 'Cancelled' });
  }

  // ---------- phone page on the home network ----------
  _ensureServer() {
    if (this.server) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this._handle(req, res).catch(() => { try { res.end(); } catch (e) { /* closed */ } }));
      srv.once('error', reject);
      srv.listen(LAN_PORT, '0.0.0.0', () => { this.server = srv; resolve(); });
    });
  }

  _maybeStopServer() {
    const pending = Array.from(this.links.values()).some((l) => l.state === 'pending' && l.provider !== 'onedrive');
    if (!pending && this.server) { this.server.close(); this.server = null; }
  }

  async _handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const m = /^\/p\/([0-9a-f]{32})$/.exec(u.pathname);
    const link = m && this.links.get(m[1]);
    if (!link) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    if (req.method === 'POST') {
      const body = await new Promise((resolve) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 8192) req.destroy(); }); req.on('end', () => resolve(b)); });
      const text = new URLSearchParams(body).get('code') || '';
      let msg, ok = false;
      try {
        if (link.state !== 'pending') throw new Error('This sign-in is no longer active. Start again on the TV.');
        await this.submit(link, text);
        ok = true;
        msg = 'Signed in. You can go back to the TV.';
      } catch (e) {
        msg = 'That did not work: ' + e.message;
      }
      return this._page(res, link, msg, ok);
    }
    return this._page(res, link, '', false);
  }

  _page(res, link, msg, done) {
    const name = NAMES[link.provider];
    const google = link.provider === 'google';
    const step2 = google
      ? 'After you allow access, the browser opens a page that does not load (127.0.0.1). Copy that page\'s full address from the address bar and paste it here.'
      : 'After you allow access, Dropbox shows a code. Copy it and paste it here.';
    const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Netfiles — ' + esc(name) + '</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0e1116;color:#e8edf3}' +
      'a.btn,button{display:block;width:100%;box-sizing:border-box;text-align:center;padding:16px;border-radius:12px;background:#3fb6a8;color:#062a26;font-weight:700;font-size:18px;text-decoration:none;border:0;margin:12px 0}' +
      'textarea{width:100%;box-sizing:border-box;min-height:110px;border-radius:12px;border:2px solid #2a323d;background:#161b22;color:#e8edf3;padding:12px;font-size:16px}' +
      'p{color:#a9b4c2;line-height:1.6}.ok{color:#3fb6a8;font-size:20px}.err{color:#e5604f}</style></head><body>' +
      '<h1>Netfiles · ' + esc(name) + '</h1>' +
      (done ? '<p class="ok">' + esc(msg) + '</p>' :
        (msg ? '<p class="err">' + esc(msg) + '</p>' : '') +
        '<p><b>1.</b> Sign in and allow access:</p><a class="btn" href="' + esc(this.authUrl(link)) + '" target="_blank" rel="noopener">Sign in to ' + esc(name) + '</a>' +
        '<p><b>2.</b> ' + esc(step2) + '</p><form method="post"><textarea name="code" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea><button type="submit">Send to TV</button></form>') +
      '</body></html>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end(html);
  }
}

module.exports = { Linker, LAN_PORT };
