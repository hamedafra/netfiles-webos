'use strict';
// Encrypts the secret fields of saved connections (passwords, keys, tokens) so
// the app never keeps them in plain text in the TV's web storage (LG's app
// checklist: credentials must be stored safely or encrypted).
//
// key = HMAC-SHA256(random per-install key from the app, "netfiles-vault-v1|" + TV device ID)
// The device ID is not stored in web storage, so a copy of that storage alone
// cannot be decrypted. AES-256-GCM, available in every Node the TVs ship.
const crypto = require('crypto');

const SECRET_FIELDS = ['password', 'secretKey', 'accessToken', 'refreshToken', 'privateKey', 'passphrase', 'clientSecret'];
let key = null;

function init(installKey, deviceId) {
  const k = Buffer.from(String(installKey || ''), 'base64');
  if (k.length < 16) throw Object.assign(new Error('Bad vault key'), { code: 'EINVAL' });
  key = crypto.createHmac('sha256', k).update('netfiles-vault-v1|' + String(deviceId || '')).digest();
}

function need() { if (!key) throw Object.assign(new Error('Vault not initialised'), { code: 'EVAULT' }); }

function seal(obj) {
  need();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
  return ['v1', iv.toString('base64'), ct.toString('base64'), c.getAuthTag().toString('base64')].join('.');
}

function open(blob) {
  need();
  const p = String(blob).split('.');
  if (p.length !== 4 || p[0] !== 'v1') throw new Error('bad vault blob');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(p[1], 'base64'));
  d.setAuthTag(Buffer.from(p[3], 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(p[2], 'base64')), d.final()]).toString('utf8'));
}

// Connection with secrets moved into `vault`.
function sealConn(conn) {
  const out = {}, secrets = {};
  let any = false;
  Object.keys(conn).forEach((k) => {
    if (k === 'vault') return;
    if (SECRET_FIELDS.indexOf(k) >= 0) { if (conn[k] !== undefined && conn[k] !== '') { secrets[k] = conn[k]; any = true; } } else out[k] = conn[k];
  });
  if (any) out.vault = seal(secrets);
  return out;
}

// -> { conn, ok, plain } ; ok=false when the vault cannot be opened (e.g. after a factory reset)
function openConn(conn) {
  const out = Object.assign({}, conn);
  const plain = SECRET_FIELDS.some((k) => conn[k] !== undefined && conn[k] !== '');
  if (!conn.vault) return { conn: out, ok: true, plain };
  delete out.vault;
  try {
    Object.assign(out, open(conn.vault));
    return { conn: out, ok: true, plain };
  } catch (e) {
    return { conn: out, ok: false, plain };
  }
}

module.exports = { init, sealConn, openConn, SECRET_FIELDS };
