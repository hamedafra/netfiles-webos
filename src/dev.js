'use strict';
// Desktop development server: node src/dev.js  (UI at http://127.0.0.1:7791/app/)
const fs = require('fs');
const path = require('path');
const app = require('./server/app').create({ token: 'dev' });
const APP_DIR = path.join(__dirname, '..', 'dist', 'app');
const orig = app.server.listeners('request')[0];
app.server.removeAllListeners('request');
app.server.on('request', (req, res) => {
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
