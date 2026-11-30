import { applyDocLang, t } from './i18n';
import { start, api } from './api';
import { startBrowser, showFatal } from './browser';

// Flex `gap` arrived in Chromium 84; older TVs (webOS 4-6) get margin fallbacks (tools/legacy-css.js).
(function () {
  const d = document.createElement('div');
  d.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute;visibility:hidden';
  d.appendChild(document.createElement('div'));
  d.appendChild(document.createElement('div'));
  document.body.appendChild(d);
  if (d.scrollHeight !== 1) document.documentElement.className += ' no-flexgap';
  document.body.removeChild(d);
})();
applyDocLang();
start()
  .then(() => {
    let conns = [];
    try { conns = JSON.parse(localStorage.getItem('nf.conns') || '[]'); } catch (e) { /* ignore */ }
    return api.setConnections(conns);
  })
  .then(() => startBrowser())
  .catch((e) => {
    startBrowser();
    showFatal(t('serviceError', { e: e.message }));
  });
