'use strict';
const fs = require('fs');
const path = require('path');
// Desktop development server: node src/dev.js  (UI at http://127.0.0.1:7791/app/)
// DEMO_DIR=<folder>: connections whose cfg has `demo: "<subfolder>"` are served
// from <folder>/<subfolder> (used for screenshots).
const DEMO_DIR = process.env.DEMO_DIR;
const app = require('./server/app').create({
  token: 'dev',
  backendFor: (cfg) => {
    if (!DEMO_DIR || !cfg.demo) return null;
    const Local = require('./server/backends/local');
    return new Local({ root: path.join(DEMO_DIR, cfg.demo) });
  },
});
const APP_DIR = path.join(__dirname, '..', 'dist', 'app');
const orig = app.server.listeners('request')[0];
app.server.removeAllListeners('request');
// In demo mode, network discovery and cloud sign-in return fixed sample data so
// screenshots never show the real network.
const DEMO_RESPONSES = {
  '/api/discover': { hosts: [{ host: '192.168.1.20', name: 'DESKTOP-PC' }, { host: '192.168.1.31', name: 'BACKUP-NAS' }],
    dlna: [{ location: 'http://192.168.1.40:8200/rootDesc.xml', name: 'Media Server', host: '192.168.1.40' }] },
  '/api/cloud': { google: true, onedrive: true, dropbox: true },
  '/api/link/start': { id: 'demo', mode: 'phone', url: 'http://192.168.1.50:7792/p/3f9c27a1d0b84e6f9a5c1e7d2b4f8a60' },
};
app.server.on('request', (req, res) => {
  const demoPath = req.url.split('?')[0];
  if (DEMO_DIR && (DEMO_RESPONSES[demoPath] || demoPath === '/api/link/wait')) {
    const send = () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(DEMO_RESPONSES[demoPath] || { state: 'pending' })); };
    return demoPath === '/api/link/wait' ? setTimeout(send, 20000) : send();
  }
  if (req.url === '/' || req.url.indexOf('/app/') === 0) {
    let f = req.url === '/' ? 'index.html' : decodeURIComponent(req.url.slice(5).split('?')[0]) || 'index.html';
    const full = path.join(APP_DIR, f);
    if (full.indexOf(APP_DIR) !== 0 || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end(); }
    const types = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', png: 'image/png', svg: 'image/svg+xml' };
    res.writeHead(200, { 'Content-Type': types[f.split('.').pop()] || 'application/octet-stream' });
    return fs.createReadStream(full).pipe(res);
  }
  orig(req, res);
});
app.listen(+process.env.PORT || 7791, process.env.HOST || '127.0.0.1').then((p) => console.log('dev server on http://127.0.0.1:' + p + '/app/index.html?dev=1'));
