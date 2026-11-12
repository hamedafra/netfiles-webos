// Fullscreen video/audio player on top of the TV's own media pipeline.
import { fileUrl, subUrl } from './api';
import { t, fmtTime, num } from './i18n';
import { icon, kindOf } from './icons';
import { K, push, pop, h, esc, isBack, menu, dialog, toast } from './ui';

const SUB_RE = /\.(srt|vtt|ass|ssa)$/i;
const POS_KEY = 'nf.pos';

function loadPos() {
  try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}'); } catch (e) { return {}; }
}
function savePos(key, sec, dur) {
  const all = loadPos();
  if (sec > 30 && dur && sec < dur * 0.94) all[key] = { s: Math.floor(sec), at: Date.now() };
  else delete all[key];
  const keys = Object.keys(all);
  if (keys.length > 300) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - 300).forEach((k) => delete all[k]);
  try { localStorage.setItem(POS_KEY, JSON.stringify(all)); } catch (e) { /* full */ }
}

function stem(name) {
  return name.replace(/\.[^.]+$/, '').toLowerCase();
}

function subtitleCandidates(videoName, entries) {
  const s = stem(videoName);
  const subs = entries.filter((e) => !e.isDirectory && SUB_RE.test(e.name));
  const matching = subs.filter((e) => e.name.toLowerCase().indexOf(s) === 0);
  const list = matching.length ? matching : subs;
  const score = (n) => (/(\.|_|-|\b)(fa|per|fas|farsi|persian)(\.|_|-|\b)/i.test(n) ? 0 : 1);
  return list.slice().sort((a, b) => score(a.name) - score(b.name) || a.name.localeCompare(b.name));
}

// opts: { c, dir, entry, entries, fromStart }
export function openPlayer(opts) {
  const kind = kindOf(opts.entry);
  const playlist = opts.entries.filter((e) => kindOf(e) === kind);
  let index = Math.max(0, playlist.findIndex((e) => e.name === opts.entry.name));
  const el = h('<div class="player"></div>');
  const media = document.createElement(kind === 'audio' ? 'audio' : 'video');
  media.setAttribute('preload', 'auto');
  el.appendChild(media);
  const art = h('<div class="audio-art" hidden>' + icon('audio') + '<div class="an"></div></div>');
  el.appendChild(art);
  const osd = h('<div class="osd"><div class="title"></div><div class="bar"><div class="buf"></div><div class="pos"></div><div class="knob"></div></div>' +
    '<div class="row2"><span class="cur">0:00</span><span class="dur">0:00</span></div><div class="hint">' +
    t('hintPlayer').map((x) => '<span><b>' + esc(x[0]) + '</b>' + esc(x[1]) + '</span>').join('') + '</div></div>');
  el.appendChild(osd);
  const state = h('<div class="big-state" hidden></div>');
  el.appendChild(state);
  const spinner = h('<div class="center"><div class="spinner"></div></div>');
  el.appendChild(spinner);
  const seekToast = h('<div class="seek-toast" hidden></div>');
  el.appendChild(seekToast);
  const errBox = h('<div class="center" hidden></div>');
  el.appendChild(errBox);

  let osdTimer = null, subBlob = null, currentSub = null, pendingSeek = null, seekTimer = null, seekRepeat = 0;
  let curKey = '';
  const q = (s) => osd.querySelector(s);

  function showOsd(keep) {
    osd.classList.remove('hide');
    el.classList.add('osd-on');
    clearTimeout(osdTimer);
    if (!keep && !media.paused) osdTimer = setTimeout(() => { osd.classList.add('hide'); el.classList.remove('osd-on'); }, 4000);
  }

  function updateBar() {
    const d = media.duration || 0;
    const cur = pendingSeek !== null ? pendingSeek : media.currentTime;
    const pct = d ? Math.min(100, (cur / d) * 100) : 0;
    q('.pos').style.width = pct + '%';
    q('.knob').style.left = pct + '%';
    q('.cur').textContent = fmtTime(cur);
    q('.dur').textContent = d ? fmtTime(d) : '--:--';
    let bufEnd = 0;
    for (let i = 0; i < media.buffered.length; i++) {
      if (media.buffered.start(i) <= media.currentTime + 1) bufEnd = Math.max(bufEnd, media.buffered.end(i));
    }
    q('.buf').style.width = (d ? Math.min(100, (bufEnd / d) * 100) : 0) + '%';
  }

  function flash(name) {
    state.innerHTML = icon(name);
    state.hidden = false;
    clearTimeout(flash.timer);
    flash.timer = setTimeout(() => { state.hidden = true; }, 700);
  }

  function setSub(entry) {
    const old = media.querySelector('track');
    if (old) media.removeChild(old);
    if (subBlob) { URL.revokeObjectURL(subBlob); subBlob = null; }
    currentSub = entry;
    if (!entry) return;
    fetch(subUrl(opts.c, opts.dir + '/' + entry.name)).then((r) => {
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
      media.appendChild(tr);
      const tt = media.textTracks[media.textTracks.length - 1];
      if (tt) tt.mode = 'showing';
    }).catch((e) => toast(t('subtitles') + ': ' + e.message, true));
  }

  function load(i, fromStart) {
    if (curKey) savePos(curKey, media.currentTime, media.duration);
    index = i;
    const entry = playlist[index];
    const path = opts.dir + '/' + entry.name;
    curKey = opts.c + '|' + path;
    errBox.hidden = true;
    spinner.hidden = false;
    q('.title').textContent = entry.name;
    art.hidden = kind !== 'audio';
    art.querySelector('.an').textContent = entry.name;
    setSub(null);
    media.src = fileUrl(opts.c, path);
    const saved = loadPos()[curKey];
    const begin = () => {
      media.play().catch(() => {});
      if (kind === 'video') {
        const subs = subtitleCandidates(entry.name, opts.entries);
        if (subs.length && subs[0].name.toLowerCase().indexOf(stem(entry.name)) === 0) setSub(subs[0]);
      }
    };
    if (saved && !fromStart) {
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
    showOsd();
    updateBar();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(commitSeek, 700);
  }

  function togglePlay() {
    if (media.paused) { media.play().catch(() => {}); flash('play'); showOsd(); } else { media.pause(); flash('pause'); showOsd(true); }
  }

  async function trackMenu() {
    const items = [];
    if (kind === 'video') {
      const subs = subtitleCandidates(playlist[index].name, opts.entries);
      items.push({ id: 'sub:', label: t('subOff'), icon: 'sub', checked: !currentSub });
      subs.forEach((s, i) => items.push({ id: 'sub:' + i, label: s.name, icon: 'sub', checked: currentSub && currentSub.name === s.name }));
      const at = media.audioTracks;
      if (at && at.length > 1) {
        for (let i = 0; i < at.length; i++) {
          items.push({ id: 'aud:' + i, label: t('audioTrack') + ' ' + num(i + 1) + (at[i].language ? ' (' + at[i].language + ')' : '') + (at[i].label ? ' ' + at[i].label : ''), icon: 'audio', checked: at[i].enabled });
        }
      }
      const r = await menu(t('subtitles'), items);
      if (!r) return;
      if (r.indexOf('sub:') === 0) setSub(r === 'sub:' ? null : subs[+r.slice(4)]);
      if (r.indexOf('aud:') === 0) {
        const n = +r.slice(4);
        for (let i = 0; i < at.length; i++) at[i].enabled = i === n;
      }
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

  media.addEventListener('waiting', () => { spinner.hidden = false; });
  media.addEventListener('playing', () => { spinner.hidden = true; showOsd(); });
  media.addEventListener('canplay', () => { spinner.hidden = true; });
  media.addEventListener('timeupdate', updateBar);
  media.addEventListener('progress', updateBar);
  media.addEventListener('pause', () => showOsd(true));
  media.addEventListener('ended', () => {
    savePos(curKey, 0, 0);
    if (index + 1 < playlist.length && kind === 'audio') load(index + 1, true);
    else if (index + 1 < playlist.length && kind === 'video') load(index + 1, true);
    else close();
  });
  media.addEventListener('error', () => {
    spinner.hidden = true;
    const code = media.error ? media.error.code : 0;
    errBox.innerHTML = '<div class="big">' + esc(playlist[index].name) + '</div><div class="err">' + esc(t('playbackError')) + '</div><div>(' + code + ')</div>';
    errBox.hidden = false;
    showOsd(true);
  });
  el.addEventListener('click', togglePlay);

  const layer = {
    el,
    onKey(e) {
      if (isBack(e)) {
        if (pendingSeek !== null) { pendingSeek = null; seekToast.hidden = true; clearTimeout(seekTimer); updateBar(); return true; }
        close();
        return true;
      }
      switch (e.keyCode) {
        case K.OK:
          if (e.long) { trackMenu(); return true; }
          if (pendingSeek !== null) { clearTimeout(seekTimer); commitSeek(); return true; }
          togglePlay();
          return true;
        case K.PLAY: media.play().catch(() => {}); flash('play'); showOsd(); return true;
        case K.PAUSE: media.pause(); flash('pause'); return true;
        case K.PLAYPAUSE: togglePlay(); return true;
        case K.STOP: close(); return true;
        case K.RIGHT: seekRepeat++; seekBy(seekRepeat > 6 ? 60 : seekRepeat > 3 ? 30 : 10); return true;
        case K.LEFT: seekRepeat++; seekBy(-(seekRepeat > 6 ? 60 : seekRepeat > 3 ? 30 : 10)); return true;
        case K.FF: seekBy(60); return true;
        case K.RW: seekBy(-60); return true;
        case K.UP: trackMenu(); return true;
        case K.DOWN: case K.INFO: showOsd(); return true;
        case K.CH_UP: case K.BLUE: if (index + 1 < playlist.length) load(index + 1, false); return true;
        case K.CH_DOWN: case K.YELLOW: if (index > 0) load(index - 1, false); return true;
        default: return false;
      }
    },
  };
  // Key repeat ends -> reset acceleration.
  const onUp = (e) => { if (e.keyCode === K.LEFT || e.keyCode === K.RIGHT) seekRepeat = 0; };
  document.addEventListener('keyup', onUp);
  layer.onClose = () => document.removeEventListener('keyup', onUp);

  push(layer);
  load(index, opts.fromStart);
}
