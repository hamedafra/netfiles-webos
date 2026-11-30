import { applyDocLang, t } from './i18n';
import { toast } from './ui';
import { start, api } from './api';
import { startBrowser, showFatal } from './browser';
import { initVault, loadConns } from './vault';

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
let conns = [], failed = [];
start()
  .then(() => initVault())
  .then(() => loadConns())
  .then((r) => { conns = r.conns; failed = r.failed || []; return api.setConnections(conns); })
  .then(() => {
    startBrowser(conns);
    if (failed.length) toast(t('vaultFailed', { n: failed.length }), true);
  })
  .catch((e) => {
    startBrowser();
    showFatal(t('serviceError', { e: e.message }));
  });
