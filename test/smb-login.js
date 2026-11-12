'use strict';
// Diagnose SMB login problems without exposing the password:
//   node test/smb-login.js <host> <user> [port]
// Prompts for the password (hidden), tries several NTLM variants, prints which work.
const readline = require('readline');
const Connection = require('../src/smb/connection');

const [host, user, port] = process.argv.slice(2);
if (!host || !user) { console.log('usage: node test/smb-login.js <host> <user> [port]'); process.exit(1); }

function askHidden(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.indexOf(q) === 0) rl.output.write(q); };
    rl.question(q, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

const VARIANTS = [
  ['MIC + mechListMIC (default)', {}],
  ['MIC only', { mechListMic: false }],
  ['no MIC', { mic: false }],
  ['server domain', { domain: 'server' }],
  ['domain WORKGROUP', { domain: 'WORKGROUP' }],
  ['no key exchange', { noKeyExch: true }],
];

(async () => {
  const password = await askHidden('Password for ' + user + '@' + host + ': ');
  for (const [name, variant] of VARIANTS) {
    const c = new Connection({ host, port: +port || 445 });
    let line;
    try {
      await c.open();
      await c.negotiate();
      const info = await c.login({ user, password, variant });
      line = 'OK    ' + name + '  (dialect 0x' + c.dialect.toString(16) + (info.guest ? ', GUEST' : '') + ')';
    } catch (e) {
      line = 'fail  ' + name + '  ' + e.code + ' ' + e.message + (e.status ? ' 0x' + (e.status >>> 0).toString(16) : '');
    }
    if (c.ntlmInfo && name === VARIANTS[0][0]) console.log('server:', JSON.stringify(c.ntlmInfo), 'dialect 0x' + (c.dialect || 0).toString(16));
    console.log(line);
    c.close();
  }
  process.exit(0);
})();
