// Photo slideshow viewer and plain-text viewer.
import { api, fileUrl } from './api';
import { t, num, errText } from './i18n';
import { kindOf } from './icons';
import { K, push, pop, h, esc, isBack } from './ui';

export function openPhotos(opts) {
  const list = opts.entries.filter((e) => kindOf(e) === 'image');
  let index = Math.max(0, list.findIndex((e) => e.name === opts.entry.name));
  const el = h('<div class="viewer"><img alt=""><div class="center"><div class="spinner"></div></div><div class="cap"><span></span><span></span></div></div>');
  const img = el.querySelector('img');
  const spin = el.querySelector('.center');
  const cap = el.querySelector('.cap');
  let capTimer = null, slideTimer = null, preload = null;

  function caption() {
    cap.firstChild.textContent = list[index].name;
    cap.lastChild.textContent = num(index + 1) + ' / ' + num(list.length) + (slideTimer ? '  ▶' : '');
    cap.classList.remove('hide');
    clearTimeout(capTimer);
    capTimer = setTimeout(() => cap.classList.add('hide'), 3000);
  }

  function show(i) {
    index = (i + list.length) % list.length;
    spin.hidden = false;
    spin.innerHTML = '<div class="spinner"></div>';
    img.style.opacity = '0.3';
    const src = fileUrl(opts.c, opts.dir + '/' + list[index].name);
    img.onload = () => {
      spin.hidden = true;
      img.style.opacity = '1';
      const next = list[(index + 1) % list.length];
      if (next && list.length > 1) { preload = new Image(); preload.src = fileUrl(opts.c, opts.dir + '/' + next.name); }
    };
    img.onerror = () => {
      spin.innerHTML = '<div class="err">' + esc(list[index].name) + '</div>';
      spin.hidden = false;
    };
    img.src = src;
    caption();
  }

  function slideshow(on) {
    clearInterval(slideTimer);
    slideTimer = on ? setInterval(() => show(index + 1), 5000) : null;
    caption();
  }

  const layer = {
    el,
    onKey(e) {
      if (isBack(e) || e.keyCode === K.STOP) { close(); return true; }
      if (e.keyCode === K.RIGHT || e.keyCode === K.LEFT) {
        // Photos follow the physical direction regardless of UI language.
        show(index + (e.keyCode === K.RIGHT ? 1 : -1));
        if (slideTimer) slideshow(true);
        return true;
      }
      if (e.keyCode === K.OK || e.keyCode === K.PLAY || e.keyCode === K.PLAYPAUSE || e.keyCode === K.PAUSE) {
        if (!e.long) slideshow(!slideTimer);
        return true;
      }
      if (e.keyCode === K.UP || e.keyCode === K.DOWN || e.keyCode === K.INFO) { caption(); return true; }
      return true;
    },
  };
  function close() {
    clearInterval(slideTimer);
    clearTimeout(capTimer);
    img.removeAttribute('src');
    pop(layer);
  }
  el.addEventListener('click', (ev) => show(index + (ev.clientX > 960 ? 1 : -1)));
  push(layer);
  show(index);
}

export function openText(opts) {
  const el = h('<div class="viewer"><div class="textview"><h2></h2><pre></pre></div></div>');
  el.querySelector('h2').textContent = opts.entry.name;
  const pre = el.querySelector('pre');
  const box = el.querySelector('.textview');
  pre.textContent = t('loading');
  api.text(opts.c, opts.dir + '/' + opts.entry.name).then((r) => { pre.textContent = r.text; }, (e) => { pre.textContent = errText(e); });
  const layer = {
    el,
    onKey(e) {
      if (isBack(e)) { pop(layer); return true; }
      if (e.keyCode === K.DOWN) box.scrollTop += 120;
      if (e.keyCode === K.UP) box.scrollTop -= 120;
      if (e.keyCode === K.CH_DOWN || e.keyCode === K.RIGHT) box.scrollTop += 800;
      if (e.keyCode === K.CH_UP || e.keyCode === K.LEFT) box.scrollTop -= 800;
      return true;
    },
  };
  box.addEventListener('wheel', (ev) => { box.scrollTop += ev.deltaY; });
  push(layer);
}
