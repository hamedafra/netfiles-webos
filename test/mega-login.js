'use strict';
// Live test of the MEGA backend against your own account, without putting the
// password on the command line:
//   node test/mega-login.js [email] [--readonly]
// Prompts for the email (if not given), the password (hidden) and the two-step
// code (only if the account has it), logs in once, creates a temporary folder
// /nf-test-<time> in the Cloud Drive and runs test/backend-contract.js inside it.
// Everything the test creates ends up in the MEGA Rubbish Bin (nothing is
// deleted permanently); empty it in MEGA afterwards if you like.
const path = require('path');
const readline = require('readline');
const MegaBackend = require('../src/server/backends/mega');

// One readline interface for every prompt; lines are queued so piped input
// works too. Hidden prompts echo nothing but the question itself.
let rl = null;
let muted = null;
const lines = [];
let waiting = null;
function ask(q, hidden) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (s) => { if (muted === null) write(s); else if (s.indexOf(muted) === 0) write(muted); };
    rl.on('line', (l) => { if (waiting) { const w = waiting; waiting = null; w(l); } else lines.push(l); });
    rl.on('close', () => { if (waiting) { const w = waiting; waiting = null; w(''); } });
  }
  return new Promise((resolve) => {
    const done = (a) => {
      if (hidden) process.stdout.write('\n');
      muted = null;
      resolve(a);
    };
    muted = null;
    rl.setPrompt(q); // readline redraws "prompt + typed text" on edits: keep the prompt, hide the text
    rl.prompt();
    muted = hidden ? q : null;
    if (lines.length) done(lines.shift());
    else waiting = done;
  });
}

(async () => {
  const args = process.argv.slice(2);
  const readonly = args.indexOf('--readonly') >= 0;
  let email = args.find((a) => a.indexOf('--') !== 0);
  if (!email) email = (await ask('MEGA email: ')).trim();
  const password = await ask('Password for ' + email + ': ', true);
  const code = (await ask('Two-step code (Enter if not enabled): ')).replace(/\s+/g, '');
  const cfg = { type: 'mega', email, password };
  if (code) cfg.code = code;
  rl.close();

  const setup = new MegaBackend(Object.assign({}, cfg));
  let info;
  try {
    info = await setup.test();
  } catch (e) {
    console.log('login failed: ' + e.code + ' ' + e.message);
    process.exit(1);
  }
  console.log('logged in as ' + info.account + (info.name ? ' (' + info.name + ')' : ''));

  // A two-step code works only once: let the contract's instances reuse this
  // session instead of logging in again (a wrong password still goes to MEGA).
  const shared = setup.storage;
  const realLogin = MegaBackend.prototype._login;
  MegaBackend.prototype._login = function () {
    if (this.cfg.email === cfg.email && this.cfg.password === cfg.password) return Promise.resolve(shared);
    return realLogin.call(this);
  };

  let tmp = null;
  if (!readonly) {
    tmp = '/nf-test-' + Date.now();
    await setup.mkdir(tmp);
    console.log('temporary folder: ' + tmp);
  }

  // The contract script ends with process.exit(): clean up first.
  const realExit = process.exit;
  let exiting = false;
  process.exit = (status) => {
    if (exiting) return;
    exiting = true;
    const done = () => realExit.call(process, status);
    if (!tmp) return done();
    setup.remove(tmp).then(
      () => { console.log('moved ' + tmp + ' to the MEGA Rubbish Bin'); done(); },
      (e) => { console.log('could not remove ' + tmp + ': ' + e.code + ' ' + e.message); done(); },
    );
  };

  // Run the shared contract in this process (the password never appears in argv).
  process.argv = [process.argv[0], path.join(__dirname, 'backend-contract.js'), JSON.stringify(cfg)];
  if (readonly) process.argv.push('--readonly');
  else process.argv.push('--dir=' + tmp);
  require('./backend-contract.js');
})().catch((e) => {
  console.error('CRASH', e && e.stack, e && e.code);
  process.exit(2);
});
