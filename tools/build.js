'use strict';
// Builds dist/app (web app) and dist/service (JS service), then the IPK.
//   node tools/build.js          -> dist/ + com.hamedafra.netfiles_<ver>_all.ipk
//   node tools/build.js --no-ipk -> dist/ only (for the desktop dev server)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const appinfo = JSON.parse(fs.readFileSync(path.join(root, 'app/appinfo.json'), 'utf8'));
const version = appinfo.version;
const SERVICE_ID = appinfo.id + '.service';

function rm(p) { fs.rmSync(p, { recursive: true, force: true }); }
function cp(from, to) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); }

// Keep one version number everywhere.
fs.writeFileSync(path.join(root, 'src/version.js'), "'use strict';\nmodule.exports = '" + version + "';\n");

rm(dist);
const appOut = path.join(dist, 'app');
const svcOut = path.join(dist, 'service');

esbuild.buildSync({
  entryPoints: [path.join(root, 'app/src/main.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome53'],
  define: { __VERSION__: JSON.stringify(version) },
  outfile: path.join(appOut, 'app.js'),
  logLevel: 'warning',
});
for (const f of ['index.html', 'style.css', 'icon.png', 'largeIcon.png', 'appinfo.json']) cp(path.join(root, 'app', f), path.join(appOut, f));
// Fallback CSS for older TV browsers (webOS 4-6), applied only where needed.
fs.appendFileSync(path.join(appOut, 'style.css'), require('./legacy-css').generate(fs.readFileSync(path.join(root, 'app/style.css'), 'utf8')));
// The TV's home screen caches launcher icons by file path for as long as the
// system UI runs, so each version ships its icons under a new name.
{
  const info = JSON.parse(fs.readFileSync(path.join(appOut, 'appinfo.json'), 'utf8'));
  for (const k of ['icon', 'largeIcon']) {
    const named = k + '-' + version + '.png';
    cp(path.join(root, 'app', info[k]), path.join(appOut, named));
    info[k] = named;
  }
  fs.writeFileSync(path.join(appOut, 'appinfo.json'), JSON.stringify(info, null, 2) + '\n');
}
cp(path.join(root, 'node_modules/vazirmatn/fonts/webfonts/Vazirmatn[wght].woff2'), path.join(appOut, 'fonts/Vazirmatn.woff2'));
cp(path.join(root, 'node_modules/vazirmatn/OFL.txt'), path.join(appOut, 'fonts/OFL.txt'));

esbuild.buildSync({
  entryPoints: [path.join(root, 'src/service.js')],
  bundle: true,
  minify: false,
  platform: 'node',
  target: ['node8'],
  external: ['webos-service', 'cpu-features', '*.node'],
  outfile: path.join(svcOut, 'modern.js'),
  logLevel: 'warning',
});
// webOS 4.x runs Node 0.12: a separate ES5 build (tools/build-legacy.js), and a
// tiny ES5 loader that picks the build for the TV's Node version.
require('./build-legacy').buildLegacy(path.join(root, 'src/service.js'), path.join(svcOut, 'legacy.js'), ['webos-service']);
fs.writeFileSync(path.join(svcOut, 'index.js'), [
  "'use strict';",
  '// Netfiles service loader: Node >= 8 (webOS 5 and newer) gets modern.js,',
  '// Node 0.12 (webOS 4.x) gets the ES5 build legacy.js.',
  "var major = parseInt(String(process.versions.node).split('.')[0], 10);",
  "module.exports = require(major >= 8 ? './modern.js' : './legacy.js');",
  '',
].join('\n'));
fs.writeFileSync(path.join(svcOut, 'package.json'), JSON.stringify({ name: SERVICE_ID, version, main: 'index.js', private: true, license: 'MIT' }, null, 2));
fs.writeFileSync(path.join(svcOut, 'services.json'), JSON.stringify({
  id: SERVICE_ID,
  description: 'Netfiles network file service',
  services: [{
    name: SERVICE_ID,
    description: 'SMB client and local streaming server',
    commands: [
      { name: 'start', description: 'start the local HTTP server' },
      { name: 'keepAlive', description: 'subscription that keeps the service running' },
    ],
  }],
}, null, 2));

console.log('built dist/ (version ' + version + ')');
if (process.argv.indexOf('--no-ipk') < 0) {
  const ares = path.join(root, 'node_modules/.bin/ares-package');
  execFileSync(ares, ['--no-minify', '-o', root, appOut, svcOut], { stdio: 'inherit' });
}
