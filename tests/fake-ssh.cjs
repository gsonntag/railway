#!/usr/bin/env node
// A stand-in for the system ssh, put first on PATH by tests. It records its arguments and
// runs the requested remote command locally with `sh -c`, as sshd would, in a temporary
// home folder per host alias: $RAILYARD_FAKE_SSH_ROOT/hosts/<alias>/home.
//
// The alias prefix picks a host's behaviour:
//   unreachable*  could not resolve the host      refused*   key not accepted
//   hostkey*      unknown host key (H4: a fake ED25519 key, checked against known_hosts)
//                                                 nonode*    no Node.js on PATH
//   oldnode*      Node.js 20 on PATH, nothing else nopi*      no Pi on PATH
//   oldpi*        Pi 1.8.0                        nosignin*  Pi not signed in
//   linger*       logind KillUserProcesses=yes and no linger; enable-linger does nothing
//   lingerfix*    the same, and "loginctl enable-linger" (no sudo) turns linger on
//   linger-refused* the same, and "loginctl enable-linger" is refused (Access denied)
// Host keys (H4). The host's key is checked against the known_hosts file ssh would use:
// -o UserKnownHostsFile, else the -F config's UserKnownHostsFile, else
// $RAILYARD_FAKE_SSH_ROOT/known_hosts. StrictHostKeyChecking=accept-new adds an unknown key (Railyard no longer asks it to)
// there, as ssh does; -v prints "Server host key:"; -G prints the config; run as ssh-keyscan
// (a copy named so) it prints the host's key.
//   hostkey-new*  a key this computer doesn't know yet
//   hostkey-changed* this computer knew another key for the host: the first connection seeds
//                 the default known_hosts with that old key (once)
//   A file $RAILYARD_FAKE_SSH_ROOT/rekey-<name> gives the host yet another key (a key
//   replaced between ssh-keyscan and the accept).
//   hostkey-swap* an attacker in the middle: ssh-keyscan and the first
//                 $RAILYARD_FAKE_SSH_SWAP_AFTER ssh connections (default 1) get the host's key,
//                 every later connection gets the attacker's
//   Hashed known_hosts entries (|1|salt|hash) are matched as ssh does, and ssh -G prints
//   "hashknownhosts yes" when RAILYARD_FAKE_SSH_HASH_KNOWN_HOSTS=1.
//   insecure*     ~/.railyard/relay exists and others can read it (mode 0755)
//   nvmnode*      the `dev` case: a Node.js v18 first on PATH, nvm's v20.11.0 and v22.22.2 and
//                 fnm's v22.14.0 in the home folder
// Hosts without any Node.js (Pi there is a standalone stand-in that doesn't need one on PATH):
//   nonode*       downloads with curl            nodl*      no curl or wget
//   noinet*       curl fails (no internet)       nospace*   10 MB free in the home folder
//   nonode-slow*  curl takes 3 s more and logs start/end to $RAILYARD_FAKE_SSH_ROOT/curl-<name>.log
// Pi (H3). Railyard's own Pi installs from RAILYARD_TEST_PI_DIST (tests/ssh-helpers.cjs makePiDist):
//   oldpi-npm*    the `dev` case with Pi 1.0.4 installed by npm: v18 first on PATH, nvm's
//                 v22.22.2 with the npm global Pi (and an npm) in its prefix, not on PATH
//   oldpi-managed* Pi 1.5.0 from Pi's installer (~/.pi/agent/bin/pi, ~/.pi/agent/install)
//   oldpi*        (any other) Pi 1.8.0 installed another way, a plain file on PATH
//   farpi-<where>* a supported Pi 1.9.5 only in one search location, where is one of
//                 nvm fnm volta asdf mise local npmglobal bun railyard
//   brewnode*     no Pi, and Node.js only from Homebrew (in the host's own /opt/homebrew, see
//                 hideShared below): bin/node -> ../Cellar/node/<v>/bin/node, a real Node.js
//                 binary there (so process.execPath is in the Cellar), Cellar/node/<v>/bin/npm ->
//                 /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js, bin/npm ->
//                 ../lib/node_modules/npm/bin/npm-cli.js, and no Cellar/node/<v>/lib/node_modules
// The user's shell (H6, "Pi's environment"). Every host's SHELL is its bash, as sshd would set it.
// These hosts have an Ubuntu-style ~/.profile that reads ~/.bashrc:
//   shellenv*     the `dev` case: ~/.bashrc exports AZURE_OPENAI_BASE_URL and a key only below
//                 its "not interactive → return" guard, and Pi there fails every prompt with
//                 Azure's "base URL is required" without it (RAILYARD_FAKE_REQUIRE_ENV)
//   shellnoise*   the same, and ~/.bashrc prints noise (with a fake marker) before and after
//   shellhang*    ~/.bashrc prints noise and then hangs
//   shellfail*    ~/.bashrc exits with status 3
// H6 explain-only cases:
//   foreign-owner* ~/.railyard and ~/.railyard/relay belong to "another user" (its id -u says 4242)
//   nonode-foreign* no Node.js, and id -u says 4242, so the folders Railyard would install
//                 Node.js in look like another user's
//   relaystuck*   the relay daemon can't start: ~/.railyard/relay/relay.sock is a folder
//   nopi-nospace* Node.js but no Pi, and 10 MB free     nonode-riscv*  a riscv64 CPU, no Node.js
//   *-linkhome*   (with any prefix above) $HOME is a symlink to the real folder <host>/disk2/home
//   darwin*       a macOS host (uname -s says Darwin, BSD `script` refuses a pipe): terminals
//                 need the node-pty Railyard uploads with the relay there
// Sign-in (H5):
//   password-only* refuses keys ("Permission denied (publickey,password)") until ssh-copy-id
//                 has added one: then ~/.ssh/authorized_keys exists in its home and it connects
//   twofactor*    asks for a code after the key ("Permission denied (keyboard-interactive)")
// Run as ssh-copy-id (a copy named so), it asks for the host's password on the terminal
// without echo; the right one ($RAILYARD_FAKE_SSH_PASSWORD, default "secret") adds a key to
// the host's ~/.ssh/authorized_keys. Run as ssh-add, "-l" exits 0 (keys), 1 (an empty agent)
// or 2 (no agent) for RAILYARD_FAKE_SSH_AGENT=keys|empty|none (default none). ssh -G names
// the identity file $RAILYARD_FAKE_SSH_ROOT/keys/id_ed25519.
// RAILYARD_FAKE_SSH_DOWN=<name,...> makes those hosts unreachable, as does a file $RAILYARD_FAKE_SSH_ROOT/down-<name> while it exists. RAILYARD_FAKE_SSH_CORRUPT=1 damages uploads (=pty: only node-pty's); RAILYARD_FAKE_SSH_STDIN_LOG=1 records stdin. RAILYARD_FAKE_SSH_PI is the Pi to install.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');

const args = process.argv.slice(2);
const root = process.env.RAILYARD_FAKE_SSH_ROOT;
if (!root) { process.stderr.write('fake ssh: RAILYARD_FAKE_SSH_ROOT is not set\n'); process.exit(255); }
const program = require('node:path').basename(process.argv[1]);
const keyscan = program === 'ssh-keyscan';
const logName = { 'ssh-keyscan': 'ssh-keyscan-args.log', 'ssh-copy-id': 'ssh-copy-id-args.log', 'ssh-add': 'ssh-add-args.log' }[program] ?? 'ssh-args.log';
fs.appendFileSync(join(root, logName), `${JSON.stringify({ pid: process.pid, args, envNames: Object.keys(process.env).sort() })}\n`);
const homeOf = (host) => join(root, 'hosts', host.replace(/^[^@]*@/u, '').replace(/[^\w.-]/gu, '_'), 'home');

if (program === 'ssh-add') {
  const agent = process.env.RAILYARD_FAKE_SSH_AGENT ?? 'none';
  if (agent === 'none') { process.stderr.write('Could not open a connection to your authentication agent.\n'); process.exit(2); }
  if (agent === 'empty' && args.includes('-l')) { process.stdout.write('The agent has no identities.\n'); process.exit(1); }
  if (args.includes('-l')) { process.stdout.write('256 SHA256:fake me@here (ED25519)\n'); process.exit(0); }
  process.stdout.write('Identity added: fake\n');
  process.exit(0);
}

if (program === 'ssh-copy-id') {
  // ssh-copy-id [-f] [-n] [-s] [-x] [-i file] [-p port] [-F config] [-t path] [-o option] [user@]host
  const withValue = new Set(['-i', '-p', '-F', '-t', '-o']);
  let target = null;
  for (let i = 0; i < args.length; i++) {
    if (withValue.has(args[i])) { i++; continue; }
    if (!args[i].startsWith('-')) target = args[i];
  }
  if (!target) { process.stderr.write('Usage: ssh-copy-id [user@]hostname\n'); process.exit(1); }
  process.stdout.write(`/usr/bin/ssh-copy-id: INFO: 1 key(s) remain to be installed -- if you are prompted now it is to install the new keys\n${target}'s password: `);
  const stdin = process.stdin;
  if (stdin.isTTY) stdin.setRawMode(true);
  let typed = '';
  stdin.on('data', (chunk) => {
    for (const char of chunk.toString('utf8')) {
      if (char === '\r' || char === '\n') {
        if (stdin.isTTY) stdin.setRawMode(false);
        process.stdout.write('\r\n');
        if (typed !== (process.env.RAILYARD_FAKE_SSH_PASSWORD ?? 'secret')) { process.stdout.write('Permission denied, please try again.\r\n'); process.exit(1); }
        const home = homeOf(target);
        fs.mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
        fs.appendFileSync(join(home, '.ssh', 'authorized_keys'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake me@here\n', { mode: 0o600 });
        process.stdout.write(`\r\nNumber of key(s) added: 1\r\n\r\nNow try logging into the machine, with: "ssh '${target}'"\r\n`);
        process.exit(0);
      }
      if (char === '\u0003') process.exit(130);
      typed += char;
    }
  });
  stdin.on('end', () => process.exit(1));
  return;
}

// A host's fake ED25519 public key: the SSH wire format of "ssh-ed25519" and 32 bytes.
const { createHash } = require('node:crypto');
const wireString = (buffer) => { const length = Buffer.alloc(4); length.writeUInt32BE(buffer.length); return Buffer.concat([length, buffer]); };
const keyFor = (seed) => Buffer.concat([wireString(Buffer.from('ssh-ed25519')), wireString(createHash('sha256').update(`railyard-fake-host-key:${seed}`).digest())]).toString('base64');
const fingerprintOf = (key) => `SHA256:${createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/u, '')}`;
const hostKeyOf = (host) => keyFor(fs.existsSync(join(root, `rekey-${host}`)) ? `${host}:rekeyed` : host.startsWith('hostkey-changed') ? `${host}:new` : host);

// hostkey-swap*: counts this host's ssh connections, and swaps in the attacker's key after
// RAILYARD_FAKE_SSH_SWAP_AFTER of them.
const swappedKeyOf = (host) => {
  const counter = join(root, `swapcount-${host}`);
  let count = 0;
  try { count = Number(fs.readFileSync(counter, 'utf8')) || 0; } catch {}
  fs.writeFileSync(counter, String(count + 1));
  return count + 1 > Number(process.env.RAILYARD_FAKE_SSH_SWAP_AFTER ?? 1) ? keyFor(`${host}:attacker`) : hostKeyOf(host);
};
// A known_hosts host field: names separated by commas, or ssh's hashed form |1|salt|hmac-sha1.
const { createHmac } = require('node:crypto');
const hostMatches = (field, lookup) => field.startsWith('|1|')
  ? (() => { const [, , salt, hash] = field.split('|'); return createHmac('sha1', Buffer.from(salt ?? '', 'base64')).update(lookup).digest('base64') === hash; })()
  : field.split(',').includes(lookup);

if (keyscan) {
  // ssh-keyscan [-T s] [-p port] [--] host
  const host = args.filter((arg, i) => !arg.startsWith('-') && !['-T', '-p', '-t'].includes(args[i - 1])).at(-1) ?? '';
  if (!host || host.startsWith('unreachable')) process.exit(0);
  process.stderr.write(`# ${host}:22 SSH-2.0-OpenSSH_9.6 fake\n`);
  process.stdout.write(`${host} ssh-ed25519 ${hostKeyOf(host)}\n`);
  process.exit(0);
}

const WITH_VALUE = new Set(['-o', '-F', '-p', '-i', '-l', '-J', '-E', '-b', '-c', '-m', '-L', '-R', '-D', '-W']);
const options = {}; // -o options, first value wins as in ssh
let configFile = null;
let verbose = false;
let printConfig = false;
let index = 0;
while (index < args.length) {
  const arg = args[index];
  if (arg === '--') { index++; break; }
  if (!arg.startsWith('-')) break;
  if (arg === '-o') { const [key, ...value] = String(args[index + 1]).split('='); options[key.toLowerCase()] ??= value.join('='); }
  if (arg === '-F') configFile = args[index + 1];
  if (arg === '-v') verbose = true;
  if (arg === '-G') printConfig = true;
  index += WITH_VALUE.has(arg) ? 2 : 1;
}
const alias = args[index];
const command = args.slice(index + 1).join(' ');
const name = (alias ?? '').replace(/^[^@]*@/u, '');
const defaultKnownHosts = join(root, 'known_hosts');
const configKnownHosts = (() => { try { return /^\s*UserKnownHostsFile\s+(\S+)/imu.exec(fs.readFileSync(configFile, 'utf8'))?.[1] ?? null; } catch { return null; } })();
const knownHostsFile = options.userknownhostsfile || configKnownHosts || defaultKnownHosts;
if (printConfig && alias) {
  process.stdout.write(`user me\nhostname ${name}\nport 22\n${options.hostkeyalias ? `hostkeyalias ${options.hostkeyalias}\n` : ''}userknownhostsfile ${knownHostsFile}\n${process.env.RAILYARD_FAKE_SSH_HASH_KNOWN_HOSTS === '1' ? 'hashknownhosts yes\n' : 'hashknownhosts no\n'}proxycommand none\nidentityfile ${join(root, 'keys', 'id_ed25519')}\n`);
  process.exit(0);
}
if (!alias || !command) { process.stderr.write('fake ssh: a host and a remote command are required\n'); process.exit(255); }
const fail = (message) => { process.stderr.write(`${message}\r\n`); process.exit(255); };
if (name.startsWith('unreachable') || (process.env.RAILYARD_FAKE_SSH_DOWN ?? '').split(',').includes(name) || fs.existsSync(join(root, `down-${name}`))) fail(`ssh: Could not resolve hostname ${name}: Name or service not known`);
// A file $RAILYARD_FAKE_SSH_ROOT/slow-<name> makes each connection to that host take 1.5 s to start.
if (fs.existsSync(join(root, `slow-${name}`))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
if (name.startsWith('hostkey')) {
  const known = () => { try { return fs.readFileSync(knownHostsFile, 'utf8'); } catch { return ''; } };
  // Once: a later removal (ssh-keygen -R) makes the key merely unknown.
  if (name.startsWith('hostkey-changed') && knownHostsFile === defaultKnownHosts && !fs.existsSync(join(root, `seeded-${name}`))) {
    fs.writeFileSync(join(root, `seeded-${name}`), '');
    fs.appendFileSync(defaultKnownHosts, `${name} ssh-ed25519 ${keyFor(name)}\n`);
  }
  const lookup = options.hostkeyalias || name;
  const current = name.startsWith('hostkey-swap') ? swappedKeyOf(name) : hostKeyOf(name);
  const entries = known().split('\n').map((line) => line.trim().split(/\s+/u)).filter((fields) => fields.length >= 3 && hostMatches(fields[0], lookup));
  if (verbose) process.stderr.write(`debug1: Server host key: ssh-ed25519 ${fingerprintOf(current)}\r\n`);
  if (entries.some((fields) => fields[2] === current)) {
    // Known: carry on as any host.
  } else if (entries.length) {
    fail(['@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@', '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @', '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
      'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!', `The fingerprint for the ED25519 key sent by the remote host is\r\n${fingerprintOf(current)}.`,
      `Offending ED25519 key in ${knownHostsFile}:1`, `Host key for ${lookup} has changed and you have requested strict checking.`, 'Host key verification failed.'].join('\r\n'));
  } else if (options.stricthostkeychecking === 'accept-new') {
    fs.appendFileSync(knownHostsFile, `${lookup} ssh-ed25519 ${current}\n`);
    process.stderr.write(`Warning: Permanently added '${lookup}' (ED25519) to the list of known hosts.\r\n`);
  } else {
    fail(`No ED25519 host key is known for ${lookup} and you have requested strict checking.\r\nHost key verification failed.`);
  }
}
if (name.startsWith('refused')) fail(`${alias}: Permission denied (publickey).`);
if (name.startsWith('password-only') && !fs.existsSync(join(homeOf(name), '.ssh', 'authorized_keys'))) fail(`${alias}: Permission denied (publickey,password).`);
if (name.startsWith('twofactor')) fail(`${alias}: Permission denied (keyboard-interactive).`);

const hostDir = join(root, 'hosts', name.replace(/[^\w.-]/gu, '_'));
const home = join(hostDir, 'home');
const bin = join(hostDir, 'bin');
// *-linkhome*: $HOME is a symlink to the real folder <host>/disk2/home (as /home on another disk).
if (name.includes('-linkhome') && !fs.existsSync(home)) {
  fs.mkdirSync(join(hostDir, 'disk2', 'home'), { recursive: true, mode: 0o700 });
  fs.symlinkSync(join(hostDir, 'disk2', 'home'), home);
}
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
fs.mkdirSync(bin, { recursive: true });
if (name.startsWith('insecure') && !fs.existsSync(join(home, '.railyard'))) {
  fs.mkdirSync(join(home, '.railyard', 'relay'), { recursive: true });
  fs.chmodSync(join(home, '.railyard', 'relay'), 0o755);
}
const link = (target, file) => { try { fs.symlinkSync(target, join(bin, file)); } catch {} };
const script = (path, text) => { if (!fs.existsSync(path)) { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, text, { mode: 0o755 }); } };
if ((name.startsWith('foreign-owner') || name.startsWith('relaystuck')) && !fs.existsSync(join(home, '.railyard'))) {
  fs.mkdirSync(join(home, '.railyard', 'relay', ...(name.startsWith('relaystuck') ? ['relay.sock'] : [])), { recursive: true, mode: 0o700 });
}
// nonode-foreign*: no Node.js, and every folder looks like another user's (id -u says 4242).
if (name.startsWith('foreign-owner') || name.startsWith('nonode-foreign')) script(join(bin, 'id'), '#!/bin/sh\nif [ "$1" = -u ]; then echo 4242; else exec /usr/bin/id "$@"; fi\n');
const shellHost = /^shell(?:env|noise|hang|fail)/u.exec(name)?.[0];
if (shellHost && !fs.existsSync(join(home, '.bashrc'))) {
  const noise = shellHost === 'shellenv' ? '' : 'echo "Welcome to the fake host"\nprintf "__RAILYARD_ENV_0123456789abcdef__ not a marker\\n"\n';
  const tail = { shellenv: '', shellnoise: 'echo "bye from .bashrc"\n', shellhang: 'sleep 60\n', shellfail: 'exit 3\n' }[shellHost];
  fs.writeFileSync(join(home, '.profile'), 'if [ -n "$BASH_VERSION" ] && [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi\n');
  fs.writeFileSync(join(home, '.bashrc'), `case $- in\n  *i*) ;;\n  *) return;;\nesac\n${noise}export AZURE_OPENAI_BASE_URL=https://railyard-fake.openai.azure.example\nexport AZURE_OPENAI_API_KEY=railyard-fake-azure-secret-4f1c\n${tail}`);
}
// A Node.js that reports `version` and runs as this machine's Node.js.
const fakeNode = (path, version) => script(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\nexec '${process.execPath}' "$@"\n`);
const noNode = /^(?:nonode|nodl|noinet|nospace)/u.test(name);
// 10 MB free in the home folder: nospace* (no Node.js either) and nopi-nospace* (Node.js, no Pi).
const lowSpace = /^(?:nospace|nopi-nospace)/u.test(name);
// A Pi package as npm installs it: <dir>/package.json and cli.js, which runs the fake Pi
// reporting the package's version.
const fakePiPackage = (dir, version) => {
  if (fs.existsSync(join(dir, 'package.json'))) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: '@earendil-works/pi-coding-agent', version, bin: { pi: 'cli.js' } }, null, '\t')}\n`);
  fs.copyFileSync(process.env.RAILYARD_FAKE_SSH_PI || join(__dirname, 'fake-pi.cjs'), join(dir, 'fake-pi.cjs'));
  fs.writeFileSync(join(dir, 'cli.js'), "#!/usr/bin/env node\nprocess.env.RAILYARD_FAKE_VERSION = require('./package.json').version;\nrequire('./fake-pi.cjs');\n", { mode: 0o755 });
};
const symlink = (target, path) => { if (!fs.existsSync(path)) { fs.mkdirSync(join(path, '..'), { recursive: true }); try { fs.symlinkSync(target, path); } catch {} } };
// A Pi at `path` that reports `version`, as a plain script.
const plainPi = (path, version) => script(path, `#!/bin/sh\nRAILYARD_FAKE_VERSION=${version}; export RAILYARD_FAKE_VERSION\nexec '${process.execPath}' '${process.env.RAILYARD_FAKE_SSH_PI || join(__dirname, 'fake-pi.cjs')}' "$@"\n`);
// npm itself, for an npm global prefix: this machine's, in its Node.js prefix or, as with
// Homebrew's Node.js, where the npm next to its node points.
const realNpm = (() => {
  const inPrefix = join(process.execPath, '..', '..', 'lib', 'node_modules', 'npm');
  if (fs.existsSync(inPrefix)) return inPrefix;
  try { return join(fs.realpathSync(join(process.execPath, '..', 'npm')), '..', '..'); } catch { return inPrefix; }
})();
const piElsewhere = /^(?:oldpi-npm|oldpi-managed|farpi-|brewnode)/u.test(name);
// Basic tools only, so a host without Node really has none (this machine has /usr/bin/node).
// A linger host is Linux (logind is checked only there), even when the tests run on macOS.
// nonode-riscv*: a Linux host with a RISC-V processor (no official Node.js build) and no Node.js.
if (name.startsWith('nonode-riscv') && !fs.existsSync(join(bin, 'uname'))) {
  fs.writeFileSync(join(bin, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo riscv64;; *) exec /usr/bin/uname "$@";; esac\n', { mode: 0o755 });
}
// darwin*: a macOS host as far as Railyard can tell: uname -s says Darwin, sw_vers answers, and
// `script` fails as BSD script does when its input is a pipe. The relay there is told it runs on
// macOS (RAILYARD_RELAY_TERMINAL_PLATFORM), so its terminals use the node-pty Railyard uploads
// next to it; on a Linux test machine that upload must carry a Linux pty.node
// (tests/ssh-helpers.cjs testRelay).
const darwinHost = name.startsWith('darwin');
if (darwinHost && !fs.existsSync(join(bin, 'sw_vers'))) {
  fs.writeFileSync(join(bin, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo Darwin;; -m) m=$(/usr/bin/uname -m); [ "$m" = aarch64 ] && m=arm64; echo "$m";; *) exec /usr/bin/uname "$@";; esac\n', { mode: 0o755 });
  fs.writeFileSync(join(bin, 'sw_vers'), '#!/bin/sh\necho 15.1\n', { mode: 0o755 });
  fs.writeFileSync(join(bin, 'script'), '#!/bin/sh\necho "script: tcgetattr/ioctl: Operation not supported on socket" >&2\nexit 1\n', { mode: 0o755 });
}
if (name.startsWith('linger') && !fs.existsSync(join(bin, 'uname'))) {
  fs.writeFileSync(join(bin, 'uname'), '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else exec /usr/bin/uname "$@"; fi\n', { mode: 0o755 });
}
// Terminals (T6) also need script, stty and ps, and the Diff tab needs git.
// Installing Node.js (H2) needs tar, xz or gzip, a SHA-256 tool, df and curl.
for (const tool of ['sh', 'bash', 'cat', 'tail', 'mkdir', 'mv', 'rm', 'ln', 'chmod', 'uname', 'head', 'id', 'dirname', 'env', 'sleep', 'kill', 'printf', 'echo', 'test', 'ls',
  'script', 'stty', 'ps', 'tput', 'seq', 'git', 'yes', 'wc', 'pwd', 'touch', 'tar', 'xz', 'gzip', 'sha256sum', 'shasum', 'sed', 'grep', 'readlink', ...(lowSpace ? [] : ['df']),
  ...(name.startsWith('nodl') || name.startsWith('noinet') ? [] : ['curl'])]) {
  for (const dir of ['/usr/bin', '/bin']) if (fs.existsSync(join(dir, tool))) { link(join(dir, tool), tool); break; }
}
// nonode-slow*: curl takes 3 s more, and logs "start" and "end" to $RAILYARD_FAKE_SSH_ROOT/curl-<name>.log.
if (name.startsWith('nonode-slow')) {
  const realCurl = ['/usr/bin/curl', '/bin/curl'].find((path) => fs.existsSync(path));
  try { if (fs.lstatSync(join(bin, 'curl')).isSymbolicLink()) fs.unlinkSync(join(bin, 'curl')); } catch {}
  script(join(bin, 'curl'), `#!/bin/sh\necho start >> '${join(root, `curl-${name}.log`)}'\nsleep 3\n'${realCurl}' "$@"; s=$?\necho end >> '${join(root, `curl-${name}.log`)}'\nexit $s\n`);
}
if (name.startsWith('noinet')) script(join(bin, 'curl'), '#!/bin/sh\necho "curl: (6) Could not resolve host: nodejs.org" >&2\nexit 6\n');
if (lowSpace) script(join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/sda1 1000000 989760 10240 99% /"\n');
if (name.startsWith('oldnode')) {
  fakeNode(join(bin, 'node'), 'v20.11.0');
} else if (name.startsWith('nvmnode')) {
  fakeNode(join(bin, 'node'), 'v18.19.1');
  for (const version of ['v20.11.0', 'v22.22.2']) fakeNode(join(home, '.nvm', 'versions', 'node', version, 'bin', 'node'), version);
  fakeNode(join(home, '.local', 'share', 'fnm', 'node-versions', 'v22.14.0', 'installation', 'bin', 'node'), 'v22.14.0');
} else if (name.startsWith('oldpi-npm')) {
  fakeNode(join(bin, 'node'), 'v18.19.1');
  const prefix = join(home, '.nvm', 'versions', 'node', 'v22.22.2');
  fakeNode(join(prefix, 'bin', 'node'), 'v22.22.2');
  fakePiPackage(join(prefix, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent'), '1.0.4');
  symlink('../lib/node_modules/@earendil-works/pi-coding-agent/cli.js', join(prefix, 'bin', 'pi'));
  symlink(realNpm, join(prefix, 'lib', 'node_modules', 'npm'));
} else if (name.startsWith('brewnode')) {
  // Homebrew's layout, in the folder this host sees as /opt/homebrew.
  const brew = join(hostDir, 'sys', 'opt', 'homebrew');
  const cellarBin = join(brew, 'Cellar', 'node', process.versions.node, 'bin');
  if (!fs.existsSync(join(cellarBin, 'node'))) {
    fs.mkdirSync(cellarBin, { recursive: true });
    // A real file, not a link to this machine's Node.js, whose own npm would be found next to it.
    try { fs.linkSync(fs.realpathSync(process.execPath), join(cellarBin, 'node')); } catch { fs.copyFileSync(fs.realpathSync(process.execPath), join(cellarBin, 'node')); }
    fs.chmodSync(join(cellarBin, 'node'), 0o755);
  }
  // Homebrew's own Node.js (as on a Mac) loads libnode from ../lib beside the binary.
  const realLib = join(fs.realpathSync(process.execPath), '..', '..', 'lib');
  for (const file of fs.existsSync(realLib) ? fs.readdirSync(realLib) : []) {
    if (/^libnode\..*dylib$/u.test(file)) symlink(join(realLib, file), join(cellarBin, '..', 'lib', file));
  }
  symlink(realNpm, join(brew, 'lib', 'node_modules', 'npm'));
  symlink(join(brew, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(cellarBin, 'npm'));
  symlink(join('..', 'Cellar', 'node', process.versions.node, 'bin', 'node'), join(brew, 'bin', 'node'));
  symlink(join('..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(brew, 'bin', 'npm'));
} else if (!name.startsWith('nonode') && !noNode) link(process.execPath, 'node');
if (name.startsWith('oldpi-managed') && !fs.existsSync(join(home, '.pi', 'agent', 'install'))) {
  const root = join(home, '.pi', 'agent', 'install');
  fs.mkdirSync(join(root, 'releases', '1.5.0'), { recursive: true });
  fs.writeFileSync(join(root, 'managed-install.json'), `${JSON.stringify({ kind: 'pi-managed-install', schemaVersion: 1, layout: 'releases-v1' })}\n`);
  fs.writeFileSync(join(root, 'current-version'), '1.5.0\n');
  script(join(home, '.pi', 'agent', 'bin', 'pi'), `#!/bin/sh\nd=\${0%/bin/pi}/install\nIFS= read -r v < "$d/current-version"\nPI_MANAGED_INSTALL_ROOT=$d RAILYARD_FAKE_VERSION=$v; export PI_MANAGED_INSTALL_ROOT RAILYARD_FAKE_VERSION\nexec '${process.execPath}' '${process.env.RAILYARD_FAKE_SSH_PI || join(__dirname, 'fake-pi.cjs')}' "$@"\n`);
}
const far = /^farpi-([a-z]+)/u.exec(name)?.[1];
if (far) {
  const places = {
    nvm: join(home, '.nvm', 'versions', 'node', 'v22.22.2'), fnm: join(home, '.local', 'share', 'fnm', 'node-versions', 'v22.22.2', 'installation'),
    asdf: join(home, '.asdf', 'installs', 'nodejs', '22.22.2'), mise: join(home, '.local', 'share', 'mise', 'installs', 'node', '22.22.2'),
  };
  if (places[far]) {
    fakePiPackage(join(places[far], 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent'), '1.9.5');
    symlink('../lib/node_modules/@earendil-works/pi-coding-agent/cli.js', join(places[far], 'bin', 'pi'));
  } else if (far === 'railyard') {
    fakePiPackage(join(home, '.railyard', 'pi', '1.9.5', 'node_modules', '@earendil-works', 'pi-coding-agent'), '1.9.5');
    symlink('../@earendil-works/pi-coding-agent/cli.js', join(home, '.railyard', 'pi', '1.9.5', 'node_modules', '.bin', 'pi'));
  } else {
    const paths = { volta: ['.volta', 'bin', 'pi'], local: ['.local', 'bin', 'pi'], npmglobal: ['.npm-global', 'bin', 'pi'], bun: ['.bun', 'bin', 'pi'] };
    if (paths[far]) plainPi(join(home, ...paths[far]), '1.9.5');
  }
}
// nonode-envpi*: the Pi on PATH is a "#!/usr/bin/env node" script, which runs only once a Node.js is there.
if (name.startsWith('nonode-envpi') && !fs.existsSync(join(bin, 'pi'))) {
  fs.copyFileSync(process.env.RAILYARD_FAKE_SSH_PI || join(__dirname, 'fake-pi.cjs'), join(bin, 'pi'));
  fs.chmodSync(join(bin, 'pi'), 0o755);
}
if (noNode && !name.startsWith('nopi')) script(join(bin, 'pi'), `#!/bin/sh\nexec '${process.execPath}' '${process.env.RAILYARD_FAKE_SSH_PI || join(__dirname, 'fake-pi.cjs')}' "$@"\n`);
if (!name.startsWith('nopi') && !piElsewhere && !fs.existsSync(join(bin, 'pi'))) {
  fs.copyFileSync(process.env.RAILYARD_FAKE_SSH_PI || join(__dirname, 'fake-pi.cjs'), join(bin, 'pi'));
  fs.chmodSync(join(bin, 'pi'), 0o755);
}
if (name.startsWith('linger')) {
  if (!fs.existsSync(join(bin, 'busctl'))) fs.writeFileSync(join(bin, 'busctl'), '#!/bin/sh\necho "b true"\n', { mode: 0o755 });
  const loginctl = name.startsWith('lingerfix') ? 'case "$*" in *enable-linger*) : > "$HOME/.linger-enabled"; exit 0;; esac\nif [ -e "$HOME/.linger-enabled" ]; then echo yes; else echo no; fi\n'
    : name.startsWith('linger-refused') ? 'case "$*" in *enable-linger*) echo "Could not enable linger: Access denied" >&2; exit 1;; esac\necho no\n'
      : 'echo no\n';
  if (!fs.existsSync(join(bin, 'loginctl'))) fs.writeFileSync(join(bin, 'loginctl'), `#!/bin/sh\n${loginctl}`, { mode: 0o755 });
}

const env = {
  HOME: home, PATH: bin, LANG: 'C', SHELL: join(bin, 'bash'),
  RAILYARD_FAKE_SESSION_FILES: '1',
  // npm on a fake host never reaches a registry: only the fixtures' file:// tarballs install.
  npm_config_registry: 'http://127.0.0.1:9/', npm_config_fetch_retries: '0',
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('RAILYARD_FAKE_') || key.startsWith('RAILYARD_RELAY_'))),
  ...(name.startsWith('oldpi') ? { RAILYARD_FAKE_VERSION: '1.8.0' } : {}),
  ...(name.startsWith('nosignin') ? { RAILYARD_FAKE_AUTH: 'not_ready' } : {}),
  ...(shellHost ? { RAILYARD_FAKE_REQUIRE_ENV: 'AZURE_OPENAI_BASE_URL' } : {}),
  ...(darwinHost ? { RAILYARD_RELAY_TERMINAL_PLATFORM: 'darwin' } : {}),
};
// RAILYARD_FAKE_SSH_CORRUPT=once damages only the first relay upload (H6: it is retried once).
const corruptOnce = process.env.RAILYARD_FAKE_SSH_CORRUPT === 'once' && command.includes('railyard-upload') && !fs.existsSync(join(root, 'corrupted-once'));
if (corruptOnce) fs.writeFileSync(join(root, 'corrupted-once'), '');
// RAILYARD_FAKE_SSH_CORRUPT=pty damages only the node-pty uploads for macOS hosts.
const corrupt = ((process.env.RAILYARD_FAKE_SSH_CORRUPT === '1' || corruptOnce) && command.includes('railyard-upload'))
  || (process.env.RAILYARD_FAKE_SSH_CORRUPT === 'pty' && command.includes('railyard-upload-pty'));
// RAILYARD_FAKE_SSH_STDIN_LOG=1 appends what each command (but a relay upload) got on stdin to
// $RAILYARD_FAKE_SSH_ROOT/ssh-stdin.log, so tests can check what crossed the connection.
const captureStdin = process.env.RAILYARD_FAKE_SSH_STDIN_LOG === '1' && !command.includes('railyard-upload');
// This machine's shared folders are not the host's: a Mac running the tests has Node.js (and
// maybe Pi) in /opt/homebrew or /usr/local, where every host check looks, and Debian and
// Ubuntu have their packaged npm in /usr/share/nodejs. Absolute paths under those are
// rewritten to the host's own folder <host>/sys/... (empty, unless a host above fills it), in
// the remote command and in the script text read from stdin by `sh -s` and by Railyard's
// Pi host script (`'<node>' - <op> ...`), buffered until stdin ends. Other stdin (uploads, the
// relay's protocol, pi-setup requests) passes untouched. The logs keep what Railyard sent.
const sharedRoot = join(hostDir, 'sys');
const hideShared = (text) => text.replace(/(?<![\w.~/-])\/(opt\/homebrew|usr\/local|usr\/share\/nodejs)(?![\w.-])/gu, (_, folder) => `${sharedRoot}/${folder}`);
const rewriteStdin = (/^sh -s(?: |$)/u.test(command) || /^'\/[^']*\/node' - (?:busy|install|update-npm|update-managed) [A-Za-z0-9_-]+$/u.test(command)) && !corrupt;
const piped = corrupt || captureStdin || rewriteStdin;
const child = spawn('/bin/sh', ['-c', hideShared(command)], { cwd: home, env, stdio: [piped ? 'pipe' : 'inherit', 'inherit', 'inherit'], detached: true });
if (piped) {
  let first = true;
  const captured = [];
  child.stdin.on('error', () => {});
  process.stdin.on('data', (chunk) => {
    if (corrupt && first) { chunk = Buffer.from(chunk); chunk[chunk.length - 1] ^= 0xff; first = false; }
    if (captureStdin || rewriteStdin) captured.push(chunk);
    if (!rewriteStdin) child.stdin.write(chunk);
  });
  process.stdin.on('end', () => {
    const text = Buffer.concat(captured).toString('utf8');
    if (captureStdin) fs.appendFileSync(join(root, 'ssh-stdin.log'), `${JSON.stringify({ pid: process.pid, command, stdin: text })}\n`);
    if (rewriteStdin) child.stdin.write(hideShared(text));
    child.stdin.end();
  });
}
// Closing the connection ends the remote command, as sshd does with a terminal. With
// RAILYARD_FAKE_SSH_ORPHAN=1 it doesn't, as sshd without one (ssh -T): the remote command keeps
// running and only finds out when it next writes to its closed output.
const hangUp = () => {
  if (process.env.RAILYARD_FAKE_SSH_ORPHAN !== '1') { try { process.kill(-child.pid, 'SIGHUP'); } catch {} try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
  process.exit(255);
};
process.on('SIGTERM', hangUp);
process.on('SIGINT', hangUp);
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 255 : 0)));
