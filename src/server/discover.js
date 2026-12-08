'use strict';
// Finds SMB servers on the local /24: TCP probe on 445, then NetBIOS node
// status (UDP 137) and mDNS reverse lookups for a friendly name.
const net = require('net');
const os = require('os');
const dgram = require('dgram');

function localNets() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !/^169\.254\./.test(a.address)) out.push(a.address);
    }
  }
  return out;
}

function probe(host, port, timeout) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeout, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

function nbstat(host, timeout) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const q = Buffer.alloc(50);
    q.writeUInt16BE(Math.floor(Math.random() * 65535), 0);
    q.writeUInt16BE(1, 4);
    q[12] = 0x20;
    const name = Buffer.alloc(16);
    name[0] = 0x2a; // '*'
    for (let i = 0; i < 16; i++) {
      q[13 + i * 2] = 0x41 + (name[i] >> 4);
      q[14 + i * 2] = 0x41 + (name[i] & 0xf);
    }
    q.writeUInt16BE(0x21, 46);
    q.writeUInt16BE(1, 48);
    let finished = false;
    const finish = (v) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { sock.close(); } catch (e) { /* closed */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeout);
    sock.on('error', () => finish(null));
    sock.on('message', (m) => {
      try {
        const count = m[56];
        for (let i = 0; i < count; i++) {
          const o = 57 + i * 18;
          const flags = m.readUInt16BE(o + 16);
          const suffix = m[o + 15];
          if (suffix === 0x20 || (suffix === 0 && !(flags & 0x8000))) {
            return finish(m.slice(o, o + 15).toString('latin1').trim());
          }
        }
      } catch (e) { /* malformed */ }
      finish(null);
    });
    // Long form: Node 0.12 (webOS 4) has no send(buf, port, host).
    sock.send(q, 0, q.length, 137, host, () => {});
  });
}

// Reverse mDNS (PTR x.x.x.x.in-addr.arpa) sent as a unicast-response query.
function mdnsName(host, timeout) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const labels = host.split('.').reverse().concat(['in-addr', 'arpa']);
    const parts = [Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])];
    for (const l of labels) parts.push(Buffer.from([l.length]), Buffer.from(l));
    parts.push(Buffer.from([0, 0, 12, 0x80, 1])); // PTR, QU bit
    const q = Buffer.concat(parts);
    let finished = false;
    const finish = (v) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { sock.close(); } catch (e) { /* closed */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeout);
    sock.on('error', () => finish(null));
    sock.on('message', (m) => {
      // Take the last label sequence in the answer as the host name.
      const s = m.toString('latin1');
      const match = /([\x01-\x3f])([A-Za-z0-9-]{1,63})\x05local/.exec(s);
      finish(match ? match[2] : null);
    });
    sock.send(q, 0, q.length, 5353, host, () => {});
  });
}

async function discover(opts) {
  opts = opts || {};
  const timeout = opts.timeout || 600;
  const found = new Map();
  const tasks = [];
  const own = localNets();
  for (const ip of own) {
    const base = ip.split('.').slice(0, 3).join('.');
    for (let i = 1; i < 255; i++) {
      const host = base + '.' + i;
      if (own.indexOf(host) < 0 && tasks.indexOf(host) < 0) tasks.push(host);
    }
  }
  let idx = 0;
  const worker = async () => {
    while (idx < tasks.length) {
      const host = tasks[idx++];
      if (await probe(host, 445, timeout)) found.set(host, { host, name: null });
    }
  };
  await Promise.all(Array.from({ length: 64 }, worker));
  await Promise.all(Array.from(found.values()).map(async (h) => {
    h.name = (await nbstat(h.host, 800)) || (await mdnsName(h.host, 800));
  }));
  return Array.from(found.values()).sort((a, b) => {
    const pa = a.host.split('.').map(Number), pb = b.host.split('.').map(Number);
    return pa[3] - pb[3];
  });
}

module.exports = { discover, localNets };
