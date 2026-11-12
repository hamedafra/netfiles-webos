// Main screen: server sidebar, toolbar and the (windowed) file list.
import { api } from './api';
import { t, num, fmtSize, fmtDate, errText, getLang, setLang } from './i18n';
import { icon, kindOf } from './icons';
import { K, setBase, h, esc, isBack, dirKey, dialog, confirmBox, prompt, menu, toast, push, pop } from './ui';
import { openPlayer } from './player';
import { openPhotos, openText } from './viewer';

const VERSION = __VERSION__;
const $ = (id) => document.getElementById(id);

function load(key, def) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : def; } catch (e) { return def; }
}
function store(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* ignore */ }
}

const S = {
  conns: load('nf.conns', []),
  cur: null, // { c, path, stack: [{path, sel, top}] }
  entries: [],
  items: [],
  sel: 0,
  top: 0,
  zone: 'side',
  sideSel: 0,
  toolSel: 0,
  selectMode: false,
  checked: new Set(),
  clip: null,
  sort: load('nf.sort', { by: 'name', desc: false }),
  showHidden: load('nf.hidden', false),
  loading: false,
  error: null,
  loadSeq: 0,
  jobs: [],
  net: { hosts: [], scanning: false, scanned: false, at: 0 },
};

function conn(id) {
  return S.conns.find((c) => c.id === id);
}

function join(dir, name) {
  return (dir === '/' ? '' : dir) + '/' + name;
}

function syncConnections() {
  store('nf.conns', S.conns);
  return api.setConnections(S.conns);
}

// ---------------- sidebar ----------------
// Saved servers, then the devices found on this network, then actions.
function foundHosts() {
  const saved = new Set(S.conns.map((c) => c.host));
  return S.net.hosts.filter((x) => !saved.has(x.host));
}

function sideItems() {
  const items = S.conns.map((c) => ({ type: 'conn', conn: c }));
  for (const x of foundHosts()) items.push({ type: 'found', host: x });
  items.push({ type: 'rescan' }, { type: 'add' }, { type: 'jobs' }, { type: 'settings' });
  return items;
}

function renderSide() {
  const items = sideItems();
  if (S.sideSel >= items.length) S.sideSel = items.length - 1;
  let html = '';
  if (S.conns.length) html += '<div class="side-title">' + esc(t('servers')) + '</div>';
  let netTitle = false;
  items.forEach((it, i) => {
    if ((it.type === 'found' || it.type === 'rescan') && !netTitle) {
      netTitle = true;
      html += '<div class="side-title">' + esc(t('thisNetwork')) + '</div>';
      if (!S.net.scanning && S.net.scanned && !foundHosts().length) html += '<div class="side-title" style="padding-top:0">' + esc(t('scanNoneShort')) + '</div>';
    }
    if (it.type === 'add') html += '<div style="height:14px"></div>';
    let ic, title, sub = '', extra = '', cls = '';
    if (it.type === 'conn') {
      ic = 'server';
      title = esc(it.conn.name || it.conn.host);
      sub = (it.conn.user ? it.conn.user + '@' : '') + it.conn.host + (it.conn.port && +it.conn.port !== 445 ? ':' + it.conn.port : '') + (it.conn.share ? '/' + it.conn.share : '');
    } else if (it.type === 'found') {
      ic = 'server';
      cls = ' found';
      title = esc(it.host.name || it.host.host);
      sub = it.host.name ? it.host.host : '';
    } else if (it.type === 'rescan') {
      ic = 'search';
      title = esc(S.net.scanning ? t('scanningShort') : t('scanAgain'));
      if (S.net.scanning) extra = '<div class="spinner spin-sm"></div>';
    } else if (it.type === 'add') { ic = 'plus'; title = esc(t('addServer')); }
    else if (it.type === 'jobs') {
      ic = 'transfer';
      title = esc(t('transfers'));
      const running = S.jobs.filter((j) => j.state === 'running' || j.state === 'queued').length;
      if (running) title += ' <span class="badge">' + num(running) + '</span>';
    } else { ic = 'gear'; title = esc(t('settings')); }
    const active = it.type === 'conn' && S.cur && S.cur.c === it.conn.id;
    html += '<div class="side-item' + cls + (i === S.sideSel ? ' sel' : '') + (active ? ' active' : '') + '" data-i="' + i + '">' + icon(ic, 'ic') +
      '<div class="txt"><div class="t">' + title + '</div>' + (sub ? '<div class="s">' + esc(sub) + '</div>' : '') + '</div>' + extra + '</div>';
  });
  const list = $('side-list');
  list.innerHTML = html;
  const sel = list.querySelector('.side-item.sel');
  if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
}

async function sideActivate(long) {
  const it = sideItems()[S.sideSel];
  if (!it) return;
  if (it.type === 'conn') {
    if (long) return connMenu(it.conn);
    return openConn(it.conn);
  }
  if (it.type === 'found') return editConn(null, { host: it.host.host, name: it.host.name || '' });
  if (it.type === 'rescan') return scanNetwork();
  if (it.type === 'add') return editConn(null);
  if (it.type === 'jobs') return showJobs();
  if (it.type === 'settings') return settings();
}

async function connMenu(c) {
  const r = await menu(c.name || c.host, [
    { id: 'open', label: t('open'), icon: 'folder' },
    { id: 'edit', label: t('edit'), icon: 'edit' },
    { id: 'remove', label: t('remove'), icon: 'trash' },
  ]);
  if (r === 'open') openConn(c);
  if (r === 'edit') editConn(c);
  if (r === 'remove' && await confirmBox(t('remove'), t('confirmRemoveServer', { name: c.name || c.host }), t('remove'), true)) {
    S.conns = S.conns.filter((x) => x.id !== c.id);
    if (S.cur && S.cur.c === c.id) { S.cur = null; S.zone = 'side'; }
    await syncConnections().catch(() => {});
    render();
  }
}

async function editConn(existing, preset) {
  const c = existing || Object.assign({ type: 'smb', port: 445 }, preset || {});
  const fields = [
    { key: 'host', label: t('serverHost'), value: c.host || '', ltr: true, pair: 'start', grow: 3, placeholder: '192.168.1.10' },
    { key: 'port', label: t('serverPort'), value: String(c.port || 445), ltr: true, pair: 'end', grow: 1 },
    { key: 'user', label: t('serverUser'), value: c.user || '', ltr: true, pair: 'start' },
    { key: 'password', label: t('serverPass'), value: c.password || '', type: 'password', ltr: true, pair: 'end' },
    { key: 'name', label: t('serverName'), value: c.name || '', pair: 'start', placeholder: t('optional') },
    { key: 'share', label: t('serverShare'), value: c.share || '', ltr: true, pair: 'end', placeholder: t('optional') },
  ];
  const toCfg = (v, guest) => ({
    id: c.id || 'c' + Date.now().toString(36),
    type: 'smb',
    host: v.host.trim().replace(/^smb:\/\//i, '').replace(/^\\\\/, '').replace(/[\\/].*$/, ''),
    port: parseInt(v.port, 10) || 445,
    user: guest || v.user.trim().toLowerCase() === 'guest' ? '' : v.user.trim(),
    password: guest ? '' : v.password,
    share: v.share.trim().replace(/^[\\/]+|[\\/]+$/g, ''),
    name: v.name.trim(),
  });
  let guestChosen = false;
  const r = await dialog({
    title: existing ? t('editTitle') : preset && preset.host ? t('connectTo', { name: preset.name || preset.host }) : t('addTitle'),
    html: '<p class="hint">' + esc(t('guestHint')) + '</p>',
    wide: true,
    fields,
    focus: preset && preset.host && !existing ? 2 : 0,
    buttons: [
      { id: 'save', label: t('connect'), primary: true },
      { id: 'guest', label: t('connectGuest') },
      { id: 'test', label: t('test') },
      { id: 'cancel', label: t('cancel') },
    ],
    async onButton(id, ctl) {
      if (id === 'cancel') return true;
      const guest = id === 'guest';
      const cfg = toCfg(ctl.values(), guest);
      if (!cfg.host) { ctl.setMsg(t('needHost'), 'err'); return false; }
      ctl.setMsg(t('testing'));
      try {
        const res = await api.test(cfg);
        ctl.setMsg(t('connectedOk') + ' — SMB ' + res.info.dialect + (res.info.guest ? ' (' + t('guest') + ')' : '') + (res.info.encrypted ? ' 🔒' : ''), 'ok');
        if (id === 'test') return false;
      } catch (e) {
        ctl.setMsg(errText(e), 'err');
        if (id === 'test' || e.code === 'EAUTH') return false;
        // Saving is still allowed when the server is offline right now.
        if (!(await confirmBox(t('saveAnyway'), errText(e)))) return false;
      }
      guestChosen = guest;
      return true;
    },
  });
  if (r.button !== 'save' && r.button !== 'guest') return;
  const cfg = toCfg(r.values, guestChosen);
  if (!cfg.name) cfg.name = (preset && preset.name) || (cfg.share ? cfg.share + ' — ' + cfg.host : cfg.host);
  const i = S.conns.findIndex((x) => x.id === cfg.id);
  if (i >= 0) S.conns[i] = cfg; else S.conns.push(cfg);
  await syncConnections().catch(() => {});
  S.sideSel = S.conns.findIndex((x) => x.id === cfg.id);
  openConn(cfg);
}

// Looks for SMB servers on the TV's network. Runs when the app opens and when
// it comes back to the foreground (at most once a minute), or on request.
async function scanNetwork() {
  if (S.net.scanning) return;
  S.net.scanning = true;
  renderSide();
  try {
    S.net.hosts = (await api.discover()).hosts;
  } catch (e) { /* keep the previous list */ }
  S.net.scanning = false;
  S.net.scanned = true;
  S.net.at = Date.now();
  renderSide();
}

async function settings() {
  const r = await menu(t('settings'), [
    { id: 'lang', label: t('language') + ': ' + (getLang() === 'fa' ? 'فارسی' : 'English'), icon: 'lang' },
    { id: 'hidden', label: t('showHidden') + ': ' + (S.showHidden ? t('on') : t('off')), icon: 'eye' },
    { id: 'chzoom', label: t('chZoom') + ': ' + (load('nf.chZoom', true) ? t('on') : t('off')), icon: 'search' },
    { id: 'about', label: 'Netfiles ' + VERSION + ' — MIT', icon: 'info', disabled: true },
  ]);
  if (r === 'lang') { setLang(getLang() === 'fa' ? 'en' : 'fa'); render(); }
  if (r === 'hidden') { S.showHidden = !S.showHidden; store('nf.hidden', S.showHidden); applyEntries(); render(); }
  if (r === 'chzoom') { store('nf.chZoom', !load('nf.chZoom', true)); return settings(); }
}

// ---------------- jobs ----------------
let jobsTimer = null;
async function refreshJobs() {
  try {
    const before = S.jobs;
    S.jobs = (await api.jobs()).jobs;
    const finished = S.jobs.filter((j) => j.state !== 'running' && j.state !== 'queued' && before.some((b) => b.id === j.id && (b.state === 'running' || b.state === 'queued')));
    for (const j of finished) {
      if (j.state === 'error') toast(t('jobError') + ': ' + errText(j.error), true);
      else if (j.state === 'done') toast(t('done'));
      if (S.cur && j.dest && j.dest.c === S.cur.c) openPath(S.cur.path, true);
    }
  } catch (e) { /* service restarting */ }
  renderSide();
  const running = S.jobs.some((j) => j.state === 'running' || j.state === 'queued');
  clearTimeout(jobsTimer);
  if (running) jobsTimer = setTimeout(refreshJobs, 1000);
}

function jobsHtml() {
  if (!S.jobs.length) return '<p>' + esc(t('noJobs')) + '</p>';
  return '<div class="jobs">' + S.jobs.slice().reverse().map((j) => {
    const pct = j.bytes ? Math.round((j.bytesDone / j.bytes) * 100) : (j.state === 'done' ? 100 : 0);
    const st = { running: t('jobRunning'), done: t('jobDone'), error: t('jobError'), cancelled: t('jobCancelled'), queued: t('jobQueuedState') }[j.state];
    const dest = conn(j.dest.c);
    return '<div class="job ' + j.state + '"><div class="jt"><span class="jn">' + esc((j.op === 'move' ? t('jobMove') : t('jobCopy')) + ' → ' + (dest ? dest.name : '') + j.dest.p) + '</span><span>' + esc(st) + '</span></div>' +
      '<div class="bar"><i style="width:' + pct + '%"></i></div><div class="js">' +
      esc(num(j.filesDone) + '/' + num(j.files) + ' ' + t('files') + ' · ' + fmtSize(j.bytesDone) + ' / ' + fmtSize(j.bytes) + (j.current ? ' · ' + j.current : '') + (j.error ? ' · ' + errText(j.error) : '')) + '</div></div>';
  }).join('') + '</div>';
}

async function showJobs() {
  await refreshJobs();
  let timer = null;
  await dialog({
    title: t('transfers'),
    html: '<div class="jobs-box">' + jobsHtml() + '</div>',
    buttons: [{ id: 'close', label: t('close'), primary: true }, { id: 'cancel-all', label: t('cancelJob') }, { id: 'clear', label: t('clearDone') }],
    onOpen(ctl) {
      const tick = async () => {
        await refreshJobs();
        const box = ctl.el.querySelector('.jobs-box');
        if (!box) return;
        box.innerHTML = jobsHtml();
        timer = setTimeout(tick, 1000);
      };
      timer = setTimeout(tick, 1000);
    },
    async onButton(id, ctl) {
      if (id === 'clear') { await api.clearJobs(); await refreshJobs(); ctl.el.querySelector('.jobs-box').innerHTML = jobsHtml(); return false; }
      if (id === 'cancel-all') {
        for (const j of S.jobs) if (j.state === 'running' || j.state === 'queued') await api.cancelJob(j.id);
        return false;
      }
      return true;
    },
  });
  clearTimeout(timer);
}

// ---------------- file list ----------------
function sortEntries(list) {
  const by = S.sort.by, dir = S.sort.desc ? -1 : 1;
  const ext = (n) => (/\.([^.]+)$/.exec(n) || ['', ''])[1].toLowerCase();
  return list.slice().sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    let r = 0;
    if (by === 'date') r = (a.mtime || 0) - (b.mtime || 0);
    else if (by === 'size') r = (a.size || 0) - (b.size || 0);
    else if (by === 'type') r = ext(a.name).localeCompare(ext(b.name));
    if (!r) r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    return r * dir;
  });
}

function applyEntries() {
  const visible = S.entries.filter((e) => S.showHidden || !e.hidden);
  const items = sortEntries(visible);
  S.items = S.cur && S.cur.path !== '/' ? [{ up: true, name: '..' }].concat(items) : items;
}

function openConn(c) {
  S.cur = { c: c.id, path: '/', stack: [] };
  S.zone = 'list';
  S.selectMode = false;
  S.checked.clear();
  openPath('/');
}

async function openPath(path, keepSel, selName) {
  const seq = ++S.loadSeq;
  const prevName = keepSel && S.items[S.sel] ? S.items[S.sel].name : null;
  S.cur.path = path;
  S.loading = true;
  S.error = null;
  if (!keepSel) { S.items = []; S.sel = 0; S.top = 0; }
  render();
  try {
    const r = await api.list(S.cur.c, path);
    if (seq !== S.loadSeq) return;
    S.entries = r.entries;
    S.loading = false;
    applyEntries();
    const want = selName || prevName;
    if (want) {
      const i = S.items.findIndex((x) => x.name === want);
      if (i >= 0) S.sel = i;
    }
    if (S.sel >= S.items.length) S.sel = Math.max(0, S.items.length - 1);
  } catch (e) {
    if (seq !== S.loadSeq) return;
    S.loading = false;
    S.error = e;
  }
  render();
}

function enterDir(name) {
  S.cur.stack.push({ path: S.cur.path, sel: S.sel, top: S.top });
  S.selectMode = false;
  S.checked.clear();
  openPath(join(S.cur.path, name));
}

function goUp() {
  if (!S.cur || S.cur.path === '/') return false;
  const prev = S.cur.stack.pop();
  const leaving = S.cur.path.split('/').pop();
  S.selectMode = false;
  S.checked.clear();
  if (prev) {
    S.sel = prev.sel;
    S.top = prev.top;
    openPath(prev.path, true, leaving);
  } else {
    openPath(S.cur.path.replace(/\/[^/]+$/, '') || '/', false, leaving);
  }
  return true;
}

function visibleRows() {
  const c = $('content');
  return Math.max(3, Math.floor((c.clientHeight || 860) / 80));
}

function renderList() {
  const content = $('content');
  if (!S.cur) {
    content.innerHTML = '<div class="center">' + icon('wifi', 'hero') + '<div class="big">' + esc(t('welcomeTitle')) + '</div><div>' + esc(t('welcomeText')) + '</div></div>';
    return;
  }
  if (S.loading && !S.items.length) {
    content.innerHTML = '<div class="center"><div class="spinner"></div><div>' + esc(t('loading')) + '</div></div>';
    return;
  }
  if (S.error) {
    content.innerHTML = '<div class="center"><div class="big err">' + esc(errText(S.error)) + '</div><div>' + esc(t('retry')) + ': OK</div></div>';
    return;
  }
  if (!S.items.length) {
    content.innerHTML = '<div class="center">' + icon('folder', 'hero') + '<div class="big">' + esc(t('empty')) + '</div></div>';
    return;
  }
  const n = visibleRows();
  if (S.sel < S.top) S.top = S.sel;
  if (S.sel >= S.top + n) S.top = S.sel - n + 1;
  S.top = Math.max(0, Math.min(S.top, Math.max(0, S.items.length - n)));
  let html = '<div class="list">';
  for (let i = S.top; i < Math.min(S.items.length, S.top + n); i++) {
    const it = S.items[i];
    const y = (i - S.top) * 80;
    if (it.up) {
      html += '<div class="row' + (i === S.sel ? ' sel' : '') + '" data-i="' + i + '" style="top:' + y + 'px">' + icon('up', 'ic ic-up') + '<div class="name">' + esc(t('up')) + '</div></div>';
      continue;
    }
    const kind = kindOf(it);
    const cut = S.clip && S.clip.op === 'move' && S.clip.c === S.cur.c && S.clip.paths.indexOf(join(S.cur.path, it.name)) >= 0;
    html += '<div class="row' + (i === S.sel ? ' sel' : '') + (cut ? ' dimmed' : '') + '" data-i="' + i + '" style="top:' + y + 'px">' +
      (S.selectMode ? '<div class="chk' + (S.checked.has(it.name) ? ' on' : '') + '">' + (S.checked.has(it.name) ? icon('check') : '') + '</div>' : '') +
      icon(kind === 'share' ? 'share' : kind, 'ic ic-' + kind) +
      '<div class="name">' + esc(it.name) + '</div>' +
      '<div class="meta">' + (it.isDirectory ? (it.comment ? esc(it.comment) : '') : esc(fmtSize(it.size))) + '</div>' +
      '<div class="date">' + esc(fmtDate(it.mtime)) + '</div></div>';
  }
  html += '</div>';
  if (S.items.length > n) {
    const hgt = Math.max(40, (n / S.items.length) * (n * 80));
    const pos = (S.top / (S.items.length - n)) * (n * 80 - hgt);
    html += '<div class="scrollbar"><i style="top:' + pos + 'px;height:' + hgt + 'px"></i></div>';
  }
  content.innerHTML = html;
}

function crumbs() {
  if (!S.cur) return '';
  const c = conn(S.cur.c);
  const parts = S.cur.path.split('/').filter(Boolean);
  const sep = '<span class="sep">' + (getLang() === 'fa' ? '‹' : '›') + '</span>';
  return '<bdi class="host">' + esc(c ? c.name : '') + '</bdi>' + parts.map((p) => sep + '<bdi>' + esc(p) + '</bdi>').join('');
}

function tools() {
  if (!S.cur) return [];
  const atRoot = S.cur.path === '/' && !(conn(S.cur.c) || {}).share;
  return [
    { id: 'select', icon: 'select', label: t('select'), on: S.selectMode, disabled: atRoot },
    { id: 'newfolder', icon: 'newfolder', label: t('newFolder'), disabled: atRoot },
    { id: 'paste', icon: 'paste', label: t('paste'), disabled: !S.clip || atRoot },
    { id: 'sort', icon: 'sort', label: t('sort') },
    { id: 'refresh', icon: 'refresh', label: t('refresh') },
  ];
}

function renderTop() {
  $('crumbs').innerHTML = crumbs();
  const tl = tools();
  if (S.toolSel >= tl.length) S.toolSel = Math.max(0, tl.length - 1);
  $('tools').innerHTML = tl.map((x, i) => '<div class="tool' + (x.disabled ? ' disabled' : '') + (x.on ? ' on' : '') + (i === S.toolSel ? ' sel' : '') + '" data-i="' + i + '">' + icon(x.icon) + '<span>' + esc(x.label) + '</span></div>').join('');
  const banner = $('banner');
  if (S.selectMode) {
    banner.hidden = false;
    banner.textContent = t('selected', { n: S.checked.size });
  } else if (S.clip) {
    banner.hidden = false;
    banner.textContent = t(S.clip.op === 'move' ? 'clipMove' : 'clipCopy', { n: S.clip.paths.length });
  } else {
    banner.hidden = true;
  }
}

function renderHints() {
  const k = (cls, txt) => '<span><b class="' + cls + '"></b>' + esc(txt) + '</span>';
  const key = (label, txt) => '<span><b class="key">' + esc(label) + '</b>' + esc(txt) + '</span>';
  let html = key('OK', t('hintOk')) + key('BACK', t('hintBack'));
  if (S.zone === 'list' && S.cur) html += k('red', t('hintOptions')) + k('green', t('hintSelect')) + k('yellow', t('sort'));
  $('hints').innerHTML = html;
}

function render() {
  document.body.className = 'zone-' + S.zone;
  renderSide();
  renderTop();
  renderList();
  renderHints();
}

// ---------------- actions ----------------
function selectedPaths() {
  if (S.selectMode && S.checked.size) return Array.from(S.checked).map((n) => join(S.cur.path, n));
  const it = S.items[S.sel];
  return it && !it.up ? [join(S.cur.path, it.name)] : [];
}

async function activateItem(long) {
  if (S.error) return openPath(S.cur.path, true);
  const it = S.items[S.sel];
  if (!it) return;
  if (it.up) return goUp();
  if (long) return itemMenu();
  if (S.selectMode) {
    if (S.checked.has(it.name)) S.checked.delete(it.name); else S.checked.add(it.name);
    if (S.sel < S.items.length - 1) S.sel++;
    return render();
  }
  if (it.isDirectory) return enterDir(it.name);
  openFile(it, false);
}

function openFile(it, fromStart) {
  const kind = kindOf(it);
  const ctx = { c: S.cur.c, dir: S.cur.path === '/' ? '' : S.cur.path, entry: it, entries: sortEntries(S.entries) };
  if (kind === 'video' || kind === 'audio') return openPlayer(Object.assign(ctx, { fromStart }));
  if (kind === 'image') return openPhotos(ctx);
  if (kind === 'text') return openText(ctx);
  return showInfo(it);
}

async function showInfo(it) {
  const path = join(S.cur.path, it.name);
  let rows = [[t('path'), path], [t('type'), it.isShare ? t('share') : it.isDirectory ? t('folder') : (/\.([^.]+)$/.exec(it.name) || ['', '—'])[1].toUpperCase()]];
  if (!it.isDirectory) rows.push([t('size'), fmtSize(it.size) + (it.size >= 1024 ? '  (' + num(it.size.toLocaleString('en-US')) + ')' : '')]);
  if (it.mtime) rows.push([t('modified'), fmtDate(it.mtime)]);
  if (it.isShare) {
    try {
      const sp = await api.space(S.cur.c, path);
      if (sp.total) rows.push([t('size'), fmtSize(sp.free) + ' / ' + fmtSize(sp.total)]);
    } catch (e) { /* no info */ }
  }
  await dialog({
    title: it.name,
    html: '<table class="info-table">' + rows.map((r) => '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>').join('') + '</table>',
    buttons: [{ id: 'close', label: t('close'), primary: true }],
  });
}

async function itemMenu() {
  const it = S.items[S.sel];
  const multi = S.selectMode && S.checked.size;
  const atRoot = S.cur.path === '/' && !(conn(S.cur.c) || {}).share;
  let items;
  if (multi) {
    items = [
      { id: 'copy', label: t('copy'), icon: 'copy' },
      { id: 'move', label: t('move'), icon: 'move' },
      { id: 'delete', label: t('del'), icon: 'trash' },
    ];
  } else {
    if (!it || it.up) return;
    const kind = kindOf(it);
    items = [{ id: 'open', label: kind === 'video' || kind === 'audio' ? t('play') : t('open'), icon: kind === 'video' || kind === 'audio' ? 'play' : 'folder' }];
    if (kind === 'video') items.push({ id: 'start', label: t('playFromStart'), icon: 'play' });
    if (!atRoot) {
      items.push(
        { id: 'rename', label: t('rename'), icon: 'rename' },
        { id: 'copy', label: t('copy'), icon: 'copy' },
        { id: 'move', label: t('move'), icon: 'move' },
        { id: 'delete', label: t('del'), icon: 'trash' }
      );
    }
    items.push({ id: 'info', label: t('info'), icon: 'info' });
  }
  const r = await menu(multi ? t('selected', { n: S.checked.size }) : it.name, items);
  if (!r) return;
  const paths = selectedPaths();
  if (r === 'open') return it.isDirectory ? enterDir(it.name) : openFile(it, false);
  if (r === 'start') return openFile(it, true);
  if (r === 'info') return showInfo(it);
  if (r === 'copy' || r === 'move') {
    S.clip = { op: r, c: S.cur.c, paths };
    S.selectMode = false;
    S.checked.clear();
    return render();
  }
  if (r === 'rename') {
    const name = await prompt(t('rename'), t('newName'), it.name);
    if (!name || name === it.name) return;
    try {
      await api.rename(S.cur.c, join(S.cur.path, it.name), name);
      openPath(S.cur.path, true, name);
    } catch (e) { toast(errText(e), true); }
    return;
  }
  if (r === 'delete') {
    const ok = await confirmBox(t('del'), paths.length > 1 ? t('confirmDelete', { n: paths.length }) : t('confirmDeleteOne', { name: paths[0].split('/').pop() }), t('del'), true);
    if (!ok) return;
    try {
      await api.remove(S.cur.c, paths);
      toast(t('deleted'));
    } catch (e) { toast(errText(e), true); }
    S.selectMode = false;
    S.checked.clear();
    openPath(S.cur.path, true);
  }
}

async function toolAction(id) {
  const tl = tools().find((x) => x.id === id);
  if (!tl || tl.disabled) return;
  if (id === 'select') {
    S.selectMode = !S.selectMode;
    S.checked.clear();
    if (S.selectMode) { S.zone = 'list'; if (S.items[S.sel] && S.items[S.sel].up && S.items.length > 1) S.sel = 1; }
    return render();
  }
  if (id === 'refresh') return openPath(S.cur.path, true);
  if (id === 'sort') {
    const opts = [['name', t('sortName')], ['date', t('sortDate')], ['size', t('sortSize')], ['type', t('sortType')]];
    const r = await menu(t('sort'), opts.map((o) => ({ id: o[0], label: o[1] + (S.sort.by === o[0] ? (S.sort.desc ? '  ↓' : '  ↑') : ''), icon: 'sort', checked: S.sort.by === o[0] })));
    if (!r) return;
    S.sort = { by: r, desc: S.sort.by === r ? !S.sort.desc : r !== 'name' };
    store('nf.sort', S.sort);
    const name = S.items[S.sel] && S.items[S.sel].name;
    applyEntries();
    const i = S.items.findIndex((x) => x.name === name);
    S.sel = i >= 0 ? i : 0;
    return render();
  }
  if (id === 'newfolder') {
    const name = await prompt(t('newFolder'), t('folderName'), '');
    if (!name) return;
    try {
      await api.mkdir(S.cur.c, join(S.cur.path, name));
      openPath(S.cur.path, true, name);
    } catch (e) { toast(errText(e), true); }
    return;
  }
  if (id === 'paste') {
    const clip = S.clip;
    try {
      await api.startJob(clip.op, clip.c, clip.paths, { c: S.cur.c, p: S.cur.path });
      S.clip = null;
      toast(t('jobQueued'));
      refreshJobs();
    } catch (e) { toast(errText(e), true); }
    render();
  }
}

// ---------------- keys ----------------
function onKey(e) {
  const code = e.keyCode;
  const d = dirKey(code);
  if (S.zone === 'side') {
    const n = sideItems().length;
    if (code === K.UP) { S.sideSel = Math.max(0, S.sideSel - 1); renderSide(); return true; }
    if (code === K.DOWN) { S.sideSel = Math.min(n - 1, S.sideSel + 1); renderSide(); return true; }
    if (code === K.OK) { sideActivate(e.long); return true; }
    if (code === K.RED) { sideActivate(true); return true; }
    if (d === 'next' && S.cur) { S.zone = 'list'; render(); return true; }
    if (isBack(e)) {
      if (S.cur) { S.zone = 'list'; render(); return true; }
      confirmBox(t('exitApp'), '', t('yes')).then((y) => { if (y) window.close(); });
      return true;
    }
    return false;
  }
  if (S.zone === 'tools') {
    const tl = tools();
    if (d === 'next') { S.toolSel = Math.min(tl.length - 1, S.toolSel + 1); renderTop(); return true; }
    if (d === 'prev') {
      if (S.toolSel === 0) { S.zone = 'side'; render(); } else { S.toolSel--; renderTop(); }
      return true;
    }
    if (code === K.DOWN || isBack(e)) { S.zone = 'list'; render(); return true; }
    if (code === K.OK) { if (!e.long) toolAction(tl[S.toolSel].id); return true; }
    return code === K.UP;
  }
  // list zone
  const n = S.items.length;
  const page = visibleRows() - 1;
  switch (code) {
    case K.UP:
      if (S.sel === 0 || !n) { S.zone = 'tools'; render(); } else { S.sel--; renderList(); }
      return true;
    case K.DOWN:
      if (S.sel < n - 1) { S.sel++; renderList(); }
      return true;
    case K.CH_UP: S.sel = Math.max(0, S.sel - page); renderList(); return true;
    case K.CH_DOWN: S.sel = Math.min(n - 1, S.sel + page); renderList(); return true;
    case K.OK: activateItem(e.long); return true;
    case K.RED: case K.INFO: if (S.items[S.sel]) itemMenu(); return true;
    case K.GREEN: toolAction('select'); return true;
    case K.YELLOW: toolAction('sort'); return true;
    case K.BLUE: if (S.clip) toolAction('paste'); else toolAction('refresh'); return true;
    case K.PLAY: {
      const it = S.items[S.sel];
      if (it && !it.isDirectory && !it.up) openFile(it, false);
      return true;
    }
    default:
  }
  if (d === 'prev') { S.zone = 'side'; render(); return true; }
  if (d === 'next') return true;
  if (isBack(e)) {
    if (S.selectMode) { S.selectMode = false; S.checked.clear(); render(); return true; }
    if (goUp()) return true;
    S.zone = 'side';
    render();
    return true;
  }
  return false;
}

// ---------------- pointer (Magic Remote) ----------------
function bindPointer() {
  $('side-list').addEventListener('click', (ev) => {
    const r = ev.target.closest('.side-item');
    if (!r) return;
    S.zone = 'side';
    S.sideSel = +r.getAttribute('data-i');
    render();
    sideActivate(false);
  });
  $('tools').addEventListener('click', (ev) => {
    const r = ev.target.closest('.tool');
    if (!r) return;
    S.toolSel = +r.getAttribute('data-i');
    toolAction(tools()[S.toolSel].id);
  });
  $('content').addEventListener('click', (ev) => {
    const r = ev.target.closest('.row');
    if (!r) { if (S.error) openPath(S.cur.path, true); return; }
    S.zone = 'list';
    S.sel = +r.getAttribute('data-i');
    render();
    activateItem(false);
  });
  $('content').addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    const r = ev.target.closest('.row');
    if (!r) return;
    S.sel = +r.getAttribute('data-i');
    render();
    itemMenu();
  });
  $('content').addEventListener('wheel', (ev) => {
    if (!S.items.length) return;
    S.zone = 'list';
    S.sel = Math.max(0, Math.min(S.items.length - 1, S.sel + (ev.deltaY > 0 ? 3 : -3)));
    render();
  });
}

export function startBrowser() {
  setBase({ onKey });
  bindPointer();
  S.sideSel = 0;
  render();
  refreshJobs();
  scanNetwork();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - S.net.at > 60000) scanNetwork();
  });
}

export function showFatal(msg) {
  $('content').innerHTML = '<div class="center"><div class="big err">' + esc(msg) + '</div></div>';
}

export const _internals = { S, push, pop, h };
