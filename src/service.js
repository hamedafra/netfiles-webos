'use strict';
// webOS JS service entry: starts the local HTTP server and stays alive while
// the app holds a keepAlive subscription.
require('./compat');
const Service = require('webos-service');
const app = require('./server/app');

const PORT = 7791;
const service = new Service('com.hamedafra.netfiles.service');
let started = null;

function start() {
  if (!started) {
    const a = app.create();
    started = a.listen(PORT, '127.0.0.1').then((port) => ({ port, token: a.token }));
    started.catch(() => { started = null; });
  }
  return started;
}

service.register('start', (msg) => {
  start().then(
    (s) => msg.respond({ returnValue: true, port: s.port, token: s.token }),
    (e) => msg.respond({ returnValue: false, errorText: String(e && e.message) })
  );
});

const keep = service.register('keepAlive', (msg) => {
  msg.respond({ returnValue: true, subscribed: !!msg.isSubscription });
});
keep.on('cancel', () => {});
