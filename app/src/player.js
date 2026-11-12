// Fullscreen video/audio player on the TV's own media pipeline, with an
// Owlfiles-style control bar at the bottom.
//
// The playlist is whatever list the user played from (the folder in its
// current sort order, or search results), so next/previous follow it.
import { api, fileUrl, subUrl } from './api';
import { t, fmtTime, num } from './i18n';
import { icon, kindOf } from './icons';
import { K, push, pop, h, esc, isBack, menu, dialog, toast } from './ui';
import * as settings from './settings';

const SUB_RE = /\.(srt|vtt|ass|ssa)$/i;
const POS_KEY = 'nf.pos';
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const REPEAT_MODES = ['off', 'all', 'one', 'shuffle'];
const SUB_SIZES = { s: 38, m: 50, l: 64, xl: 80 };

function store(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* full */ } }
function load(key, def) { try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : def; } catch (e) { return def; } }

function savePos(key, sec, dur) {
  if (!key) return;
  const all = load(POS_KEY, {});
  if (sec > 30 && dur && sec < dur * 0.94) all[key] = { s: Math.floor(sec), at: Date.now() };
  else delete all[key];
  const keys = Object.keys(all);
  if (keys.length > 300) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - 300).forEach((k) => delete all[k]);
  store(POS_KEY, all);
}

function stem(name) { return name.replace(/\.[^.]+$/, '').toLowerCase(); }
function dirOf(path) { return path.replace(/\/[^/]*$/, ''); }

function subtitleCandidates(videoName, entries) {
  const s = stem(videoName);
  const subs = entries.filter((e) => !e.isDirectory && SUB_RE.test(e.name));
  const score = (n) => (/(\.|_|-|\b)(fa|per|fas|farsi|persian)(\.|_|-|\b)/i.test(n) ? 0 : 1);
  const sort = (a, b) => score(a.name) - score(b.name) || a.name.localeCompare(b.name);
  const matching = subs.filter((e) => e.name.toLowerCase().indexOf(s) === 0).sort(sort);
  const rest = subs.filter((e) => matching.indexOf(e) < 0).sort(sort);
  return { matching, all: matching.concat(rest) };
}

// opts: { c, playlist: [{name, path}], index, fromStart }
export function openPlayer(opts) {
  const playlist = opts.playlist;
  const kind = kindOf(playlist[opts.index]);
  let index = opts.index;
  let repeat = load('nf.repeat', 'off');
  let shuffleOrder = null;
  const subStyle = Object.assign({ size: 'm', bg: true }, load('nf.subStyle', {}));
  const dirCache = {};

  const el = h('<div class="player" dir="ltr"></div>');
  const media = document.createElement(kind === 'audio' ? 'audio' : 'video');
  media.setAttribute('preload', 'auto');
  el.appendChild(media);
  const cueStyle = document.createElement('style');
  el.appendChild(cueStyle);
  const art = h('<div class="audio-art" hidden>' + icon('audio') + '<div class="an"></div></div>');
  el.appendChild(art);

  const BUTTONS = [
    { id: 'speed', group: 'l' }, { id: 'sub', group: 'l', icon: 'sub', video: true }, { id: 'audio', group: 'l', icon: 'audiotrack', video: true },
    { id: 'prev', group: 'c', icon: 'prev' }, { id: 'back', group: 'c', icon: 'back15' }, { id: 'play', group: 'c', big: true },
    { id: 'fwd', group: 'c', icon: 'fwd15' }, { id: 'next', group: 'c', icon: 'next' },
    { id: 'list', group: 'r', icon: 'playlist' }, { id: 'repeat', group: 'r' },
  ].filter((b) => !b.video || kind === 'video');
  const btnHtml = (g) => BUTTONS.map((b, i) => (b.group === g ? '<div class="pbtn' + (b.big ? ' big' : '') + '" data-i="' + i + '"></div>' : '')).join('');
  const osd = h('<div class="osd">' +
    '<div class="title-row"><div class="title"></div><div class="pos-in-list"></div></div>' +
    '<div class="bar"><div class="buf"></div><div class="pos"></div><div class="knob"></div></div>' +
    '<div class="row2"><span class="cur">0:00</span><span class="dur">0:00</span></div>' +
    '<div class="ctrls"><div class="grp l">' + btnHtml('l') + '</div><div class="grp c">' + btnHtml('c') + '</div><div class="grp r">' + btnHtml('r') + '</div></div>' +
    '</div>');
  el.appendChild(osd);
  const state = h('<div class="big-state" hidden></div>');
  el.appendChild(state);
  const spinner = h('<div class="center"><div class="spinner"></div></div>');
  el.appendChild(spinner);
  const seekToast = h('<div class="seek-toast" hidden></div>');
  el.appendChild(seekToast);
  const errBox = h('<div class="center" hidden></div>');
  el.appendChild(errBox);

  const q = (s) => osd.querySelector(s);
  // Buttons in visual (left-to-right) order; data-i points into BUTTONS.
  const btnEls = Array.prototype.slice.call(osd.querySelectorAll('.pbtn'));
  const btnOf = (elx) => BUTTONS[+elx.getAttribute('data-i')];
  const playPos = () => btnEls.findIndex((b) => btnOf(b).id === 'play');
  let focus = 'btns'; // 'btns' | 'bar'
  let btnSel = playPos();
  let osdVisible = true, osdTimer = null;
  let subBlob = null, currentSub = null, subDelay = 0, subEntries = [];
  let pendingSeek = null, seekTimer = null, seekRepeat = 0;
  let curKey = '';
  const skip = settings.get('skip');

  // ---------- rendering ----------
  function repeatIcon() { return repeat === 'one' ? 'repeat1' : repeat === 'shuffle' ? 'shuffle' : 'repeat'; }
  function renderButtons() {
    btnEls.forEach((b, i) => {
      const def = btnOf(b);
      let html;
      if (def.id === 'speed') html = '<span class="txt">' + num(media.playbackRate) + '×</span>';
      else if (def.id === 'play') html = icon(media.paused ? 'play' : 'pause');
      else if (def.id === 'repeat') html = icon(repeatIcon());
      else if (def.id === 'back' || def.id === 'fwd') html = icon(def.icon).replace('>15<', '>' + skip + '<');
      else html = icon(def.icon);
      if (b.innerHTML !== html) b.innerHTML = html;
      b.classList.toggle('sel', focus === 'btns' && i === btnSel && osdVisible);
      b.classList.toggle('on', (def.id === 'repeat' && repeat !== 'off') || (def.id === 'sub' && !!currentSub) || (def.id === 'speed' && media.playbackRate !== 1));
      b.classList.toggle('disabled', (def.id === 'prev' && !hasPrev()) || (def.id === 'next' && nextIndex() === null));
    });
    q('.bar').classList.toggle('sel', focus === 'bar' && osdVisible);
  }

  function updateBar() {
    const d = media.duration || 0;
    const cur = pendingSeek !== null ? pendingSeek : media.currentTime;
    const pct = d ? Math.min(100, (cur / d) * 100) : 0;
    q('.pos').style.width = pct + '%';
    q('.knob').style.left = pct + '%';
    q('.cur').textContent = fmtTime(cur);
    q('.dur').textContent = d ? '-' + fmtTime(Math.max(0, d - cur)) : '--:--';
    let bufEnd = 0;
    for (let i = 0; i < media.buffered.length; i++) {
      if (media.buffered.start(i) <= media.currentTime + 1) bufEnd = Math.max(bufEnd, media.buffered.end(i));
    }
    q('.buf').style.width = (d ? Math.min(100, (bufEnd / d) * 100) : 0) + '%';
  }

  function showOsd(stay) {
    osdVisible = true;
    osd.classList.remove('hide');
    el.classList.add('osd-on');
    renderButtons();
    clearTimeout(osdTimer);
    if (!stay && !media.paused) osdTimer = setTimeout(hideOsd, 5000);
  }
  function hideOsd() {
    osdVisible = false;
    osd.classList.add('hide');
    el.classList.remove('osd-on');
    clearTimeout(osdTimer);
    focus = 'btns';
    btnSel = playPos();
    renderButtons();
  }

  function flash(name) {
    state.innerHTML = icon(name);
    state.hidden = false;
    clearTimeout(flash.timer);
    flash.timer = setTimeout(() => { state.hidden = true; }, 700);
  }

  function applyCueStyle() {
    cueStyle.textContent = 'video::cue{font-family:Vazirmatn,sans-serif;font-size:' + SUB_SIZES[subStyle.size] + 'px;line-height:1.45;color:#fff;' +
      (subStyle.bg ? 'background:rgba(0,0,0,.6);' : 'background:transparent;text-shadow:0 0 6px #000,0 0 3px #000,2px 2px 2px #000;') + '}';
  }

  // ---------- playlist order ----------
  function hasPrev() { return index > 0 || ((repeat === 'all' || repeat === 'shuffle') && playlist.length > 1); }
  function nextIndex() {
    if (playlist.length < 2) return null;
    if (repeat === 'shuffle') {
      if (!shuffleOrder) {
        shuffleOrder = playlist.map((x, i) => i).filter((i) => i !== index);
        for (let i = shuffleOrder.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const tmp = shuffleOrder[i]; shuffleOrder[i] = shuffleOrder[j]; shuffleOrder[j] = tmp; }
      }
      return shuffleOrder.length ? shuffleOrder[0] : null;
    }
    if (index + 1 < playlist.length) return index + 1;
    return repeat === 'all' ? 0 : null;
  }
  function goNext() {
    const n = nextIndex();
    if (n === null) return false;
    if (repeat === 'shuffle') {
      shuffleOrder.shift();
      if (!shuffleOrder.length) shuffleOrder = null;
    }
    loadItem(n, false);
    return true;
  }
  function goPrev() {
    if (media.currentTime > 5) { media.currentTime = 0; return; }
    if (index > 0) loadItem(index - 1, false);
    else if ((repeat === 'all' || repeat === 'shuffle') && playlist.length > 1) loadItem(playlist.length - 1, false);
  }

  // ---------- subtitles ----------
  function siblings(dir) {
    if (!dirCache[dir]) dirCache[dir] = api.list(opts.c, dir || '/').then((r) => r.entries, () => []);
    return dirCache[dir];
  }

  function currentTrack() { return media.textTracks.length ? media.textTracks[media.textTracks.length - 1] : null; }

  function shiftCues(track, delta) {
    if (!track || !track.cues || !delta) return;
    for (let i = 0; i < track.cues.length; i++) {
      const cue = track.cues[i];
      cue.startTime = Math.max(0, cue.startTime + delta);
      cue.endTime = Math.max(0, cue.endTime + delta);
    }
  }

  function setSub(entry) {
    const old = media.querySelector('track');
    if (old) media.removeChild(old);
    if (subBlob) { URL.revokeObjectURL(subBlob); subBlob = null; }
    currentSub = entry;
    renderButtons();
    if (!entry) return;
    const dir = dirOf(playlist[index].path);
    fetch(subUrl(opts.c, dir + '/' + entry.name)).then((r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).then((vtt) => {
      if (currentSub !== entry) return;
      subBlob = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
      const tr = document.createElement('track');
      tr.kind = 'subtitles';
      tr.label = entry.name;
      tr.srclang = 'fa';
      tr.src = subBlob;
      tr.default = true;
      tr.addEventListener('load', () => shiftCues(currentTrack(), subDelay));
      media.appendChild(tr);
      if (currentTrack()) currentTrack().mode = 'showing';
    }).catch((e) => toast(t('subtitles') + ': ' + e.message, true));
  }

  async function subMenu() {
    const subs = subEntries;
    const items = [{ id: 'off', label: t('subOff'), icon: 'sub', checked: !currentSub }];
    subs.forEach((s, i) => items.push({ id: 't' + i, label: s.name, icon: 'sub', checked: !!currentSub && currentSub.name === s.name }));
    items.push(
      { id: 'size', label: t('subSize') + ': ' + t('size_' + subStyle.size), icon: 'text' },
      { id: 'bg', label: t('subBg') + ': ' + (subStyle.bg ? t('on') : t('off')), icon: 'sub' },
      { id: 'delay', label: t('subDelay') + ': ' + (subDelay > 0 ? '+' : '') + num(subDelay) + 's', icon: 'refresh' }
    );
    const r = await menu(t('subtitles'), items);
    if (!r) return;
    if (r === 'off') setSub(null);
    else if (r[0] === 't') setSub(subs[+r.slice(1)]);
    else if (r === 'size') {
      const s = await menu(t('subSize'), ['s', 'm', 'l', 'xl'].map((k) => ({ id: k, label: t('size_' + k), icon: 'text', checked: subStyle.size === k })));
      if (s) { subStyle.size = s; store('nf.subStyle', subStyle); applyCueStyle(); }
      subMenu();
    } else if (r === 'bg') {
      subStyle.bg = !subStyle.bg;
      store('nf.subStyle', subStyle);
      applyCueStyle();
      subMenu();
    } else if (r === 'delay') {
      const choices = [-5, -2, -1, -0.5, 0, 0.5, 1, 2, 5];
      const d = await menu(t('subDelay'), choices.map((v) => ({ id: String(v), label: (v > 0 ? '+' : '') + num(v) + 's', icon: 'refresh', checked: Math.abs(v - subDelay) < 0.01 })));
      if (d !== null) {
        shiftCues(currentTrack(), +d - subDelay);
        subDelay = +d;
      }
      subMenu();
    }
  }

  async function audioMenu() {
    const at = media.audioTracks;
    if (!at || at.length < 2) { toast(t('oneAudioTrack')); return; }
    const items = [];
    for (let i = 0; i < at.length; i++) {
      items.push({ id: String(i), label: t('audioTrack') + ' ' + num(i + 1) + (at[i].language ? ' (' + at[i].language + ')' : '') + (at[i].label ? ' ' + at[i].label : ''), icon: 'audio', checked: at[i].enabled });
    }
    const r = await menu(t('audioTrack'), items);
    if (r === null) return;
    for (let i = 0; i < at.length; i++) at[i].enabled = i === +r;
  }

  async function speedMenu() {
    const r = await menu(t('speed'), SPEEDS.map((v) => ({ id: String(v), label: num(v) + '×', icon: 'play', checked: media.playbackRate === v })));
    if (r !== null) { media.playbackRate = +r; renderButtons(); }
  }

  async function listMenu() {
    const r = await menu(t('playlist') + ' (' + num(playlist.length) + ')', playlist.map((p, i) => ({ id: String(i), label: p.name, icon: kind, checked: i === index })));
    if (r !== null && +r !== index) loadItem(+r, false);
  }

  function cycleRepeat() {
    repeat = REPEAT_MODES[(REPEAT_MODES.indexOf(repeat) + 1) % REPEAT_MODES.length];
    shuffleOrder = null;
    store('nf.repeat', repeat);
    toast(t('repeat_' + repeat));
    renderButtons();
  }

  // ---------- loading ----------
  function loadItem(i, fromStart) {
    if (curKey) savePos(curKey, media.currentTime, media.duration);
    index = i;
    const entry = playlist[index];
    curKey = opts.c + '|' + entry.path;
    errBox.hidden = true;
    spinner.hidden = false;
    q('.title').textContent = entry.name;
    q('.pos-in-list').textContent = playlist.length > 1 ? num(index + 1) + ' / ' + num(playlist.length) : '';
    art.hidden = kind !== 'audio';
    art.querySelector('.an').textContent = entry.name;
    subDelay = 0;
    subEntries = [];
    setSub(null);
    media.src = fileUrl(opts.c, entry.path);
    const resumeMode = settings.get('resume');
    const saved = resumeMode === 'never' ? null : load(POS_KEY, {})[curKey];
    const begin = () => {
      media.play().catch(() => {});
      if (kind === 'video') {
        siblings(dirOf(entry.path)).then((list) => {
          if (playlist[index] !== entry) return;
          const c = subtitleCandidates(entry.name, list);
          subEntries = c.all;
          if (c.matching.length && settings.get('autoSubs')) setSub(c.matching[0]);
        });
      }
    };
    if (saved && !fromStart && resumeMode === 'always') {
      const go = () => { media.currentTime = saved.s; };
      media.addEventListener('loadedmetadata', go, { once: true });
      begin();
      toast(t('resumeFrom', { t: fmtTime(saved.s) }));
    } else if (saved && !fromStart) {
      media.pause();
      dialog({
        title: t('resumeTitle'),
        buttons: [{ id: 'resume', label: t('resumeFrom', { t: fmtTime(saved.s) }), primary: true }, { id: 'start', label: t('startOver') }],
      }).then((r) => {
        if (r.button === 'resume') {
          const go = () => { media.currentTime = saved.s; };
          if (media.readyState >= 1) go(); else media.addEventListener('loadedmetadata', go, { once: true });
        }
        begin();
      });
    } else {
      begin();
    }
    showOsd();
  }

  // ---------- seeking ----------
  function commitSeek() {
    if (pendingSeek === null) return;
    const d = media.duration || 0;
    media.currentTime = Math.max(0, d ? Math.min(pendingSeek, d - 1) : pendingSeek);
    pendingSeek = null;
    seekRepeat = 0;
    seekToast.hidden = true;
  }
  function seekBy(sec) {
    const base = pendingSeek !== null ? pendingSeek : media.currentTime;
    const d = media.duration || Infinity;
    pendingSeek = Math.max(0, Math.min(d, base + sec));
    const delta = pendingSeek - media.currentTime;
    seekToast.textContent = (delta >= 0 ? '+' : '−') + fmtTime(Math.abs(delta)) + '   →   ' + fmtTime(pendingSeek);
    seekToast.hidden = false;
    updateBar();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(commitSeek, 700);
  }
  function stepSeek(dir) {
    seekRepeat++;
    seekBy(dir * (seekRepeat > 6 ? 60 : seekRepeat > 3 ? 30 : 10));
  }

  function togglePlay() {
    if (media.paused) { media.play().catch(() => {}); flash('play'); } else { media.pause(); flash('pause'); }
    showOsd(media.paused);
  }

  function activate(id) {
    switch (id) {
      case 'play': togglePlay(); break;
      case 'back': seekBy(-skip); break;
      case 'fwd': seekBy(skip); break;
      case 'prev': goPrev(); break;
      case 'next': goNext(); break;
      case 'speed': speedMenu(); break;
      case 'sub': subMenu(); break;
      case 'audio': audioMenu(); break;
      case 'list': listMenu(); break;
      case 'repeat': cycleRepeat(); break;
      default:
    }
  }

  function close() {
    savePos(curKey, media.currentTime, media.duration);
    clearTimeout(seekTimer);
    clearTimeout(osdTimer);
    media.pause();
    media.removeAttribute('src');
    try { media.load(); } catch (e) { /* ignore */ }
    if (subBlob) URL.revokeObjectURL(subBlob);
    pop(layer);
  }

  // ---------- media events ----------
  media.addEventListener('waiting', () => { spinner.hidden = false; });
  media.addEventListener('playing', () => { spinner.hidden = true; renderButtons(); if (osdVisible) showOsd(); });
  media.addEventListener('canplay', () => { spinner.hidden = true; });
  media.addEventListener('timeupdate', updateBar);
  media.addEventListener('progress', updateBar);
  media.addEventListener('pause', () => showOsd(true));
  media.addEventListener('play', renderButtons);
  media.addEventListener('ratechange', renderButtons);
  media.addEventListener('ended', () => {
    savePos(curKey, 0, 0);
    if (repeat === 'one') { media.currentTime = 0; media.play().catch(() => {}); return; }
    if (repeat === 'off' && !settings.get('autoNext')) { close(); return; }
    if (!goNext()) close();
  });
  media.addEventListener('error', () => {
    spinner.hidden = true;
    const code = media.error ? media.error.code : 0;
    errBox.innerHTML = '<div class="big">' + esc(playlist[index].name) + '</div><div class="err">' + esc(t('playbackError')) + '</div><div>(' + code + ')</div>';
    errBox.hidden = false;
    showOsd(true);
  });

  // ---------- keys ----------
  const layer = {
    el,
    onKey(e) {
      const c = e.keyCode;
      if (isBack(e)) {
        if (pendingSeek !== null) { pendingSeek = null; seekToast.hidden = true; clearTimeout(seekTimer); updateBar(); return true; }
        if (osdVisible && !media.paused) { hideOsd(); return true; }
        close();
        return true;
      }
      switch (c) {
        case K.PLAY: media.play().catch(() => {}); flash('play'); showOsd(); return true;
        case K.PAUSE: media.pause(); flash('pause'); return true;
        case K.PLAYPAUSE: togglePlay(); return true;
        case K.STOP: close(); return true;
        case K.FF: seekBy(skip); showOsd(); return true;
        case K.RW: seekBy(-skip); showOsd(); return true;
        case K.CH_UP: goNext(); return true;
        case K.CH_DOWN: goPrev(); return true;
        case K.RED: subMenu(); return true;
        default:
      }
      if (!osdVisible) {
        // Controls hidden: arrows seek, OK pauses, Up/Down bring the bar back.
        if (c === K.RIGHT || c === K.LEFT) { stepSeek(c === K.RIGHT ? 1 : -1); focus = 'bar'; showOsd(); return true; }
        if (c === K.OK) { if (e.long) subMenu(); else togglePlay(); return true; }
        if (c === K.UP || c === K.DOWN || c === K.INFO) { showOsd(); return true; }
        return true;
      }
      showOsd(media.paused);
      if (focus === 'bar') {
        if (c === K.RIGHT || c === K.LEFT) { stepSeek(c === K.RIGHT ? 1 : -1); return true; }
        if (c === K.DOWN) { focus = 'btns'; renderButtons(); return true; }
        if (c === K.OK) { if (pendingSeek !== null) { clearTimeout(seekTimer); commitSeek(); } else togglePlay(); return true; }
        return true;
      }
      if (c === K.RIGHT) { btnSel = Math.min(btnEls.length - 1, btnSel + 1); renderButtons(); return true; }
      if (c === K.LEFT) { btnSel = Math.max(0, btnSel - 1); renderButtons(); return true; }
      if (c === K.UP) { focus = 'bar'; renderButtons(); return true; }
      if (c === K.DOWN) { if (!media.paused) hideOsd(); return true; }
      if (c === K.OK) { if (e.long) subMenu(); else activate(btnOf(btnEls[btnSel]).id); return true; }
      return true;
    },
  };
  const onUp = (e) => { if (e.keyCode === K.LEFT || e.keyCode === K.RIGHT) seekRepeat = 0; };
  document.addEventListener('keyup', onUp);
  layer.onClose = () => document.removeEventListener('keyup', onUp);

  // Pointer: click buttons, click the bar to seek, click the picture to pause.
  osd.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const b = ev.target.closest('.pbtn');
    if (b) {
      btnSel = btnEls.indexOf(b);
      focus = 'btns';
      activate(btnOf(b).id);
      return;
    }
    const bar = ev.target.closest('.bar');
    if (bar && media.duration) {
      const r = bar.getBoundingClientRect();
      media.currentTime = ((ev.clientX - r.left) / r.width) * media.duration;
    }
  });
  el.addEventListener('click', () => togglePlay());
  el.addEventListener('mousemove', () => showOsd(media.paused));

  applyCueStyle();
  push(layer);
  loadItem(index, opts.fromStart);
}
