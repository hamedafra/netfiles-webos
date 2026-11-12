'use strict';
// Signing in to cloud services from a TV.
//
// OneDrive: Microsoft's device-code flow (the TV shows a code; the user enters
// it at microsoft.com/devicelogin on a phone).
// Google Drive / Dropbox: the TV shows a QR code for a page served by this
// service on the home network (only while a sign-in is in progress). The phone
// opens the provider's consent page from there and sends the result back.
//
// "Own key" mode: the same phone page first asks for the user's own OAuth app
// key (client ID, plus the secret for Google), so nothing is typed on the TV.
// The key is stored with the connection and used for every token refresh.
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { URL } = require('url');
const { request, form } = require('./http');
const oauth = require('./oauth');

const LAN_PORT = 7792;
const TTL = 15 * 60 * 1000;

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

// Short how-to shown on the phone when the user brings their own key.
const KEY_HELP = {
  google: [
    'Open console.cloud.google.com and create a project.',
    'APIs & Services → Library: enable "Google Drive API".',
    'Google Auth Platform: fill in Branding, set Audience to External and press "Publish app".',
    'Data Access: add the scope …/auth/drive.',
    'Clients → Create client → type "Desktop app". Copy the Client ID and Client secret here.',
  ],
  onedrive: [
    'Open entra.microsoft.com → App registrations → New registration.',
    'Account types: "Accounts in any organizational directory and personal Microsoft accounts". No redirect URI.',
    'Authentication → Advanced settings: "Allow public client flows" = Yes.',
    'API permissions → Microsoft Graph → Delegated: Files.ReadWrite.All, User.Read, offline_access.',
    'Copy the "Application (client) ID" here.',
  ],
  dropbox: [
    'Open dropbox.com/developers/apps → Create app → Scoped access → Full Dropbox.',
    'Permissions: account_info.read and files.metadata / files.content read and write → Submit.',
    'Settings: "Allow public clients (Implicit Grant & PKCE)" = Allow.',
    'Copy the "App key" here (the secret is not needed).',
  ],
};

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

  // opts: { keys: {clientId, clientSecret} (user's own key), askKeys: true (ask on the phone) }
  async start(provider, opts) {
    opts = opts || {};
    if (!NAMES[provider]) throw Object.assign(new Error('Unknown provider'), { code: 'EINVAL' });
    const custom = opts.keys && opts.keys.clientId ? { clientId: String(opts.keys.clientId).trim(), clientSecret: String(opts.keys.clientSecret || '').trim() } : null;
    if (!opts.askKeys) oauth.keys(provider, custom); // throws ENOKEY when there is no key at all
    const id = crypto.randomBytes(16).toString('hex');
    const link = { id, provider, custom, needKeys: !!opts.askKeys, state: 'pending', created: Date.now(), waiters: [], info: null };
    this.links.set(id, link);
    link.timer = setTimeout(() => this._finish(link, 'error', null, { code: 'ETIMEDOUT', message: 'Sign-in timed out' }), TTL);
    if (link.timer.unref) link.timer.unref();

    if (provider === 'onedrive' && !link.needKeys) {
      try {
        await this._startDevice(link);
      } catch (e) {
        this.links.delete(id);
        throw e;
      }
      return { id, mode: 'device', userCode: link.info.userCode, verificationUri: link.info.verificationUri };
    }

    link.pkce = oauth.pkce();
    try {
      await this._ensureServer();
    } catch (e) {
      this.links.delete(id);
      clearTimeout(link.timer);
      throw e;
    }
    const url = 'http://' + lanIp() + ':' + LAN_PORT + '/p/' + id;
    return { id, mode: 'phone', url, askKeys: link.needKeys };
  }

  async _startDevice(link) {
    const p = oauth.PROVIDERS.onedrive;
    const keys = oauth.keys('onedrive', link.custom);
    const r = await request({ method: 'POST', url: p.device, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ client_id: keys.clientId, scope: p.scope }) });
    if (r.status >= 300 || !r.json || !r.json.device_code) {
      throw Object.assign(new Error('Microsoft sign-in failed: ' + ((r.json && (r.json.error_description || r.json.error)) || r.status)), { code: 'EAUTH' });
    }
    link.device = r.json;
    link.info = { userCode: r.json.user_code, verificationUri: r.json.verification_uri };
    this._notify(link);
    this._pollDevice(link);
  }

  authUrl(link) {
    const keys = oauth.keys(link.provider, link.custom);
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
    let interval = (link.device.interval || 5) * 1000;
    while (link.state === 'pending') {
      await new Promise((r) => setTimeout(r, interval));
      if (link.state !== 'pending') return;
      try {
        const t = await oauth.tokenRequest('onedrive', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: link.device.device_code }, link.custom);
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
    if (link.custom) {
      cfg.clientId = link.custom.clientId;
      if (link.custom.clientSecret) cfg.clientSecret = link.custom.clientSecret;
    }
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
    const t = await oauth.tokenRequest(link.provider, params, link.custom);
    await this._complete(link, t);
  }

  async setKeys(link, clientId, clientSecret) {
    clientId = String(clientId || '').trim();
    clientSecret = String(clientSecret || '').trim();
    if (!clientId) throw new Error('Enter the client ID / app key.');
    if (link.provider === 'google' && !clientSecret) throw new Error('Google also needs the client secret.');
    if (link.provider === 'google' && !/\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('A Google client ID ends with .apps.googleusercontent.com');
    link.custom = { clientId, clientSecret };
    if (link.provider === 'onedrive') {
      try {
        await this._startDevice(link);
      } catch (e) {
        link.custom = null;
        throw e;
      }
    }
    this._notify(link);
  }

  _notify(link) {
    const w = link.waiters;
    link.waiters = [];
    for (const f of w) f();
  }

  _finish(link, state, cfg, error) {
    if (link.state !== 'pending') return;
    link.state = state;
    link.cfg = cfg;
    link.error = error;
    clearTimeout(link.timer);
    this._notify(link);
    this._maybeStopServer();
    setTimeout(() => { this.links.delete(link.id); }, 60000).unref();
  }

  // Long poll: resolves on completion, on new info (a device code after the
  // user entered their own key) or after ms.
  wait(id, ms, seenInfo) {
    const link = this.links.get(id);
    if (!link) return Promise.resolve({ state: 'error', error: { code: 'ENOENT', message: 'Unknown sign-in' } });
    const out = () => ({ state: link.state, cfg: link.cfg || undefined, error: link.error || undefined, info: link.info || undefined });
    if (link.state !== 'pending' || (link.info && !seenInfo)) return Promise.resolve(out());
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
      let listening = false;
      srv.on('error', (e) => {
        if (!listening) reject(Object.assign(new Error('Cannot open the sign-in page on port ' + LAN_PORT + ': ' + e.message), { code: 'EADDRINUSE' }));
        else if (this.server === srv) this.server = null;
      });
      srv.listen(LAN_PORT, '0.0.0.0', () => { listening = true; this.server = srv; resolve(); });
    });
  }

  _maybeStopServer() {
    const pending = Array.from(this.links.values()).some((l) => l.state === 'pending' && (l.provider !== 'onedrive' || l.needKeys));
    if (!pending && this.server) {
      const srv = this.server;
      this.server = null;
      srv.close();
      if (srv.closeAllConnections) srv.closeAllConnections();
    }
  }

  async _handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const m = /^\/p\/([0-9a-f]{32})$/.exec(u.pathname);
    const link = m && this.links.get(m[1]);
    if (!link) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    if (req.method === 'POST') {
      const body = await new Promise((resolve) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 16384) req.destroy(); }); req.on('end', () => resolve(b)); });
      const f = new URLSearchParams(body);
      let msg = '', ok = false;
      try {
        if (link.state !== 'pending') throw new Error('This sign-in is no longer active. Start again on the TV.');
        if (f.get('action') === 'keys') {
          await this.setKeys(link, f.get('clientId'), f.get('clientSecret'));
        } else {
          await this.submit(link, f.get('code') || '');
          ok = true;
          msg = 'Signed in. You can go back to the TV.';
        }
      } catch (e) {
        msg = 'That did not work: ' + e.message;
      }
      return this._page(res, link, msg, ok);
    }
    if (link.state === 'done') return this._page(res, link, 'Signed in. You can go back to the TV.', true);
    return this._page(res, link, '', false);
  }

  _page(res, link, msg, done) {
    const name = NAMES[link.provider];
    let content;
    if (done) {
      content = '<p class="ok">' + esc(msg) + '</p>';
    } else if (link.needKeys && !link.custom) {
      content = (msg ? '<p class="err">' + esc(msg) + '</p>' : '') +
        '<p>Use your own ' + esc(name) + ' app key. How to get one:</p><ol>' + KEY_HELP[link.provider].map((x) => '<li>' + esc(x) + '</li>').join('') + '</ol>' +
        '<form method="post"><input type="hidden" name="action" value="keys">' +
        '<label>' + (link.provider === 'dropbox' ? 'App key' : 'Client ID') + '</label><input name="clientId" autocomplete="off" autocapitalize="off" spellcheck="false">' +
        (link.provider === 'google' ? '<label>Client secret</label><input name="clientSecret" autocomplete="off" autocapitalize="off" spellcheck="false">' : '') +
        '<button type="submit">Continue</button></form>';
    } else if (link.provider === 'onedrive') {
      const info = link.info || {};
      content = (msg ? '<p class="err">' + esc(msg) + '</p>' : '') +
        '<p>Open the Microsoft page and enter this code:</p><div class="code">' + esc(info.userCode || '') + '</div>' +
        '<a class="btn" href="' + esc(info.verificationUri || 'https://microsoft.com/devicelogin') + '" target="_blank" rel="noopener">Open microsoft.com/devicelogin</a>' +
        '<p>When you are done, the TV continues by itself.</p>';
    } else {
      const step2 = link.provider === 'google'
        ? 'After you allow access, the browser opens a page that does not load (127.0.0.1). Copy that page\'s full address from the address bar and paste it here.'
        : 'After you allow access, Dropbox shows a code. Copy it and paste it here.';
      content = (msg ? '<p class="err">' + esc(msg) + '</p>' : '') +
        '<p><b>1.</b> Sign in and allow access:</p><a class="btn" href="' + esc(this.authUrl(link)) + '" target="_blank" rel="noopener">Sign in to ' + esc(name) + '</a>' +
        '<p><b>2.</b> ' + esc(step2) + '</p><form method="post"><textarea name="code" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea><button type="submit">Send to TV</button></form>';
    }
    const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Netfiles — ' + esc(name) + '</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0e1116;color:#e8edf3}' +
      'a.btn,button{display:block;width:100%;box-sizing:border-box;text-align:center;padding:16px;border-radius:12px;background:#3fb6a8;color:#062a26;font-weight:700;font-size:18px;text-decoration:none;border:0;margin:12px 0}' +
      'textarea,input{width:100%;box-sizing:border-box;border-radius:12px;border:2px solid #2a323d;background:#161b22;color:#e8edf3;padding:12px;font-size:16px}textarea{min-height:110px}' +
      'label{display:block;margin:14px 0 6px;color:#a9b4c2}ol{color:#a9b4c2;line-height:1.6;padding-left:20px}' +
      '.code{font-size:40px;font-weight:700;letter-spacing:6px;text-align:center;margin:16px 0}' +
      'p{color:#a9b4c2;line-height:1.6}.ok{color:#3fb6a8;font-size:20px}.err{color:#e5604f}</style></head><body>' +
      '<h1>Netfiles · ' + esc(name) + '</h1>' + content + '</body></html>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end(html);
  }
}

module.exports = { Linker, LAN_PORT };
