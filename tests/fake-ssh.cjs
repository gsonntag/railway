#!/usr/bin/env node
// A stand-in for the system ssh, put first on PATH by tests. It records its arguments and
// runs the requested remote command locally with `sh -c`, as sshd would, in a temporary
// home folder per host alias: $RAILYARD_FAKE_SSH_ROOT/hosts/<alias>/home.
//
// The alias prefix picks a host's behaviour:
//   unreachable*  could not resolve the host      refused*   key not accepted
//   hostkey*      unknown host key                nonode*    no Node.js on PATH
//   oldnode*      Node.js 20 on PATH, nothing else nopi*      no Pi on PATH
//   oldpi*        Pi 1.8.0                        nosignin*  Pi not signed in
//   linger*       logind KillUserProcesses=yes and no linger
//   insecure*     ~/.railyard/relay exists and others can read it (mode 0755)
//   nvmnode*      the `dev` case: a Node.js v18 first on PATH, nvm's v20.11.0 and v22.22.2 and
//                 fnm's v22.14.0 in the home folder
// Hosts without any Node.js (Pi there is a standalone stand-in that doesn't need one on PATH):
//   nonode*       downloads with curl            nodl*      no curl or wget
//   noinet*       curl fails (no internet)       nospace*   10 MB free in the home folder
// Pi (H3). Railyard's own Pi installs from RAILYARD_TEST_PI_DIST (tests/ssh-helpers.cjs makePiDist):
//   oldpi-npm*    the `dev` case with Pi 1.0.4 installed by npm: v18 first on PATH, nvm's
//                 v22.22.2 with the npm global Pi (and an npm) in its prefix, not on PATH
//   oldpi-managed* Pi 1.5.0 from Pi's installer (~/.pi/agent/bin/pi, ~/.pi/agent/install)
//   oldpi*        (any other) Pi 1.8.0 installed another way, a plain file on PATH
//   farpi-<where>* a supported Pi 1.9.5 only in one search location, where is one of
//                 nvm fnm volta asdf mise local npmglobal bun railyard
// RAILYARD_FAKE_SSH_DOWN=<name,...> makes those hosts unreachable, as does a file $RAILYARD_FAKE_SSH_ROOT/down-<name> while it exists. RAILYARD_FAKE_SSH_CORRUPT=1 damages uploads; RAILYARD_FAKE_SSH_STDIN_LOG=1 records stdin. RAILYARD_FAKE_SSH_PI is the Pi to install.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');

const args = process.argv.slice(2);
const root = process.env.RAILYARD_FAKE_SSH_ROOT;
if (!root) { process.stderr.write('fake ssh: RAILYARD_FAKE_SSH_ROOT is not set\n'); process.exit(255); }
fs.appendFileSync(join(root, 'ssh-args.log'), `${JSON.stringify({ pid: process.pid, args, envNames: Object.keys(process.env).sort() })}\n`);

const WITH_VALUE = new Set(['-o', '-F', '-p', '-i', '-l', '-J', '-E', '-b', '-c', '-m', '-L', '-R', '-D', '-W']);
let index = 0;
while (index < args.length) {
  const arg = args[index];
  if (arg === '--') { index++; break; }
  if (!arg.startsWith('-')) break;
  index += WITH_VALUE.has(arg) ? 2 : 1;
}
const alias = args[index];
const command = args.slice(index + 1).join(' ');
if (!alias || !command) { process.stderr.write('fake ssh: a host and a remote command are required\n'); process.exit(255); }
const name = alias.replace(/^[^@]*@/u, '');
const fail = (message) => { process.stderr.write(`${message}\r\n`); process.exit(255); };
if (name.startsWith('unreachable') || (process.env.RAILYARD_FAKE_SSH_DOWN ?? '').split(',').includes(name) || fs.existsSync(join(root, `down-${name}`))) fail(`ssh: Could not resolve hostname ${name}: Name or service not known`);
// A file $RAILYARD_FAKE_SSH_ROOT/slow-<name> makes each connection to that host take 1.5 s to start.
if (fs.existsSync(join(root, `slow-${name}`))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
if (name.startsWith('refused')) fail(`${alias}: Permission denied (publickey).`);
if (name.startsWith('hostkey')) fail(`No ED25519 host key is known for ${name} and you have requested strict checking.\r\nHost key verification failed.`);

const hostDir = join(root, 'hosts', name.replace(/[^\w.-]/gu, '_'));
const home = join(hostDir, 'home');
const bin = join(hostDir, 'bin');
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
fs.mkdirSync(bin, { recursive: true });
if (name.startsWith('insecure') && !fs.existsSync(join(home, '.railyard'))) {
  fs.mkdirSync(join(home, '.railyard', 'relay'), { recursive: true });
  fs.chmodSync(join(home, '.railyard', 'relay'), 0o755);
}
const link = (target, file) => { try { fs.symlinkSync(target, join(bin, file)); } catch {} };
const script = (path, text) => { if (!fs.existsSync(path)) { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, text, { mode: 0o755 }); } };
// A Node.js that reports `version` and runs as this machine's Node.js.
const fakeNode = (path, version) => script(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\nexec '${process.execPath}' "$@"\n`);
const noNode = /^(?:nonode|nodl|noinet|nospace)/u.test(name);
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
// npm itself, for an npm global prefix: this machine's.
const realNpm = join(process.execPath, '..', '..', 'lib', 'node_modules', 'npm');
const piElsewhere = /^(?:oldpi-npm|oldpi-managed|farpi-)/u.test(name);
// Basic tools only, so a host without Node really has none (this machine has /usr/bin/node).
// A linger host is Linux (logind is checked only there), even when the tests run on macOS.
if (name.startsWith('linger') && !fs.existsSync(join(bin, 'uname'))) {
  fs.writeFileSync(join(bin, 'uname'), '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else exec /usr/bin/uname "$@"; fi\n', { mode: 0o755 });
}
// Terminals (T6) also need script, stty and ps, and the Diff tab needs git.
// Installing Node.js (H2) needs tar, xz or gzip, a SHA-256 tool, df and curl.
for (const tool of ['sh', 'bash', 'cat', 'mkdir', 'mv', 'rm', 'ln', 'chmod', 'uname', 'head', 'id', 'dirname', 'env', 'sleep', 'kill', 'printf', 'echo', 'test', 'ls',
  'script', 'stty', 'ps', 'tput', 'seq', 'git', 'yes', 'wc', 'pwd', 'touch', 'tar', 'xz', 'gzip', 'sha256sum', 'shasum', 'sed', 'grep', 'readlink', ...(name.startsWith('nospace') ? [] : ['df']),
  ...(name.startsWith('nodl') || name.startsWith('noinet') ? [] : ['curl'])]) {
  for (const dir of ['/usr/bin', '/bin']) if (fs.existsSync(join(dir, tool))) { link(join(dir, tool), tool); break; }
}
if (name.startsWith('noinet')) script(join(bin, 'curl'), '#!/bin/sh\necho "curl: (6) Could not resolve host: nodejs.org" >&2\nexit 6\n');
if (name.startsWith('nospace')) script(join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/sda1 1000000 989760 10240 99% /"\n');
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
  if (!fs.existsSync(join(bin, 'loginctl'))) fs.writeFileSync(join(bin, 'loginctl'), '#!/bin/sh\necho no\n', { mode: 0o755 });
}

const env = {
  HOME: home, PATH: bin, LANG: 'C',
  RAILYARD_FAKE_SESSION_FILES: '1',
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('RAILYARD_FAKE_') || key.startsWith('RAILYARD_RELAY_'))),
  ...(name.startsWith('oldpi') ? { RAILYARD_FAKE_VERSION: '1.8.0' } : {}),
  ...(name.startsWith('nosignin') ? { RAILYARD_FAKE_AUTH: 'not_ready' } : {}),
};
const corrupt = process.env.RAILYARD_FAKE_SSH_CORRUPT === '1' && command.includes('railyard-upload');
// RAILYARD_FAKE_SSH_STDIN_LOG=1 appends what each command (but a relay upload) got on stdin to
// $RAILYARD_FAKE_SSH_ROOT/ssh-stdin.log, so tests can check what crossed the connection.
const captureStdin = process.env.RAILYARD_FAKE_SSH_STDIN_LOG === '1' && !command.includes('railyard-upload');
const piped = corrupt || captureStdin;
const child = spawn('/bin/sh', ['-c', command], { cwd: home, env, stdio: [piped ? 'pipe' : 'inherit', 'inherit', 'inherit'], detached: true });
if (piped) {
  let first = true;
  const captured = [];
  child.stdin.on('error', () => {});
  process.stdin.on('data', (chunk) => {
    if (corrupt && first) { chunk = Buffer.from(chunk); chunk[chunk.length - 1] ^= 0xff; first = false; }
    if (captureStdin) captured.push(chunk);
    child.stdin.write(chunk);
  });
  process.stdin.on('end', () => {
    if (captureStdin) fs.appendFileSync(join(root, 'ssh-stdin.log'), `${JSON.stringify({ pid: process.pid, command, stdin: Buffer.concat(captured).toString('utf8') })}\n`);
    child.stdin.end();
  });
}
// Closing the connection ends the remote command, as sshd does.
const hangUp = () => { try { process.kill(-child.pid, 'SIGHUP'); } catch {} try { process.kill(-child.pid, 'SIGKILL'); } catch {} process.exit(255); };
process.on('SIGTERM', hangUp);
process.on('SIGINT', hangUp);
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 255 : 0)));
