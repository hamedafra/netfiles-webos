'use strict';
// Builds the service for webOS 4.x (Node 0.12): esbuild bundle -> Babel to ES5
// (+ core-js for missing built-ins) -> esbuild to inline core-js -> Babel again
// for esbuild's own helpers -> must parse as ES5 (acorn) or the build fails.
// SFTP (ssh2) and MEGA (megajs) cannot run on Node 0.12 and are left out.
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const babel = require('@babel/core');
const acorn = require('acorn');

const root = path.join(__dirname, '..');

const STUB = path.join(root, 'src/legacy-stub.js');

function toEs5(code, file, polyfills) {
  return babel.transformSync(code, {
    filename: file,
    babelrc: false,
    configFile: false,
    sourceType: 'script',
    compact: false,
    targets: { node: '0.12' },
    presets: [[require.resolve('@babel/preset-env'), { modules: false }]],
    plugins: polyfills ? [[require.resolve('babel-plugin-polyfill-corejs3'), { method: 'usage-global', version: require('core-js/package.json').version }]] : [],
  }).code;
}

// entry: a file that requires the service; out: the ES5 bundle path.
function buildLegacy(entry, out, external) {
  const tmp = out.replace(/\.js$/, '') + '.tmp.js';
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['es2019'],
    external: external || [],
    alias: { ssh2: STUB, megajs: STUB },
    outfile: tmp,
    logLevel: 'warning',
    define: { 'process.env.NF_LEGACY': '"1"' },
  });
  // core-js 'usage' adds require("core-js/modules/...") for what the code uses
  const es5 = toEs5(fs.readFileSync(tmp, 'utf8'), tmp, true);
  fs.writeFileSync(tmp, "require(" + JSON.stringify(path.join(root, 'src/legacy-prelude.js')) + ");\n" + es5);
  esbuild.buildSync({
    entryPoints: [tmp],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['es2019'],
    external: external || [],
    nodePaths: [path.join(root, 'node_modules')],
    outfile: out,
    allowOverwrite: true,
    logLevel: 'warning',
  });
  fs.unlinkSync(tmp);
  const final = toEs5(fs.readFileSync(out, 'utf8'), out, false);
  fs.writeFileSync(out, final);
  try {
    acorn.parse(final, { ecmaVersion: 5, sourceType: 'script' });
  } catch (e) {
    const line = final.split('\n')[e.loc.line - 1] || '';
    throw new Error('legacy build is not ES5 at ' + e.loc.line + ':' + e.loc.column + ': ' + line.slice(Math.max(0, e.loc.column - 60), e.loc.column + 60));
  }
  return final.length;
}

module.exports = { buildLegacy };

if (require.main === module) {
  const [entry, out] = process.argv.slice(2);
  console.log('legacy bundle', buildLegacy(path.resolve(entry), path.resolve(out), ['webos-service']), 'bytes');
}
