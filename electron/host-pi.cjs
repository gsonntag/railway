// Pi on a remote host (docs/host-setup-plan.md, H3). Railyard needs Pi 1.9.1 or newer. It uses
// a supported Pi wherever the read-only host check finds one; updates an old Pi in place when
// Pi was installed by a method that updates itself (Pi's managed install, or an npm global
// install the user can write to); and otherwise installs its own pinned Pi into
// ~/.railyard/pi/<version>/ with Pi's official, lockfile-pinned method (`npm ci`, as Pi's
// installer does), run by the Node.js from H2. The relay then starts Pi by its absolute path,
// with that Node.js first on Pi's PATH.
//
// Railyard never writes to ~/.pi (Pi's settings, sign-ins and sessions). Updating a managed
// install runs Pi's own `pi update --self`, which changes only Pi's install area there. An
// update never starts while a Pi turn is running on the host.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');
const { fileURLToPath } = require('node:url');
const { isSupportedVersion } = require('../runner/pi-runner.cjs');
const { parseVersion, compareVersions } = require('./host-node.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const PACKAGE = '@earendil-works/pi-coding-agent';

// Pi, pinned. The release files are Pi's own installer files for this version
// (https://pi.dev/api/installer/releases/1.10.0/package.json and package-lock.json), with the
// integrity hashes of the eight @earendil-works packages that lockfile leaves out filled in
// from the same release's metadata (…/releases/latest) and checked against
// `npm view <package>@1.10.0 dist.integrity`. With every package's integrity in the lockfile,
// `npm ci` checks every download. See docs/host-setup-plan.md "H3: Pi install methods".
// Updating Pi is a change here and in pi-release.json: version, integrity and both hashes.
const PI_RELEASE = Object.freeze({
  version: '1.10.0',
  integrity: 'sha512-9300XHCA+1ZeRH8QeDhA2JVKhDhRAtyUZ5/goIzDMy0dfmNH+K4/wtLZczrSy10KyULW3c2a6E8XLmHqr6rArg==',
  spec: `${PACKAGE}@1.10.0`,
  file: join(__dirname, 'pi-release.json'),
  packageSha256: 'a0096b702ef6f9a6819a015860ad40e6dab24c100bd94a0f7b0f5a3f26bc5897',
  lockSha256: '8c035c8b224f0b2ac18f2f7fd082b68999f3af6e5b88b7529f7ee3a4e8782c3d',
});

// Pi's own requirement (its package.json "engines"), above the relay's 22.13.
const PI_MIN_NODE = [22, 19, 0];
// Pi and its dependencies (~175 MB installed) plus npm's download cache, with room to spare.
const PI_SPACE_NEEDED_KB = 400 * 1024;
const PI_INSTALL_TIMEOUT_MS = 10 * 60_000;
const PI_BUSY_TIMEOUT_MS = 20_000;
const PI_VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u;
const INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
// Paths Railyard runs or passes on the host: the same plain characters as Node.js paths.
const SAFE_PATH = /^\/[A-Za-z0-9._+@/ ,=~-]{0,1000}$/u;
const PI_PATH_PATTERN = /^\/[A-Za-z0-9._+@/ ,=~-]{0,1000}\/pi$/u;
const validPath = (path) => typeof path === 'string' && SAFE_PATH.test(path) && !path.split('/').includes('..');
const validPiPath = (path) => validPath(path) && PI_PATH_PATTERN.test(path);
const SPEC_PATTERN = /^(?:@earendil-works\/pi-coding-agent@\d{1,4}\.\d{1,4}\.\d{1,4}|\/[A-Za-z0-9._/-]{1,1000}\.tgz)$/u;
const NPM_GLOBAL_PATTERN = /^(\/.*)\/lib\/node_modules\/@earendil-works\/pi-coding-agent\//u;

// Where the read-only host check looks, after the SSH PATH. No shell file is ever sourced.
// Railyard's own come last, so on a tie the user's wins.
const PI_SEARCH = [
  '"$HOME"/.nvm/versions/node/*/bin/pi',
  '"$HOME"/.local/share/fnm/node-versions/*/installation/bin/pi',
  '"$HOME"/.fnm/node-versions/*/installation/bin/pi',
  '"$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/pi',
  '"$HOME"/.volta/bin/pi',
  '"$HOME"/.asdf/installs/nodejs/*/bin/pi',
  '"$HOME"/.local/share/mise/installs/node/*/bin/pi',
  '"$HOME"/.pi/agent/bin/pi',
  '"$HOME"/.local/bin/pi',
  '"$HOME"/.npm-global/bin/pi',
  '"$HOME"/.bun/bin/pi',
  '/opt/homebrew/bin/pi',
  '/usr/local/bin/pi',
  '"$HOME"/.railyard/pi/*/node_modules/.bin/pi',
];

// Part of the host check (electron/ssh-host.cjs CHECK_SCRIPT), read-only. Prints, per Pi found:
//   piFound=<version>|<flags>|<path>|<real path>
// flags: p  on the SSH PATH          m  Pi's managed install (~/.pi/agent/install marker)
//        w  its package folder can be written by this user (so it can update in place)
//        n  an npm sits next to it (<prefix>/lib/node_modules/npm, or <prefix>/bin/npm)
// The version comes from Pi's package.json (npm layouts) or the managed install's
// current-version file, and only otherwise from running it with --version. Also prints
// railyardPis=, the ~/.railyard/pi/* folder names.
const PI_CHECK_SCRIPT = `
set +f
# Real paths below come from pwd -P, so compare them with the home folder's real path too
# (a home reached through a symlink, such as /home on another disk or macOS /var).
pi_home=$(cd "$HOME" 2>/dev/null && pwd -P) || pi_home=$HOME; echo "piHome=$pi_home"
pi_found() {
  p=$1; f=$2; r=$p; n=0
  while [ -L "$r" ] && [ "$n" -lt 20 ]; do
    l=$(readlink "$r" 2>/dev/null) || break
    case $l in /*) r=$l ;; *) r=\${r%/*}/$l ;; esac
    n=$((n + 1))
  done
  d=$(cd "\${r%/*}" 2>/dev/null && pwd -P) && r="$d/\${r##*/}"
  v=
  case $r in
    */node_modules/${PACKAGE}/*)
      pkg=\${r%%/node_modules/${PACKAGE}/*}/node_modules/${PACKAGE}
      v=$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\\([0-9][0-9A-Za-z.+-]*\\)".*/\\1/p' "$pkg/package.json" 2>/dev/null | head -n 1)
      [ -w "$pkg" ] && [ -w "\${pkg%/*}" ] && f="\${f}w"
      case $pkg in */lib/node_modules/${PACKAGE}) { [ -f "\${pkg%/${PACKAGE}}/npm/bin/npm-cli.js" ] || [ -f "\${pkg%/lib/node_modules/${PACKAGE}}/bin/npm" ]; } && f="\${f}n" ;; esac
      ;;
    "$HOME/.pi/agent/bin/pi"|"$pi_home/.pi/agent/bin/pi")
      m="$HOME/.pi/agent/install"
      if grep -q '"pi-managed-install"' "$m/managed-install.json" 2>/dev/null; then
        IFS= read -r v 2>/dev/null < "$m/current-version"
        f="\${f}m"; [ -w "$m" ] && f="\${f}w"
      fi
      ;;
  esac
  [ -n "$v" ] || v=$(PATH="\${r%/*}:\${p%/*}:$PATH$pi_nodes" "$p" --version 2>/dev/null </dev/null | head -n 1)
  echo "piFound=$v|$f|$p|$r"
}
# The app's own Node.js (~/.railyard/node), last on PATH, so a Pi that runs "#!/usr/bin/env node" answers on a
# host whose only Node.js is that one.
pi_nodes=; for d in "$HOME"/.railyard/node/v*/bin; do [ -x "$d/node" ] && pi_nodes="$pi_nodes:$d"; done
i=0
p=$(command -v pi 2>/dev/null | head -n 1)
case $p in /*) [ -f "$p" ] && [ -x "$p" ] && { pi_found "$p" p; i=1; } ;; esac
for c in ${PI_SEARCH.join(' ')}; do
  [ -f "$c" ] && [ -x "$c" ] || continue
  i=$((i + 1)); [ "$i" -le 40 ] || break
  pi_found "$c" ""
done
r=; for d in "$HOME"/.railyard/pi/*; do [ -d "$d" ] && r="$r \${d##*/}"; done; echo "railyardPis=$r"
`;

// The candidates the host check found, checked and parsed, each real path once (the first,
// which is the SSH PATH's when it is there). kind: managed, npm (a global npm install),
// railyard, or other (anything else: a local or project install, Homebrew, Nix, Volta, bun…).
function piCandidates(lines, home = '', homeReal = '') {
  const found = [];
  const seen = new Set();
  for (const line of lines ?? []) {
    const parts = String(line).split('|');
    if (parts.length !== 4) continue;
    const [rawVersion, flags, path, real] = parts;
    if (!/^[pwmn]{0,4}$/u.test(flags) || !validPiPath(path) || !validPath(real) || seen.has(real)) continue;
    seen.add(real);
    const version = parseVersion(rawVersion.trim());
    const candidate = { path, real, version: version ? version.join('.') : null, onPath: flags.includes('p'), writable: flags.includes('w'), npmNext: flags.includes('n') };
    const npm = NPM_GLOBAL_PATTERN.exec(real);
    if (real.includes('/.railyard/pi/') && (!home || [home, homeReal].some((dir) => dir && real.startsWith(`${dir}/.railyard/pi/`)))) candidate.kind = 'railyard';
    else if (flags.includes('m')) candidate.kind = 'managed';
    // A global npm prefix the user owns. Homebrew's Cellar, Nix, Volta and mise's npm backend
    // keep their own records, so npm must not change their files behind their backs.
    else if (npm && !/\/Cellar\/|\/nix\/store\/|\/\.volta\/|\/mise\/installs\/npm-/u.test(real)) Object.assign(candidate, { kind: 'npm', prefix: npm[1] });
    else candidate.kind = 'other';
    found.push(candidate);
  }
  return found;
}

const supported = (candidate) => Boolean(candidate.version) && isSupportedVersion(candidate.version);

// What to do about Pi, read-only:
//   { use }     a supported Pi: the recorded one if still there, else the SSH PATH's, else the newest
//   { update }  none is supported, but an old one updates itself (managed, or npm the user owns)
//   { install } otherwise: Railyard installs its own. `old` is the version found, if any.
function selectPi(values, recorded = null) {
  const found = piCandidates(values.piFound, values.home, validPath(values.piHome) ? values.piHome : '');
  const usable = found.filter(supported);
  if (usable.length) {
    const kept = recorded && usable.find((candidate) => candidate.path === recorded.path);
    if (kept) return { use: kept };
    if (usable[0].onPath) return { use: usable[0] };
    return { use: usable.reduce((best, candidate) => compareVersions(parseVersion(candidate.version), parseVersion(best.version)) > 0 ? candidate : best) };
  }
  const old = found.find((candidate) => candidate.version);
  const update = found.find((candidate) => candidate.version && candidate.writable && (candidate.kind === 'managed' || (candidate.kind === 'npm' && validPath(candidate.prefix))));
  if (update) return { update, old };
  return { install: true, old };
}

const HOW = { npm: ' (installed with npm)', managed: ' (Pi’s installer)' };

// What the Pi step says it used or did. home shortens paths to ~.
function describePi(pi, alias, home = '') {
  if (pi.installed) return pi.from ? `Installed Pi ${pi.version} in ~/.railyard/pi, since Pi ${pi.from} could not be updated in place.` : `Installed Pi ${pi.version} in ~/.railyard/pi.`;
  if (pi.updated) return `Updated Pi on ${alias} from ${pi.from} to ${pi.version}.`;
  if (pi.source === 'railyard') return `Using Pi ${pi.version} that ${PRODUCT_NAME} installed.`;
  const shown = home && home.length > 1 && pi.path.startsWith(`${home}/`) ? `~${pi.path.slice(home.length)}` : pi.path;
  return `Using Pi ${pi.version} at ${shown}${HOW[pi.source] ?? ''}.`;
}

// The pinned release: version, integrity, npm spec and the release files, checked against
// their pinned hashes. Tests point RAILYARD_TEST_PI_DIST at a local folder (a file:// URL
// ending in /) holding release.json ({ version, integrity, tarball }), package.json and
// package-lock.json. Only file:// URLs are honored, and the tarball must be in that folder,
// so the override can never send a real install to another server.
function piRelease(env = process.env) {
  const override = env?.RAILYARD_TEST_PI_DIST;
  if (!override) {
    const files = JSON.parse(fs.readFileSync(PI_RELEASE.file, 'utf8'));
    return checkedRelease({ version: PI_RELEASE.version, integrity: PI_RELEASE.integrity, spec: PI_RELEASE.spec, packageJson: files['package.json'], packageLock: files['package-lock.json'],
      packageSha256: PI_RELEASE.packageSha256, lockSha256: PI_RELEASE.lockSha256 });
  }
  if (!/^file:\/\/\/[A-Za-z0-9._/-]{1,1000}\/$/u.test(override)) throw new Error('RAILYARD_TEST_PI_DIST must be a file:// folder URL ending in /.');
  const dir = fileURLToPath(override);
  const meta = JSON.parse(fs.readFileSync(join(dir, 'release.json'), 'utf8'));
  const packageJson = fs.readFileSync(join(dir, 'package.json'), 'utf8');
  const packageLock = fs.readFileSync(join(dir, 'package-lock.json'), 'utf8');
  if (typeof meta.tarball !== 'string' || !/^[A-Za-z0-9._-]{1,200}\.tgz$/u.test(meta.tarball)) throw new Error('RAILYARD_TEST_PI_DIST has no tarball.');
  return checkedRelease({ version: meta.version, integrity: meta.integrity, spec: join(dir, meta.tarball), packageJson, packageLock, packageSha256: sha256(packageJson), lockSha256: sha256(packageLock) });
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function checkedRelease(release) {
  if (!PI_VERSION_PATTERN.test(release.version) || !INTEGRITY_PATTERN.test(release.integrity) || !SPEC_PATTERN.test(release.spec)
    || !SHA256_PATTERN.test(release.packageSha256) || !SHA256_PATTERN.test(release.lockSha256)
    || sha256(release.packageJson) !== release.packageSha256 || sha256(release.packageLock) !== release.lockSha256) {
    throw new Error('The pinned Pi release does not match its hashes.');
  }
  // The lockfile installs exactly the pinned Pi package.
  const lock = JSON.parse(release.packageLock);
  const entry = lock.packages?.[`node_modules/${PACKAGE}`];
  if (lock.lockfileVersion !== 3 || entry?.version !== release.version || entry?.integrity !== release.integrity) throw new Error('The pinned Pi lockfile does not name the pinned Pi.');
  return Object.freeze(release);
}

// The JavaScript sent on stdin to `'<node>' - <op> <base64url JSON>`, run by the Node.js the
// setup chose. PAYLOAD (Railyard's pinned release files, for `install`) is prepended. Prints
// key=value lines only, never npm's or Pi's output.
//   busy            busy=<yes|no|unknown>: whether Pi works for someone in this host's relay
//                   (a turn, a commit message, Test Pi)
//   install         installs the pinned Pi in ~/.railyard/pi/<version> with `npm ci`
//   update-npm      the pinned Pi and every package of its lockfile (`npm ci`), put in place in
//                   the npm global prefix it came from
//   update-managed  Pi's own `pi update --self`
// Both updates hold the relay (no new Pi work) while they run, or print result=pi_busy.
const PI_HOST_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const op = process.argv[2];
const args = JSON.parse(Buffer.from(process.argv[3] || 'e30', 'base64url').toString('utf8'));
const home = process.env.HOME || require('node:os').homedir();
const base = path.join(home, '.railyard', 'pi');
const out = (values) => { for (const [key, value] of Object.entries(values)) process.stdout.write(key + '=' + value + '\n'); };
const PACKAGE = '@earendil-works/pi-coding-agent';

// A conversation with the relay on this host, if one runs: hello, then ask(send, answer) gets
// each response. done(value) ends it; with keep, the connection stays open (a Pi update holds
// the relay while it runs) and release() closes it later. No relay: done('none').
function relay(ask, done) {
  const net = require('node:net');
  const socket = net.createConnection(path.join(home, '.railyard', 'relay', 'relay.sock'));
  let buffer = '';
  let answered = false;
  const timer = setTimeout(() => finish('unknown'), 10000);
  // No process.exit: stdout may be a pipe that is written asynchronously (macOS).
  function finish(value, keep = false) {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    if (!keep) socket.destroy();
    done(value, () => socket.destroy());
  }
  const send = (id, type) => socket.write(JSON.stringify({ id, type }) + '\n');
  socket.on('error', (error) => finish(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(error.code) ? 'none' : 'unknown'));
  socket.on('close', () => finish('unknown'));
  socket.on('connect', () => socket.write(JSON.stringify({ id: 'hello', type: 'hello', protocol: args.protocol }) + '\n'));
  socket.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message;
      try { message = JSON.parse(line); } catch { return finish('unknown'); }
      if (message.type !== 'response') continue;
      if (message.id === 'hello') {
        if (!message.ok) return finish('unknown');
        ask(send, null, finish);
      } else ask(send, message, finish);
    }
  });
}
// Whether Pi works for someone (a turn, a commit message, Test Pi). A relay older than pi_busy
// is asked for its sessions instead.
function askBusy(send, message, finish) {
  if (!message) return send('busy', 'pi_busy');
  if (message.id === 'busy') {
    if (message.ok) return finish(message.data?.busy === false ? 'no' : 'yes');
    if (message.code !== 'unknown_request') return finish('unknown');
    return send('list', 'list_sessions');
  }
  if (message.id === 'list') {
    if (!message.ok || !Array.isArray(message.data?.sessions)) return finish('unknown');
    return finish(message.data.sessions.some((session) => session?.state === 'working') ? 'yes' : 'no');
  }
}
function busy() {
  relay(askBusy, (value) => out({ busy: value === 'none' ? 'no' : value }));
}
// Before Pi is updated in place: no Pi work may run, and none may start until the update ends.
// The relay holds new work while this connection is open (pi_hold), so the check and the update
// can't be raced. A relay older than pi_hold is only asked whether Pi is busy. Otherwise prints
// result=pi_busy and changes nothing.
function holdPi(update) {
  const run = (release) => {
    try { update(); } catch { out({ result: 'failed' }); }
    release();
  };
  relay((send, message, finish) => {
    if (!message) return send('hold', 'pi_hold');
    if (message.id === 'hold') {
      if (message.ok) return finish(message.data?.held === true ? 'held' : 'busy', message.data?.held === true);
      if (message.code !== 'unknown_request') return finish('unknown');
      return askBusy(send, null, finish);
    }
    askBusy(send, message, finish);
  }, (value, release) => {
    if (value === 'held' || value === 'none' || value === 'no') run(release);
    else out({ result: 'pi_busy' });
  });
}

// npm, run by this Node.js: the npm next to the given one if any, else the one next to this
// Node.js: in its prefix (<prefix>/lib/node_modules/npm), or an npm beside the node binary,
// links followed, both beside the real binary and beside the node path the setup chose.
// Homebrew's Node.js needs the latter: /opt/homebrew/bin/node -> ../Cellar/node/<v>/bin/node,
// whose prefix has no lib/node_modules, and Cellar/node/<v>/bin/npm ->
// /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js. Then Debian's and Ubuntu's packaged npm.
// npm's output is never printed; only a short reason for a failure.
function npmBeside(dir) {
  try {
    const real = fs.realpathSync(path.join(dir, 'npm'));
    const cli = path.basename(real) === 'npm-cli.js' ? real : path.join(path.dirname(real), 'npm-cli.js');
    return fs.statSync(cli).isFile() ? cli : null;
  } catch { return null; }
}
function npmCli(preferred) {
  const nodeDirs = [path.dirname(process.execPath)];
  if (typeof args.node === 'string' && args.node.startsWith('/')) {
    nodeDirs.push(path.dirname(args.node));
    try { nodeDirs.push(path.dirname(fs.realpathSync(args.node))); } catch {}
  }
  const candidates = [preferred, path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...nodeDirs.map(npmBeside), '/usr/share/nodejs/npm/bin/npm-cli.js'];
  return candidates.find((file) => file && fs.existsSync(file)) || null;
}
const nodeFirst = () => [path.dirname(args.node), path.dirname(process.execPath), process.env.PATH || '/usr/bin:/bin'].join(':');
function runNpm(cli, npmArgs, cwd) {
  const result = spawnSync(process.execPath, [cli, ...npmArgs], { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 9 * 60000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PATH: nodeFirst(), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', npm_config_progress: 'false' } });
  if (result.status === 0) return null;
  const text = String(result.stderr || '') + String(result.stdout || '');
  if (/EINTEGRITY/u.test(text)) return 'checksum';
  if (/ENOSPC/u.test(text)) return 'space';
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|network|socket hang up|E40[0-9]|E50[0-9]/u.test(text)) return 'download';
  return 'npm';
}
function piVersion(bin) {
  const result = spawnSync(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000, env: { ...process.env, PATH: nodeFirst() } });
  return result.status === 0 ? String(result.stdout).trim().split('\n')[0] : '';
}
// One of the app's folders: a real folder this user owns, created owner-only when missing.
// Otherwise prints result=unsafe (unsafe=<link|notdir|foreign>, unsafeDir=<name>) and returns
// false, and nothing is written there.
function railyardDir(dir, name) {
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(dir);
  const kind = stat.isSymbolicLink() ? 'link' : !stat.isDirectory() ? 'notdir' : stat.uid !== process.getuid() ? 'foreign' : null;
  if (!kind) return true;
  out({ result: 'unsafe', unsafe: kind, unsafeDir: name });
  return false;
}
// The host's setup lock and the watch for a closed connection, as RAILYARD_SESSION in
// electron/host-node.cjs does them for shell scripts (same folder, same process ID file).
let lockDir = null;
let watcher = null;
function lock() {
  const dir = path.join(home, '.railyard', '.setup.lock');
  const wait = Number(process.env.RAILYARD_SETUP_LOCK_WAIT_S) > 0 ? Number(process.env.RAILYARD_SETUP_LOCK_WAIT_S) : 60;
  for (let waited = 0; ;) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
      lockDir = dir;
      return true;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    let pid = 0;
    try { const text = fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim(); if (/^\d{1,10}$/u.test(text)) pid = Number(text); } catch {}
    let alive = false;
    if (pid > 1) { try { process.kill(pid, 0); alive = true; } catch (error) { alive = error.code === 'EPERM'; } }
    if (!alive && (pid || waited >= 3)) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
    if (++waited > wait) { out({ result: 'busy' }); return false; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
}
function watch() {
  // A shell beside this process writes an empty line every second; when the connection is
  // gone that fails, and it sends TERM to the session's process group (this Node.js and npm).
  watcher = require('node:child_process').spawn('/bin/sh', ['-c', "trap - TERM; while sleep 1; do (printf '\\n') 2>/dev/null || break; done; kill -TERM 0 2>/dev/null"], { stdio: ['ignore', 'inherit', 'ignore'] });
  watcher.unref();
}
process.on('exit', () => {
  try { watcher?.kill('SIGKILL'); } catch {}
  if (lockDir) fs.rmSync(lockDir, { recursive: true, force: true });
});
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, () => process.exit(1));
const railyardPiDir = () => railyardDir(path.dirname(base), '.railyard') && lock() && railyardDir(base, '.railyard/pi');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const sri = (data) => 'sha512-' + crypto.createHash('sha512').update(data).digest('base64');

function install() {
  if (sha256(PAYLOAD.packageJson) !== args.packageSha256 || sha256(PAYLOAD.packageLock) !== args.lockSha256) return out({ result: 'checksum' });
  const cli = npmCli(null);
  if (!cli) return out({ result: 'nonpm' });
  if (!railyardPiDir()) return;
  fs.chmodSync(path.dirname(base), 0o700);
  fs.chmodSync(base, 0o700);
  for (const name of fs.readdirSync(base)) if (name.startsWith('.stage-') || name === '.npm-cache') fs.rmSync(path.join(base, name), { recursive: true, force: true });
  const stage = path.join(base, '.stage-' + args.version + '-' + process.pid);
  const cache = path.join(base, '.npm-cache');
  const clean = () => { fs.rmSync(stage, { recursive: true, force: true }); fs.rmSync(cache, { recursive: true, force: true }); };
  fs.mkdirSync(stage, { mode: 0o700 });
  fs.writeFileSync(path.join(stage, 'package.json'), PAYLOAD.packageJson, { mode: 0o600 });
  fs.writeFileSync(path.join(stage, 'package-lock.json'), PAYLOAD.packageLock, { mode: 0o600 });
  // Pi's installer: npm ci with the release lockfile, no lifecycle scripts, no dev dependencies.
  const failed = runNpm(cli, ['ci', '--ignore-scripts', '--omit=dev', '--include=optional', '--no-fund', '--no-audit', '--loglevel=error', '--progress=false', '--cache', cache], stage);
  if (failed) { clean(); return out({ result: failed }); }
  const bin = path.join(stage, 'node_modules', '.bin', 'pi');
  let installed = '';
  try { installed = JSON.parse(fs.readFileSync(path.join(stage, 'node_modules', PACKAGE, 'package.json'), 'utf8')).version; } catch {}
  if (installed !== args.version || piVersion(bin) !== args.version) { clean(); return out({ result: 'broken' }); }
  const target = path.join(base, args.version);
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(stage, target);
  fs.rmSync(cache, { recursive: true, force: true });
  for (const old of args.remove || []) if (/^\d+\.\d+\.\d+$/u.test(old) && old !== args.version) fs.rmSync(path.join(base, old), { recursive: true, force: true });
  out({ result: 'ok', path: path.join(target, 'node_modules', '.bin', 'pi') });
}

// Updates an npm global Pi in place, with every package pinned: "npm ci" of Pi's release
// lockfile (as install() does, every download checked against its integrity) in a staging
// folder next to Pi's folder in that npm prefix, then laid out as "npm install -g" lays it out
// (the Pi package with every other package in its own node_modules), checked, and swapped in
// with two renames; the old folder is removed only after. Pi's bin links in <prefix>/bin are
// pointed at the new files when they point into Pi's folder. A layout the app can't reproduce
// exactly is refused (result=layout) before anything changes, and the app installs its own Pi.
class Layout extends Error {}
function updateNpm() {
  if (sha256(PAYLOAD.packageJson) !== args.packageSha256 || sha256(PAYLOAD.packageLock) !== args.lockSha256) return out({ result: 'checksum' });
  const cli = npmCli(path.join(args.prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  if (!cli) return out({ result: 'nonpm' });
  if (!railyardPiDir()) return;
  const scope = path.join(args.prefix, 'lib', 'node_modules', '@earendil-works');
  const target = path.join(scope, 'pi-coding-agent');
  const binDir = path.join(args.prefix, 'bin');
  let info = null;
  try { info = fs.lstatSync(target); } catch {}
  if (!info || !info.isDirectory()) return out({ result: 'layout' });
  for (const name of fs.readdirSync(scope)) if (/^\.pi-coding-agent-(?:update|old)-\d+$/u.test(name)) fs.rmSync(path.join(scope, name), { recursive: true, force: true });
  const stage = path.join(scope, '.pi-coding-agent-update-' + process.pid);
  const old = path.join(scope, '.pi-coding-agent-old-' + process.pid);
  const cache = path.join(base, '.npm-cache');
  const clean = () => { fs.rmSync(stage, { recursive: true, force: true }); fs.rmSync(cache, { recursive: true, force: true }); };
  fs.mkdirSync(stage, { mode: 0o700 });
  fs.writeFileSync(path.join(stage, 'package.json'), PAYLOAD.packageJson, { mode: 0o600 });
  fs.writeFileSync(path.join(stage, 'package-lock.json'), PAYLOAD.packageLock, { mode: 0o600 });
  const failed = runNpm(cli, ['ci', '--ignore-scripts', '--omit=dev', '--include=optional', '--no-fund', '--no-audit', '--loglevel=error', '--progress=false', '--cache', cache], stage);
  if (failed) { clean(); return out({ result: failed }); }
  const modules = path.join(stage, 'node_modules');
  const fresh = path.join(modules, PACKAGE);
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(fresh, 'package.json'), 'utf8')); } catch {}
  if (manifest?.version !== args.version) { clean(); return out({ result: 'broken' }); }
  // Pi's bins, checked: plain names, files inside Pi's folder.
  const bins = typeof manifest.bin === 'string' ? { pi: manifest.bin } : (manifest.bin && typeof manifest.bin === 'object' ? manifest.bin : {});
  for (const [name, file] of Object.entries(bins)) {
    const resolved = path.resolve(fresh, String(file));
    if (!/^[A-Za-z0-9._-]{1,64}$/u.test(name) || name.startsWith('.') || !resolved.startsWith(fresh + path.sep)) { clean(); return out({ result: 'layout' }); }
  }
  try {
    // Every other package of the lockfile goes into Pi's own node_modules, keeping its place
    // in the tree. A name already there would need npm's own hoisting: refused.
    const own = path.join(fresh, 'node_modules');
    const move = (from, to) => {
      if (fs.existsSync(to)) throw new Layout();
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    };
    for (const name of fs.readdirSync(modules)) {
      if (name === '.bin' || name === '.package-lock.json') continue;
      if (name.startsWith('@')) {
        for (const sub of fs.readdirSync(path.join(modules, name))) {
          if (name + '/' + sub !== PACKAGE) move(path.join(modules, name, sub), path.join(own, name, sub));
        }
      } else move(path.join(modules, name), path.join(own, name));
    }
  } catch (error) {
    clean();
    if (error instanceof Layout) return out({ result: 'layout' });
    throw error;
  }
  // The new Pi runs from where it is, with its packages laid out as they will be.
  if (bins.pi && piVersion(path.join(fresh, bins.pi)) !== args.version) { clean(); return out({ result: 'broken' }); }
  fs.renameSync(target, old);
  try {
    fs.renameSync(fresh, target);
  } catch (error) {
    fs.renameSync(old, target);
    clean();
    throw error;
  }
  for (const [name, file] of Object.entries(bins)) {
    const link = path.join(binDir, name);
    let current = null;
    try { current = fs.readlinkSync(link); } catch (error) { if (error.code !== 'ENOENT') continue; }
    // Only a link into Pi's folder (or none) is Pi's own to repoint.
    if (current !== null && !path.resolve(binDir, current).startsWith(target + path.sep)) continue;
    const temporary = link + '.railyard-' + process.pid;
    try {
      fs.mkdirSync(binDir, { recursive: true });
      fs.rmSync(temporary, { force: true });
      fs.symlinkSync(path.relative(binDir, path.join(target, file)), temporary);
      fs.renameSync(temporary, link);
      const mode = fs.statSync(path.join(target, file)).mode;
      fs.chmodSync(path.join(target, file), mode | 0o111);
    } catch { fs.rmSync(temporary, { force: true }); }
  }
  fs.rmSync(old, { recursive: true, force: true });
  clean();
  let installed = '';
  try { installed = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version; } catch {}
  if (installed !== args.version) return out({ result: 'broken' });
  out({ result: 'ok', version: installed });
}

function updateManaged() {
  if (!railyardDir(path.dirname(base), '.railyard') || !lock()) return;
  const result = spawnSync(args.pi, ['update', '--self'], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 9 * 60000, env: { ...process.env, PATH: nodeFirst() } });
  const version = piVersion(args.pi);
  out({ result: result.status === 0 && version ? 'ok' : 'failed', version });
}

try {
  if (op === 'busy') busy();
  else if (op === 'install') { watch(); install(); }
  else if (op === 'update-npm') { watch(); holdPi(updateNpm); }
  else if (op === 'update-managed') { watch(); holdPi(updateManaged); }
  else out({ result: 'failed' });
} catch {
  out({ result: 'failed' });
}
`;

// The remote command that runs PI_HOST_SCRIPT with an absolute node. Built only from fixed
// text, a validated node path, a fixed operation name and base64url JSON.
function piHostCommand(nodePath, op, args) {
  if (!['busy', 'install', 'update-npm', 'update-managed'].includes(op)) throw new Error('Unknown Pi operation.');
  if (!validPath(nodePath) || !nodePath.endsWith('/node')) throw new Error('Invalid Node.js path.');
  return `'${nodePath}' - ${op} ${Buffer.from(JSON.stringify(args)).toString('base64url')}`;
}

function piHostInput(payload = null) {
  return `const PAYLOAD = ${JSON.stringify(payload)};\n${PI_HOST_SCRIPT}`;
}

// How Railyard would install its own Pi on this host, read-only. Throws a HostError that
// explains why it can't.
function piInstallPlan(alias, values, node, release, HostError) {
  const nodeVersion = parseVersion(node?.version);
  if (!nodeVersion || !validPath(node.path)) throw new HostError(`${PRODUCT_NAME} needs Node.js on ${alias} before it can install Pi there. Retry to set up Node.js again.`, 'pi_install');
  if (compareVersions(nodeVersion, PI_MIN_NODE) < 0) {
    throw new HostError(`Pi needs Node.js 22.19 or newer, and the newest Node.js ${PRODUCT_NAME} found on ${alias} is ${node.version}. Install Node.js 22.19 or newer there (or remove the older one from the SSH PATH), then retry.`, 'pi_node');
  }
  const freeKb = /^\d{1,15}$/u.test(values.freeKb ?? '') ? Number(values.freeKb) : null;
  if (freeKb !== null && freeKb < PI_SPACE_NEEDED_KB) {
    throw new HostError(`${PRODUCT_NAME} needs about ${Math.round(PI_SPACE_NEEDED_KB / 1024)} MB free in your home folder on ${alias} to install Pi, and only ${Math.floor(freeKb / 1024)} MB is free. Free some space there, then retry.`, 'pi_space');
  }
  // Railyard's other Pi versions: the newest one stays, as a fallback; older ones go.
  const others = String(values.railyardPis ?? '').split(/\s+/u).filter((name) => PI_VERSION_PATTERN.test(name) && name !== release.version)
    .sort((a, b) => compareVersions(parseVersion(b), parseVersion(a)));
  return { version: release.version, remove: others.slice(1) };
}

// hosts.json's record of the Pi a host's relay runs: path, version, source, and whether
// Railyard installed it. Anything else is dropped.
const PI_SOURCES = new Set(['npm', 'managed', 'railyard', 'other']);
function piRecord(pi) {
  if (!pi || !validPiPath(pi.path) || typeof pi.version !== 'string' || !PI_VERSION_PATTERN.test(pi.version) || !PI_SOURCES.has(pi.source)) return undefined;
  return { path: pi.path, version: pi.version, source: pi.source, railyard: pi.source === 'railyard' };
}

module.exports = {
  PI_RELEASE, PI_CHECK_SCRIPT, PI_HOST_SCRIPT, PI_INSTALL_TIMEOUT_MS, PI_BUSY_TIMEOUT_MS, PI_SPACE_NEEDED_KB, PI_MIN_NODE, PACKAGE,
  piRelease, piCandidates, selectPi, describePi, piHostCommand, piHostInput, piInstallPlan, piRecord, validPiPath,
};
