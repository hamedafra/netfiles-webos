'use strict';
// Wake-on-LAN: magic packets (6 x 0xFF + 16 x MAC) to UDP port 9 and 7 on every
// IPv4 broadcast address of the TV, the limited broadcast and the host itself;
// and MAC lookup from the TV's ARP table so the user rarely has to type one.
const dgram = require('dgram');
const dns = require('dns');
const fs = require('fs');
const os = require('os');

function parseMac(mac) {
  const hex = String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length !== 12) throw Object.assign(new Error('Invalid MAC address'), { code: 'EINVAL' });
  return Buffer.from(hex, 'hex');
}

function broadcasts() {
  const out = new Set(['255.255.255.255']);
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b & m[i]) | (~m[i] & 255)).join('.'));
    }
  }
  return Array.from(out);
}

function lookup(host) {
  return new Promise((resolve) => {
    if (!host) return resolve(null);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return resolve(host);
    dns.lookup(host, { family: 4 }, (err, addr) => resolve(err ? null : addr));
  });
}

function packet(mac) {
  const m = parseMac(mac);
  const pkt = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) m.copy(pkt, 6 + i * 6);
  return pkt;
}

async function wake(mac, host) {
  const pkt = packet(mac);
  const targets = broadcasts();
  const ip = await lookup(host);
  if (ip) targets.push(ip);
  const sock = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => { sock.once('error', reject); sock.bind(0, () => { sock.setBroadcast(true); resolve(); }); });
  let sent = 0;
  const send = (addr, port) => new Promise((resolve) => sock.send(pkt, 0, pkt.length, port, addr, (err) => { if (!err) sent++; resolve(); }));
  for (let round = 0; round < 3; round++) {
    for (const a of targets) { await send(a, 9); await send(a, 7); }
  }
  sock.close();
  if (!sent) throw Object.assign(new Error('Could not send the wake-up packet'), { code: 'EIO' });
  return { sent, targets };
}

// MAC address of a host the TV has talked to recently (from /proc/net/arp).
async function arp(host) {
  const ip = await lookup(host);
  if (!ip) return null;
  let text = '';
  try { text = fs.readFileSync('/proc/net/arp', 'utf8'); } catch (e) { return null; }
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[0] === ip && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(f[3] || '') && f[3] !== '00:00:00:00:00:00') return f[3].toLowerCase();
  }
  return null;
}

module.exports = { wake, arp, parseMac, packet };
