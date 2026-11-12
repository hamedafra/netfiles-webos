'use strict';
// OAuth endpoints and access-token management shared by the cloud backends.
const crypto = require('crypto');
const { request, fail, form } = require('./http');
const KEYS = require('./keys');

const PROVIDERS = {
  google: {
    auth: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/drive openid email',
    // Desktop clients may only redirect to loopback; the phone page asks the user
    // to paste the address of the (failed) page Google sends them to.
    redirect: 'http://127.0.0.1:53682/',
  },
  dropbox: {
    auth: 'https://www.dropbox.com/oauth2/authorize',
    token: 'https://api.dropboxapi.com/oauth2/token',
  },
  onedrive: {
    device: 'https://login.microsoftonline.com/common/oauth2/v2.0/devicecode',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'Files.ReadWrite.All User.Read offline_access',
  },
};

// A connection signed in with the user's own app key carries it in cfg
// (clientId/clientSecret); otherwise the built-in key from keys.js is used.
function keys(provider, cfg) {
  if (cfg && cfg.clientId) return { clientId: cfg.clientId, clientSecret: cfg.clientSecret || '' };
  const k = KEYS[provider] || {};
  if (!k.clientId) throw Object.assign(new Error('No app key configured for ' + provider + ' (see docs/cloud-setup.md)'), { code: 'ENOKEY' });
  return k;
}

function configured(provider) {
  return !!(KEYS[provider] && KEYS[provider].clientId);
}

function pkce() {
  const verifier = crypto.randomBytes(48).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { verifier, challenge };
}

async function tokenRequest(provider, params, cfg) {
  const p = PROVIDERS[provider];
  const k = keys(provider, cfg);
  const body = Object.assign({ client_id: k.clientId }, params);
  if (provider === 'google' && k.clientSecret) body.client_secret = k.clientSecret;
  const res = await request({ method: 'POST', url: p.token, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form(body) });
  if (res.status >= 300 || !res.json || !res.json.access_token) {
    const e = fail(res, 'token');
    const err = res.json && res.json.error;
    if (err === 'invalid_grant' || err === 'invalid_client' || res.status === 400 || res.status === 401) e.code = 'EAUTH';
    throw e;
  }
  return res.json;
}

function applyTokens(cfg, t) {
  cfg.accessToken = t.access_token;
  if (t.refresh_token) cfg.refreshToken = t.refresh_token;
  cfg.expiresAt = Date.now() + ((t.expires_in || 3600) - 60) * 1000;
  return cfg;
}

// Keeps a valid access token for one connection. onUpdate(cfg) is called when
// tokens change so the app can store them (Microsoft rotates refresh tokens).
class TokenManager {
  constructor(provider, cfg, onUpdate) {
    this.provider = provider;
    this.cfg = cfg;
    this.onUpdate = onUpdate || (() => {});
    this.refreshing = null;
  }

  async token(force) {
    if (!force && this.cfg.accessToken && this.cfg.expiresAt && Date.now() < this.cfg.expiresAt) return this.cfg.accessToken;
    if (!this.cfg.refreshToken) throw Object.assign(new Error('Not signed in'), { code: 'EAUTH' });
    if (!this.refreshing) {
      const params = { grant_type: 'refresh_token', refresh_token: this.cfg.refreshToken };
      if (this.provider === 'onedrive') params.scope = PROVIDERS.onedrive.scope;
      this.refreshing = tokenRequest(this.provider, params, this.cfg).then((t) => {
        applyTokens(this.cfg, t);
        try { this.onUpdate(this.cfg); } catch (e) { /* ignore */ }
        return this.cfg.accessToken;
      }).finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  // Authorization header value; retries the call once with a fresh token on 401.
  async withAuth(fn) {
    let tok = await this.token(false);
    let res = await fn('Bearer ' + tok);
    if (res && res.status === 401) {
      tok = await this.token(true);
      res = await fn('Bearer ' + tok);
    }
    return res;
  }
}

module.exports = { PROVIDERS, TokenManager, tokenRequest, applyTokens, pkce, keys, configured };
