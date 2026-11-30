// Saved connections are stored with their secrets (passwords, keys, tokens)
// encrypted by the service (src/server/vault.js). The key mixes a random
// per-install value kept here with the TV's device ID, which is not in web storage.
import { api, isTV } from './api';

const CONNS = 'nf.conns';

function installKey() {
  let k = null;
  try { k = localStorage.getItem('nf.vk'); } catch (e) { /* ignore */ }
  if (!k) {
    const b = new Uint8Array(32);
    window.crypto.getRandomValues(b);
    k = btoa(String.fromCharCode.apply(null, b));
    try { localStorage.setItem('nf.vk', k); } catch (e) { /* ignore */ }
  }
  return k;
}

function deviceId() {
  if (!isTV()) return Promise.resolve('');
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    setTimeout(() => finish(''), 3000);
    try {
      /* global PalmServiceBridge */
      const b = new PalmServiceBridge();
      b.onservicecallback = (msg) => {
        try {
          const r = JSON.parse(msg);
          const id = r.idList && r.idList.filter((x) => x.idType === 'LGUDID')[0];
          finish(id ? id.idValue : '');
        } catch (e) { finish(''); }
      };
      b.call('luna://com.webos.service.sm/deviceid/getIDs', JSON.stringify({ idType: ['LGUDID'] }));
    } catch (e) { finish(''); }
  });
}

export function initVault() {
  return deviceId().then((id) => api.vaultInit(installKey(), id));
}

function readRaw() {
  try { return JSON.parse(localStorage.getItem(CONNS) || '[]') || []; } catch (e) { return []; }
}

// -> connections with secrets in the clear (memory only). Old plain-text
// entries are re-saved encrypted. `failed` lists ids whose secrets could not be
// decrypted (factory reset, other TV): those keep everything but the password.
export function loadConns() {
  const raw = readRaw();
  if (!raw.length) return Promise.resolve({ conns: [], failed: [] });
  return api.vaultOpen(raw).then((r) => (r.plain ? saveConns(r.conns).then(() => r, () => r) : r));
}

// Never writes secrets in the clear: if the service cannot seal, storage is left as it was.
export function saveConns(conns) {
  return api.vaultSeal(conns).then((r) => {
    try { localStorage.setItem(CONNS, JSON.stringify(r.conns)); } catch (e) { /* storage full */ }
  });
}
