'use strict';
// Takes the README screenshots with headless Chrome against the demo dev server.
//   DEMO_DIR=<demo> PORT=7795 node src/dev.js &      (after tools/demo/make-demo.sh <demo>)
//   node tools/demo/screenshots.js docs/screenshots [http://127.0.0.1:7795]
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = path.resolve(process.argv[2] || 'docs/screenshots');
const BASE = process.argv[3] || 'http://127.0.0.1:7795';
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CONNS = [
  { id: 'n', type: 'smb', name: 'Living Room NAS', host: 'nas.local', user: 'family', demo: 'nas' },
  { id: 'p', type: 'sftp', name: 'Raspberry Pi', host: 'raspberrypi.local', user: 'pi', demo: 'nas' },
  { id: 'c', type: 'webdav', flavor: 'nextcloud', name: 'Nextcloud', base: 'https://cloud.example.com', url: 'https://cloud.example.com/remote.php/dav/files/family/', user: 'family', demo: 'nas' },
  { id: 'g', type: 'gdrive', name: 'Google Drive', account: 'family@example.com', demo: 'nas' },
  { id: 'd', type: 'dlna', name: 'Media Server', host: '192.168.1.40', location: 'http://192.168.1.40:8200/rootDesc.xml', demo: 'nas' },
];

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-shots-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--window-size=1920,1080',
    '--hide-scrollbars', '--force-device-scale-factor=1', '--autoplay-policy=no-user-gesture-required', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json()).find((t) => t.type === 'page'); } catch (e) { /* starting */ }
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
  });
  const cdp = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (d) => (d.error ? reject(new Error(method + ': ' + d.error.message)) : resolve(d.result)));
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  const js = async (expr) => {
    const r = await cdp('Runtime.evaluate', { expression: '(async () => {' + expr + '})()', awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
    return r.result.value;
  };
  const shot = async (name, jpeg) => {
    await sleep(350);
    const r = await cdp('Page.captureScreenshot', jpeg ? { format: 'jpeg', quality: 88 } : { format: 'png' });
    fs.writeFileSync(path.join(OUT, name + (jpeg ? '.jpg' : '.png')), Buffer.from(r.data, 'base64'));
    console.log('saved', name);
  };
  const HELPERS = `
    window.__key = async (codes, wait) => { for (const k of codes) { for (const type of ['keydown', 'keyup']) {
      const e = new KeyboardEvent(type, { bubbles: true, cancelable: true }); Object.defineProperty(e, 'keyCode', { get: () => k }); document.dispatchEvent(e); }
      await new Promise((r) => setTimeout(r, wait || 120)); } };
    window.__click = (sel, text) => { const el = Array.from(document.querySelectorAll(sel)).find((x) => !text || x.innerText.replace(/\\s+/g, ' ').trim().indexOf(text) >= 0);
      if (!el) throw new Error('not found: ' + sel + ' ' + text); el.click(); };
    window.__wait = (ms) => new Promise((r) => setTimeout(r, ms));`;
  const load = async (lang, extra) => {
    await cdp('Page.navigate', { url: BASE + '/app/index.html' });
    await sleep(800);
    await js(`localStorage.clear();
      localStorage.setItem('nf.conns', ${JSON.stringify(JSON.stringify(CONNS))});
      localStorage.setItem('nf.lang', '${lang}');
      localStorage.setItem('nf.rememberLast', 'false');
      localStorage.setItem('nf.repeat', '"off"');
      ${extra || ''}
      location.reload();`).catch(() => {});
    await sleep(2500);
    await js(HELPERS);
  };

  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });

  // 1. Home: servers, discovered devices, welcome.
  await load('en');
  await shot('01-home');

  // 2. NAS root in grid view.
  await load('en', `localStorage.setItem('nf.view', '"grid"');`);
  await js(`__click('.side-item', 'Living Room NAS'); await __wait(900); __key([40, 39]);`);
  await shot('02-grid');

  // 3. Photos in grid view with thumbnails.
  await js(`__click('.tile', 'Photos'); await __wait(900); __click('.tile', 'Big Buck Bunny'); await __wait(2500); __key([39, 39, 40]);`);
  await sleep(1500);
  await shot('03-photos', true);

  // 4. Movies in list view.
  await load('en', `localStorage.setItem('nf.view', '"list"');`);
  await js(`__click('.side-item', 'Living Room NAS'); await __wait(900); __click('.row', 'Movies'); await __wait(900); __key([40, 40, 40, 40]);`);
  await shot('04-list');

  // 5. Player with subtitles and the control bar.
  await js(`__click('.row', 'Big Buck Bunny (2008)'); await __wait(900); __click('.row', 'Big Buck Bunny (2008).mp4'); await __wait(2500);
    const v = document.querySelector('video'); v.currentTime = 25.3; await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
    await __wait(1200); v.pause(); await __wait(500); __key([38, 40]);`);
  await sleep(800);
  await shot('05-player', true);

  // 6. Photo viewer, zoomed in.
  await load('en', `localStorage.setItem('nf.view', '"grid"');`);
  await js(`__click('.side-item', 'Living Room NAS'); await __wait(900); __click('.tile', 'Photos'); await __wait(900); __click('.tile', 'Sintel'); await __wait(1500);
    __click('.tile', 'Sintel 03'); await __wait(2000); __key([33, 33, 33], 250); await __wait(400); __key([39, 38], 250);`);
  await shot('06-zoom', true);

  // 7. Search across the folder and its subfolders.
  await load('en', `localStorage.setItem('nf.view', '"list"');`);
  await js(`__click('.side-item', 'Living Room NAS'); await __wait(900); __key([406]); await __wait(300);
    const i = document.querySelector('#tools input'); i.value = 'sintel'; i.dispatchEvent(new Event('input', { bubbles: true })); await __wait(400);
    __click('#tools .tool', 'All Folders'); await __wait(1500); i.blur(); __key([40, 40, 40]);`);
  await shot('07-search');

  // 8. Add server: protocol list.
  await load('en');
  await js(`__click('.side-item', 'Add server'); await __wait(600); __key([40, 40, 40]);`);
  await shot('08-protocols');

  // 9. Cloud sign-in with a QR code.
  await js(`__key([461]); await __wait(400); __click('.side-item', 'Add server'); await __wait(600); __click('.mi', 'Google Drive'); await __wait(1500);`);
  await shot('09-cloud');

  // 10. Settings and 11. languages.
  await load('en');
  await js(`__click('.side-item', 'Settings'); await __wait(600); __key([40, 40, 40, 40, 40]);`);
  await shot('10-settings');
  await js(`__key([461]); await __wait(300); __click('.side-item', 'Settings'); await __wait(600); __click('.mi', 'Language'); await __wait(600); __key([40, 40]);`);
  await shot('11-languages');

  // 12. Persian (right-to-left) UI, and 13. the player with Persian subtitles.
  await load('fa', `localStorage.setItem('nf.view', '"list"');`);
  await js(`__click('.side-item', 'Living Room NAS'); await __wait(900); __click('.row', 'Movies'); await __wait(900); __key([40, 40, 40, 40, 40, 40, 40, 40]);`);
  await shot('12-persian');
  await js(`__click('.row', 'Sintel (2010).mp4'); await __wait(2500);
    const v = document.querySelector('video'); v.currentTime = 20; await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
    await __wait(1200); v.pause(); await __wait(500); __key([38, 40]);`);
  await sleep(800);
  await shot('13-player-fa', true);

  ws.close();
  await new Promise((r) => { chrome.once('exit', r); chrome.kill(); });
  fs.rmSync(profile, { recursive: true, force: true });
}

main().catch((e) => { console.error(e); process.exit(1); });
