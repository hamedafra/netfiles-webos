// Starts the built service (dist/service) the way webOS does and sends the
// app's start-up requests. Run it with the TV's Node to test the old builds:
//   node tools/build.js --no-ipk
//   <node v0.12.2>/bin/node test/legacy-service.js dist/service     (webOS 4)
// http is loaded before the service on purpose: webOS's service runner also
// loads net first, which once broke every socket on Node 0.12.
var Module = require('module');
var path = require('path');
var http = require('http');
var handlers = {};
var origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent) {
  if (req === 'webos-service') return 'webos-service';
  return origResolve.apply(this, arguments);
};
require.cache['webos-service'] = { id: 'webos-service', filename: 'webos-service', loaded: true, exports: function Service(name) {
  this.name = name;
  this.register = function (m, fn) { handlers[m] = fn; return { on: function () {} }; };
} };
process.on('uncaughtException', function (e) { console.log('UNCAUGHT', e && e.stack || e); process.exit(2); });

console.log('loading');
require(path.resolve(process.argv[2], 'legacy.js'));
console.log('loaded, handlers:', Object.keys(handlers).join(','));
setTimeout(function () { console.log('no start reply after 10 s'); process.exit(4); }, 10000);
handlers.start({ respond: function (r) {
  console.log('start ->', JSON.stringify(r).replace(/"token":"[^"]+"/, '"token":"…"'));
  if (!r.returnValue) process.exit(1);
  var steps = [
    ['GET', '/api/ping'],
    ['POST', '/api/vault/init', { key: Buffer.alloc(32, 7).toString('base64'), device: 'test-device' }],
    ['POST', '/api/vault/open', { conns: [] }],
    ['POST', '/api/connections', { connections: [] }],
    ['GET', '/api/caps'],
    ['GET', '/api/jobs'],
    ['GET', '/api/discover'],
  ];
  (function next(i) {
    if (i >= steps.length) { console.log('all requests answered'); process.exit(0); }
    var s = steps[i];
    var body = s[2] ? JSON.stringify(s[2]) : null;
    var req = http.request({ host: '127.0.0.1', port: r.port, method: s[0], path: s[1], headers: { 'X-Token': r.token, 'Content-Type': 'application/json' } }, function (res) {
      var d = '';
      res.on('data', function (c) { d += c; });
      res.on('end', function () { console.log(s[0], s[1], res.statusCode, d.slice(0, 160)); next(i + 1); });
    });
    req.on('error', function (e) { console.log(s[0], s[1], 'REQUEST FAILED', e.code || e.message); process.exit(3); });
    if (body) req.write(body);
    req.end();
  })(0);
} });
