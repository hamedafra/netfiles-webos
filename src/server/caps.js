'use strict';
// What this TV's Node.js can run. webOS 4 has Node 0.12 (the legacy build),
// webOS 5/6 Node 8.12, webOS 22/23 Node 12, webOS 24/25 Node 16, webOS 26 Node 20.
const v = process.versions.node.split('.').map(Number);
function atLeast(a, b, c) { return v[0] !== a ? v[0] > a : v[1] !== b ? v[1] > b : v[2] >= (c || 0); }

// type -> the oldest webOS that can use it (for the message)
const NEEDS = {};
if (!atLeast(10, 16)) NEEDS.sftp = 'webOS 22'; // ssh2
if (!atLeast(4, 0)) {
  // Node 0.12: old TLS root certificates and no WHATWG URL; cloud libraries need more
  ['gdrive', 'onedrive', 'dropbox', 'mega'].forEach((t) => { NEEDS[t] = 'webOS 5'; });
}

module.exports = { node: process.version, needs: NEEDS };
