// Reaches a remote host's relay through the system `ssh` program, so the user's
// ~/.ssh/config, keys, agent and known_hosts apply. ssh is always started with an argument
// array, never through a local shell, and runs non-interactively: password, two-factor and
// unknown-host prompts are never answered here. Railyard stores only the alias.
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { RelayClient, RelayError } = require('../relay/client.cjs');
const { VERSION_PATTERN } = require('../relay/protocol.cjs');
const { isSupportedVersion } = require('../runner/pi-runner.cjs');
const { NODE_CHECK_SCRIPT, NODE_INSTALL_SCRIPT, NODE_UPLOAD_COMMAND, NODE_INSTALL_TIMEOUT_MS, nodeRelease, selectNode, nodeInstallPlan, localArchive, relayCommand, validNodePath } = require('./host-node.cjs');
const { PI_CHECK_SCRIPT, PI_INSTALL_TIMEOUT_MS, PI_BUSY_TIMEOUT_MS, piRelease, selectPi, piHostCommand, piHostInput, piInstallPlan, validPiPath } = require('./host-pi.cjs');
const hostFixes = require('./host-fixes.cjs');
const { UNPACK_SCRIPT } = require('./relay-pty.cjs');
const maintenance = require('./host-maintenance.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const ALIAS_PATTERN = /^[A-Za-z0-9._@:-]{1,253}$/u;
// No agent, X11 or port forwarding, whatever ~/.ssh/config says: the host gets nothing of this computer's.
const SSH_OPTIONS = ['-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=20',
  '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes',
  // The first SetEnv wins, so one harmless value here overrides any SetEnv in ssh_config.
  '-o', 'SetEnv=RAILYARD=1'];

// ssh gets only what it needs to sign in. SendEnv in ssh_config cannot be cleared from the
// command line, but it can only send variables that exist, so local credentials such as
// provider API keys never reach the host.
const SSH_ENV_NAMES = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'SSH_AUTH_SOCK', 'KRB5CCNAME', 'XDG_RUNTIME_DIR']);
function sshEnv(env) {
  return Object.fromEntries(Object.entries(env ?? {}).filter(([name]) => SSH_ENV_NAMES.has(name) || name.startsWith('RAILYARD_')));
}
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const CHECK_TIMEOUT_MS = 45_000;
const UPLOAD_TIMEOUT_MS = 120_000;

// Rejects anything but a plain SSH alias or user@host before ssh runs. A leading "-" would
// be read by ssh as an option.
function validateAlias(alias) {
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias) || alias.startsWith('-')) {
    throw new HostError('Enter an SSH host alias or user@host, using only letters, digits and . _ @ : -', 'invalid_alias');
  }
  return alias;
}

class HostError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// Directories ssh's non-interactive PATH often misses (Homebrew, ~/.local/bin, Pi's own).
// The relay wrapper adds the same ones, so the check and the relay find the same programs.
const EXTRA_PATH = '$HOME/.pi/agent/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/bin:/opt/homebrew/bin:/usr/local/bin';

// Sent on stdin to `sh -s`. Prints key=value lines and nothing from the user's files.
const CHECK_SCRIPT = `
PATH="$PATH:${EXTRA_PATH}"; export PATH
os=$(uname -s 2>/dev/null); echo "os=$os"
echo "arch=$(uname -m 2>/dev/null)"
if [ "$os" = Darwin ]; then echo "osVersion=macOS $(sw_vers -productVersion 2>/dev/null)";
elif [ -r /etc/os-release ]; then echo "osVersion=$(. /etc/os-release && echo "$PRETTY_NAME")"; fi
if command -v node >/dev/null 2>&1; then echo "node=$(node --version 2>/dev/null | head -n 1)"; else echo "node="; fi
if command -v pi >/dev/null 2>&1; then echo "pi=$(pi --version 2>/dev/null | head -n 1)"; else echo "pi="; fi
echo "relay=$(cat "$HOME/.railyard/relay/current/VERSION" 2>/dev/null | head -n 1)"
echo "home=$HOME"
echo "uid=$(id -u 2>/dev/null)"
d="$HOME/.railyard/relay"
if [ -L "$d" ]; then echo "relayDir=link"
elif [ -d "$d" ]; then set -f; set -- $(ls -ldn "$d" 2>/dev/null); echo "relayDir=$1"; echo "relayOwner=$3"
elif [ -e "$d" ]; then echo "relayDir=other"
else echo "relayDir=missing"; fi
if [ "$os" = Linux ]; then
  echo "killUserProcesses=$(busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses 2>/dev/null)"
  echo "linger=$(loginctl show-user "$(id -u)" --property=Linger --value 2>/dev/null)"
fi
${NODE_CHECK_SCRIPT}${PI_CHECK_SCRIPT}`;

// Run as `sh -c '<this>' railyard-upload <version>`: writes the uploaded relay to a .partial file.
const UPLOAD_COMMAND = `sh -c 'umask 077 && d="$HOME/.railyard/relay/$1" && mkdir -p "$d" && cat > "$d/railyard-relay.cjs.partial"' railyard-upload`;

// macOS hosts: run as `sh -c '<this>' railyard-upload-pty <version>`, writes the uploaded
// node-pty pack (electron/relay-pty.cjs) next to the relay's .partial file.
const PTY_UPLOAD_COMMAND = `sh -c 'umask 077 && d="$HOME/.railyard/relay/$1" && mkdir -p "$d" && cat > "$d/node-pty.pack.partial"' railyard-upload-pty`;

// Sent on stdin to `sh -s -- <version> <sha256> <node> [<node-pty sha256>]`. Checks the
// upload's SHA-256 on the host with the Node.js the setup chose, deletes it on a mismatch. On a
// macOS host it then checks and unpacks the node-pty pack into <version>/node-pty (each file's
// SHA-256 too, spawn-helper made executable), deleting both uploads on a mismatch. Only then
// does it move the relay into place and point "current" at it with one rename, so a failed
// update never touches the previous version.
const FINALIZE_SCRIPT = `
umask 077
PATH="$PATH:${EXTRA_PATH}"; export PATH
version=$1; expected=$2; node=$3; pty=$4
base="$HOME/.railyard/relay"; dir="$base/$version"; partial="$dir/railyard-relay.cjs.partial"
actual=$("$node" -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$partial" 2>/dev/null) || actual=
if [ "$actual" != "$expected" ]; then rm -f "$partial" "$dir/node-pty.pack.partial"; echo "result=checksum"; exit 0; fi
if [ -n "$pty" ]; then
  "$node" - "$dir/node-pty.pack.partial" "$pty" "$dir/node-pty" >/dev/null 2>&1 <<'UNPACK'
${UNPACK_SCRIPT}
UNPACK
  case $? in
    0) ;;
    3) rm -f "$partial"; echo "result=checksum"; exit 0;;
    *) rm -f "$partial"; echo "result=failed"; exit 0;;
  esac
fi
mv -f "$partial" "$dir/railyard-relay.cjs" || { echo "result=failed"; exit 0; }
cat > "$dir/railyard-relay" <<'WRAPPER'
#!/bin/sh
PATH="$PATH:${EXTRA_PATH}"; export PATH
exec node "$(dirname "$0")/railyard-relay.cjs" "$@"
WRAPPER
chmod 700 "$dir/railyard-relay"
echo "$version" > "$dir/VERSION"
ln -s "$version" "$base/current.new.$$" && "$node" -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$base/current.new.$$" "$base/current" || { rm -f "$base/current.new.$$"; echo "result=failed"; exit 0; }
echo "result=ok"
`;

// The relay runs with the absolute Node.js path the setup chose (electron/host-node.cjs), so
// the SSH PATH no longer matters. `pi-setup` is followed by one of PI_SETUP_OPS; its request
// travels on stdin only.
const connectCommand = (nodePath, piPath = null) => relayCommand(nodePath, EXTRA_PATH, ['connect'], piPath);
const piSetupCommand = (nodePath, op, piPath = null) => relayCommand(nodePath, EXTRA_PATH, ['pi-setup', op], piPath);
// How often an update waiting for a running Pi turn asks the relay again.
const PI_WAIT_MS = 5_000;
// How long it waits in all before giving up with a message (a long turn, or a relay that never
// answers whether Pi is busy).
const PI_WAIT_LIMIT_MS = 15 * 60_000;
const PI_SETUP_OPS = new Set(['summary', 'export', 'apply']);
const PI_SETUP_TIMEOUT_MS = 60_000;
const PI_SETUP_MAX_OUTPUT = 4 * 1024 * 1024;

// `extra` options come first, so they win over SSH_OPTIONS and ssh_config (H4's host key check).
function sshArgs(alias, remoteCommand, configFile, extra = []) {
  return [...extra, ...SSH_OPTIONS, ...(configFile ? ['-F', configFile] : []), '--', validateAlias(alias), remoteCommand];
}

const hostKeyChanged = (alias) => new HostError(`WARNING: ${alias}'s host key has CHANGED since this computer last connected. This can mean someone is intercepting the connection (an attack). It can also mean ${alias} was reinstalled or its key was replaced. ${PRODUCT_NAME} never accepts a changed host key. Only if you know why it changed, remove the old key with ssh-keygen -R, then check again to compare the new key's fingerprint.`, 'host_key_changed');

// Turns an ssh failure into a message that says what to run. Raw ssh output is never shown.
function sshFailure(alias, stderr) {
  const text = String(stderr);
  const keyProblem = hostFixes.hostKeyProblem(text);
  if (keyProblem === 'changed') return hostKeyChanged(alias);
  if (keyProblem === 'unknown') {
    return new HostError(`${alias}'s host key is not trusted on this computer yet. Check its fingerprint and trust it, or run "ssh ${alias}" once in a terminal to check and accept it, then retry.`, 'host_key');
  }
  if (/Permission denied|Too many authentication failures|no matching host key type/iu.test(text)) {
    const error = new HostError(`${alias} did not accept ${PRODUCT_NAME}'s SSH sign-in. ${PRODUCT_NAME} uses your SSH keys and agent only, without passwords or two-factor prompts. Run "ssh ${alias}" in a terminal and set up key access, then retry.`, 'auth');
    // H5: only the method names the host listed, e.g. ['publickey', 'password'], to choose the fix.
    error.methods = require('./host-assist.cjs').authMethods(text);
    return error;
  }
  return new HostError(`${PRODUCT_NAME} could not reach ${alias}. Check the host name and your network, and that "ssh ${alias}" works in a terminal, then retry.`, 'unreachable');
}

function parseKeyValues(text) {
  const result = {};
  for (const line of String(text).split('\n')) {
    const match = /^([A-Za-z]{1,32})=(.{0,200})$/u.exec(line.trim());
    if (match) result[match[1]] = match[2].replace(/[^\x20-\x7e]/gu, '').trim();
  }
  return result;
}

// The host check, read step by step (electron/host-setup.cjs). Each throws a HostError naming
// the fix; the messages are R4.5's.
function checkPlatform(alias, values) {
  if (values.os !== 'Linux' && values.os !== 'Darwin') {
    throw new HostError(`${alias} is not a Linux or macOS machine. ${PRODUCT_NAME}'s relay supports only those.`, 'unsupported_os');
  }
}

function checkPi(alias, values) {
  if (!values.pi) throw new HostError(`Pi was not found on ${alias}. Install Pi there, and check that "ssh ${alias} pi --version" works.`, 'pi_missing');
  if (!isSupportedVersion(values.pi)) throw new HostError(`${alias} has Pi ${values.pi}, and ${PRODUCT_NAME} needs Pi 1.9.1 or newer. Update Pi there, then retry.`, 'pi_old');
}

function checkLinger(alias, values) {
  if (values.killUserProcesses === 'b true' && values.linger !== 'yes') {
    throw new HostError(`${alias} stops your processes when you log out, so remote work would stop whenever ${PRODUCT_NAME} disconnects. Run "loginctl enable-linger" on ${alias}, then retry.`, 'linger');
  }
}

// The relay refuses a relay folder that is not a plain folder of the user's, or that others
// can access (relay/files.cjs secureFolder). This reads the same facts before anything is
// installed. 'ok' (or missing), 'notdir', 'foreign' (another user's) or 'open' (the user's,
// but others can access it: the setup fixes that itself).
function relayFolderState(values) {
  const state = values.relayDir;
  if (!state || state === 'missing') return 'ok';
  if (state === 'link' || state === 'other' || !state.startsWith('d')) return 'notdir';
  if (values.uid && values.relayOwner && values.uid !== values.relayOwner) return 'foreign';
  if (/[^-]/u.test(state.slice(4, 10))) return 'open';
  return 'ok';
}

// Explains a relay folder the setup must not touch (H6: each case its own message). An open
// folder of the user's is worded exactly as a refusing relay would, for when it can't be fixed.
function checkRelayFolder(alias, values) {
  const home = values.home && values.home.startsWith('/') && values.home.length < 200 ? values.home.replace(/\/+$/u, '') : '~';
  const dir = `${home}/.railyard/relay`;
  const state = relayFolderState(values);
  if (state === 'notdir') throw new HostError(`${dir} on ${alias} is not a folder (it is a link or a file), so ${PRODUCT_NAME} won't use it or change it. Move it out of the way there, then retry.`, 'relay_not_folder');
  if (state === 'foreign') {
    throw new HostError(`${dir} on ${alias} belongs to another user, which can mean someone tampered with it, so the relay will not start there and ${PRODUCT_NAME} won't change it. Check who owns it (ls -ld ${dir}) and have it removed, then retry.`, 'foreign_folder');
  }
  if (state === 'open') throw new HostError(`The relay folder on ${alias} can be read by other users, so the relay will not start. ${dir} can be accessed by other users. Run "chmod 700 ${dir}" and retry.`, 'insecure_folder');
}

// Explains one of Railyard's folders that an install script refused to write in (result=unsafe):
// ~/.railyard, ~/.railyard/node or ~/.railyard/pi is a link, not a folder, or another user's.
const UNSAFE_DIRS = new Set(['.railyard', '.railyard/node', '.railyard/pi']);
function unsafeFolder(alias, values) {
  const dir = `~/${UNSAFE_DIRS.has(values.unsafeDir) ? values.unsafeDir : '.railyard'}`;
  if (values.unsafe === 'foreign') {
    return new HostError(`${dir} on ${alias} belongs to another user, which can mean someone tampered with it, so ${PRODUCT_NAME} won't install anything there or change it. Check who owns it (ls -ld ${dir}) and have it removed, then retry.`, 'foreign_folder');
  }
  return new HostError(`${dir} on ${alias} is not a folder (it is a link or a file), so ${PRODUCT_NAME} won't install anything there or change it. Move it out of the way there, then retry.`, 'not_folder');
}

// The host's setup lock was held by a live process for a minute (another computer's Railyard,
// or an install that hasn't yet noticed its connection closed).
const setupBusy = (alias) => new HostError(`Setup is already running for ${alias}, from another ${PRODUCT_NAME} or a connection that just closed. Wait a minute, then retry.`, 'setup_busy');

const factsOf = (values) => ({ os: values.os, osVersion: values.osVersion, arch: values.arch, node: values.node, pi: values.pi, relay: values.relay });
const lines = (stdout, key, max = 40) => String(stdout).split('\n').map((line) => new RegExp(`^${key}=(.{1,2200})$`, 'u').exec(line.trim())?.[1]).filter(Boolean).slice(0, max);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HOST_LOCKS = new Map();

class SshHost extends EventEmitter {
  // relay: { source, version, sha256 } of the bundled relay.
  // recordedNode: the Node.js hosts.json recorded for this host, preferred while it is still
  // there. nodeCacheDir: where this computer keeps the pinned Node.js archive it uploads.
  // recordedPi: the Pi hosts.json recorded for this host, preferred while it is still there
  // and supported.
  constructor({ id, alias, relay, sshPath = 'ssh', keyscanPath = 'ssh-keyscan', configFile = process.env.RAILYARD_SSH_CONFIG || undefined, env = process.env, recordedNode = null, nodeCacheDir = null, recordedPi = null, extensions = false }) {
    super();
    this.id = id;
    this.alias = validateAlias(alias);
    this.relay = relay;
    this.sshPath = sshPath;
    this.keyscanPath = keyscanPath;
    this.configFile = configFile;
    this.env = env;
    this.client = null;
    this.child = null;
    this.facts = null;
    this.hello = null;
    this.recordedNode = recordedNode;
    this.nodeCacheDir = nodeCacheDir;
    // The Node.js the relay runs with: { path, version, source, installed }.
    this.node = null;
    this.recordedPi = recordedPi;
    // K3: the host's "Load Pi extensions" setting, sent to the relay on each connect.
    this.extensions = extensions === true;
    // The Pi the relay runs: { path, version, source, onPath, installed, updated, from }.
    this.pi = null;
    // The ssh processes of run() still going.
    this.runs = new Set();
  }

  cancelledError() {
    return new HostError(`Connecting to ${this.alias} was cancelled.`, 'cancelled');
  }

  // One setup, install or removal at a time per host in this process (hosts by ID, else alias),
  // whichever SshHost runs it. Others wait their turn. The host keeps its own lock too.
  async withHostLock(fn) {
    const key = this.id ?? this.alias;
    const previous = HOST_LOCKS.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const mine = previous.then(() => gate);
    HOST_LOCKS.set(key, mine);
    await previous;
    try {
      if (this.cancelled) throw this.cancelledError();
      return await fn();
    } finally {
      release();
      if (HOST_LOCKS.get(key) === mine) HOST_LOCKS.delete(key);
    }
  }

  // Runs one remote command with `input` on stdin. stdout is kept up to `maxStdout` bytes;
  // `truncated` says whether there was more.
  // Each run's ssh is tracked until it ends, so cancel() and close() stop it: killing ssh
  // closes the session, and the host-side install scripts stop when their output closes
  // (RAILYARD_SESSION in electron/host-node.cjs).
  run(remoteCommand, input, timeout = CHECK_TIMEOUT_MS, maxStdout = 65_536) {
    if (this.cancelled) return Promise.reject(this.cancelledError());
    return new Promise((resolve, reject) => {
      const child = spawn(this.sshPath, sshArgs(this.alias, remoteCommand, this.configFile), { stdio: ['pipe', 'pipe', 'pipe'], env: sshEnv(this.env), windowsHide: true });
      this.runs.add(child);
      child.stop = () => {
        clearTimeout(timer);
        child.kill('SIGTERM');
        child.stdout.destroy();
        child.stderr.destroy();
        reject(this.cancelledError());
      };
      const chunks = [];
      let size = 0;
      let truncated = false;
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        reject(new HostError(`${this.alias} did not answer in time. Check that "ssh ${this.alias}" works in a terminal, then retry.`, 'timeout'));
      }, timeout);
      child.stdout.on('data', (chunk) => {
        if (size + chunk.length > maxStdout) { truncated = true; chunk = chunk.subarray(0, Math.max(0, maxStdout - size)); }
        size += chunk.length;
        if (chunk.length) chunks.push(chunk);
      });
      child.stderr.on('data', (chunk) => { if (stderr.length < 65_536) stderr += chunk; });
      child.on('error', () => { clearTimeout(timer); this.runs.delete(child); reject(new HostError(`${PRODUCT_NAME} could not run ssh. Install OpenSSH on this computer, then retry.`, 'no_ssh')); });
      child.on('close', (code) => {
        clearTimeout(timer);
        this.runs.delete(child);
        if (code === 255) reject(sshFailure(this.alias, stderr));
        else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), truncated });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  // The short check, read-only: OS, architecture, Node, Pi, the installed relay version and
  // the relay folder's owner and mode. Returns the raw values; the setup steps judge them.
  async probe() {
    const { stdout } = await this.run('sh -s', CHECK_SCRIPT);
    const values = parseKeyValues(stdout);
    // Every Node.js candidate found, as "<version> <path>" (electron/host-node.cjs), and every
    // Pi, as "<version>|<flags>|<path>|<real path>" (electron/host-pi.cjs).
    values.nodeFound = lines(stdout, 'nodeFound').filter((line) => line.length <= 1100);
    values.piFound = lines(stdout, 'piFound');
    this.facts = factsOf(values);
    // A run that probes again (after installing Node.js) keeps what it chose.
    if (this.node) this.facts = { ...this.facts, node: this.node.version, nodePath: this.node.path };
    if (this.pi) this.facts = { ...this.facts, pi: this.pi.version, piPath: this.pi.path };
    return values;
  }

  // The short check, judged: throws the first failure, as before the setup steps existed.
  // Finds a usable Node.js, or installs Railyard's own.
  // Finds a supported Pi, or updates the old one or installs Railyard's own.
  async check() {
    let values = await this.probe();
    checkPlatform(this.alias, values);
    if (!this.findNode(values)) {
      await this.installNode(values);
      // Look again: a Pi that needs Node.js may only now run.
      values = await this.probe();
    }
    if (!this.findPi(values)) await this.fixPi(values);
    checkLinger(this.alias, values);
    return this.facts;
  }

  // Read-only: the Node.js to use from what the host check found, or null when none is new
  // enough. Remembers the choice.
  findNode(values) {
    this.node ??= selectNode(values, this.recordedNode);
    if (this.node) this.facts = { ...this.facts, node: this.node.version, nodePath: this.node.path };
    return this.node;
  }

  // Read-only: how Railyard's own Node.js would be installed. Throws when it can't be.
  nodeInstallPlan(values) {
    let release;
    try { release = nodeRelease(this.env); } catch { throw new HostError(`${PRODUCT_NAME}’s pinned Node.js release could not be read.`, 'bundle'); }
    return nodeInstallPlan(this.alias, values, release, HostError);
  }

  // Installs Railyard's pinned Node.js in ~/.railyard/node/<version>/. The host downloads it
  // when it can; otherwise (no curl or wget, no hash tool, or the download fails) this
  // computer downloads it, or uses its checked copy, and uploads it over ssh. The host checks
  // the SHA-256 either way before unpacking.
  async installNode(values) {
    const plan = this.nodeInstallPlan(values);
    const install = async (mode) => {
      const { stdout } = await this.run(`sh -s -- ${mode} ${plan.version} ${plan.file} ${plan.sha256} ${plan.url}${plan.remove.map((name) => ` ${name}`).join('')}`, NODE_INSTALL_SCRIPT, NODE_INSTALL_TIMEOUT_MS);
      return parseKeyValues(stdout);
    };
    let result = plan.hostDownload ? await install('download') : { result: 'nodl' };
    let uploaded = false;
    if (result.result === 'nodl' || result.result === 'download') {
      const archive = await localArchive(plan, this.nodeCacheDir, this.alias, HostError);
      const upload = await this.run(`${NODE_UPLOAD_COMMAND} ${plan.file}`, archive, NODE_INSTALL_TIMEOUT_MS);
      const uploadResult = parseKeyValues(upload.stdout);
      if (uploadResult.result === 'unsafe') throw unsafeFolder(this.alias, uploadResult);
      if (upload.code !== 0) throw new HostError(`${PRODUCT_NAME} could not copy Node.js to ${this.alias}. Check that your home folder there is writable, then retry.`, 'node_install');
      uploaded = true;
      result = await install('uploaded');
    }
    if (result.result === 'unsafe') throw unsafeFolder(this.alias, result);
    if (result.result === 'busy') throw setupBusy(this.alias);
    if (result.result === 'checksum') {
      throw new HostError(uploaded
        ? `The Node.js archive copied to ${this.alias} was damaged in transfer and was deleted. Retry to copy it again.`
        : `The Node.js archive downloaded on ${this.alias} did not match ${PRODUCT_NAME}'s pinned checksum, so it was deleted. Retry; if it happens again, something on that network may be changing downloads.`, 'node_checksum');
    }
    if (result.result !== 'ok' || !validNodePath(result.path)) {
      throw new HostError(`${PRODUCT_NAME} could not install Node.js ${plan.version} in ~/.railyard/node on ${this.alias}. Check that your home folder there is writable, then retry.`, 'node_install');
    }
    this.node = { path: result.path, version: plan.version, source: 'railyard', installed: true, uploaded };
    this.facts = { ...this.facts, node: plan.version, nodePath: result.path };
    return this.node;
  }

  // Read-only: the supported Pi to use from what the host check found, or null when there is
  // none. Remembers the choice.
  findPi(values) {
    if (!this.pi) {
      const { use } = selectPi(values, this.recordedPi);
      if (use) this.pi = { path: use.path, version: use.version, source: use.kind, onPath: use.onPath };
    }
    if (this.pi) this.facts = { ...this.facts, pi: this.pi.version, piPath: this.pi.path };
    return this.pi;
  }

  // Read-only: what fixPi would do, { update } or { install, plan }. Throws a HostError when
  // Railyard can do neither.
  piPlan(values) {
    const choice = selectPi(values, this.recordedPi);
    if (choice.use) return choice;
    let release;
    try { release = piRelease(this.env); } catch { throw new HostError(`${PRODUCT_NAME}’s pinned Pi release could not be read. Reinstall ${PRODUCT_NAME}.`, 'bundle'); }
    // The update may fail, and then Railyard installs its own, so that must be possible too.
    let plan = null;
    let planError = null;
    try { plan = piInstallPlan(this.alias, values, this.node, release, HostError); } catch (error) { planError = error; }
    if (!choice.update && planError) throw planError;
    return { ...choice, release, plan, planError };
  }

  // Updates an old self-updating Pi in place, after any running Pi turn on the host has
  // finished; otherwise, or when the update fails, installs Railyard's pinned Pi in
  // ~/.railyard/pi/<version>/. onWait(note) reports the wait for a running turn.
  // The wait is bounded (PI_WAIT_LIMIT_MS) and ends at once on cancel(), also without a
  // stopIfCancelled (the Pi setup copy's prepareRelay). The update itself checks again on the
  // host and holds the relay's new Pi work while it runs; if Pi got busy in between, it waits
  // again.
  async fixPi(values, { onWait = () => {}, stopIfCancelled = () => {} } = {}) {
    const choice = this.piPlan(values);
    if (choice.use) return this.findPi(values);
    if (choice.update) {
      const stop = () => {
        if (this.cancelled) throw this.cancelledError();
        stopIfCancelled();
      };
      const limit = Number(this.env?.RAILYARD_PI_WAIT_LIMIT_MS) > 0 ? Number(this.env.RAILYARD_PI_WAIT_LIMIT_MS) : PI_WAIT_LIMIT_MS;
      const deadline = Date.now() + limit;
      let updated = null;
      for (;;) {
        await this.waitForIdlePi(onWait, stop, deadline);
        updated = await this.updatePi(choice.update, choice.release).catch((error) => {
          if (['cancelled', 'not_folder', 'foreign_folder', 'setup_busy', 'pi_busy_again'].includes(error?.code)) throw error;
          return null;
        }).catch((error) => {
          if (error?.code !== 'pi_busy_again') throw error;
          return 'again';
        });
        if (updated !== 'again') break;
        onWait(`Pi on ${this.alias} started working just before the update, so ${PRODUCT_NAME} waits again.`);
      }
      if (updated) return updated;
      if (choice.planError) throw choice.planError;
    }
    return this.installPi(choice.plan, choice.release, choice.old?.version ?? null, Boolean(choice.update));
  }

  // Asks the host's relay, if one runs, whether Pi works for someone there (a turn, a commit
  // message, Test Pi), and waits while it does or can't tell, until the deadline. Returns at
  // once when no relay runs.
  async waitForIdlePi(onWait, stop, deadline) {
    const wait = Number(this.env?.RAILYARD_PI_WAIT_MS) > 0 ? Number(this.env.RAILYARD_PI_WAIT_MS) : PI_WAIT_MS;
    for (let waited = false; ; waited = true) {
      stop();
      const { stdout } = await this.run(piHostCommand(this.nodePath(), 'busy', { protocol: require('../relay/protocol.cjs').PROTOCOL_VERSION }), piHostInput(), PI_BUSY_TIMEOUT_MS);
      const busy = parseKeyValues(stdout).busy;
      if (busy === 'no') return waited;
      if (Date.now() >= deadline) {
        const minutes = Math.max(1, Math.round((this.env?.RAILYARD_PI_WAIT_LIMIT_MS ? Number(this.env.RAILYARD_PI_WAIT_LIMIT_MS) : PI_WAIT_LIMIT_MS) / 60_000));
        throw new HostError(`${PRODUCT_NAME} could not update Pi on ${this.alias}: Pi there was still busy, or its relay did not say, after waiting ${minutes === 1 ? 'a minute' : `${minutes} minutes`}. Let it finish (or stop it), then retry.`, 'pi_busy');
      }
      onWait(`Waiting for the running Pi turn on ${this.alias} to finish before updating Pi.`);
      await this.pause(Math.min(wait, Math.max(0, deadline - Date.now())), stop);
    }
  }

  // Sleeps up to ms, checking stop() every 100 ms, so cancel() ends it at once.
  async pause(ms, stop) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      stop();
      await sleep(Math.min(100, end - Date.now()));
    }
    stop();
  }

  async updatePi(candidate, release) {
    // The update asks the host's relay (protocol) to hold new Pi work while it runs.
    const { PROTOCOL_VERSION: protocol } = require('../relay/protocol.cjs');
    const command = candidate.kind === 'managed'
      ? piHostCommand(this.nodePath(), 'update-managed', { node: this.nodePath(), pi: candidate.path, protocol })
      : piHostCommand(this.nodePath(), 'update-npm', { node: this.nodePath(), prefix: candidate.prefix, version: release.version, packageSha256: release.packageSha256, lockSha256: release.lockSha256, protocol });
    // The npm update installs Pi's whole release lockfile, like Railyard's own install.
    const { stdout } = await this.run(command, piHostInput(candidate.kind === 'managed' ? null : { packageJson: release.packageJson, packageLock: release.packageLock }), PI_INSTALL_TIMEOUT_MS);
    const result = parseKeyValues(stdout);
    if (result.result === 'unsafe') throw unsafeFolder(this.alias, result);
    if (result.result === 'busy') throw setupBusy(this.alias);
    // Pi started working after the wait: nothing was changed, and fixPi waits again.
    if (result.result === 'pi_busy') throw new HostError(`Pi on ${this.alias} is working.`, 'pi_busy_again');
    if (result.result !== 'ok' || !isSupportedVersion(result.version ?? '')) return null;
    this.pi = { path: candidate.path, version: result.version, source: candidate.kind, onPath: candidate.onPath, updated: true, from: candidate.version };
    this.facts = { ...this.facts, pi: this.pi.version, piPath: this.pi.path };
    return this.pi;
  }

  async installPi(plan, release, oldVersion, afterFailedUpdate) {
    const args = { node: this.nodePath(), version: plan.version, packageSha256: release.packageSha256, lockSha256: release.lockSha256, remove: plan.remove };
    const { stdout } = await this.run(piHostCommand(this.nodePath(), 'install', args), piHostInput({ packageJson: release.packageJson, packageLock: release.packageLock }), PI_INSTALL_TIMEOUT_MS);
    const result = parseKeyValues(stdout);
    const failures = {
      nonpm: [`${PRODUCT_NAME} could not install Pi on ${this.alias}: the Node.js it uses there (${this.node?.version}) has no npm next to it. Install Node.js 22.19 or newer with npm there, then retry.`, 'pi_install'],
      download: [`${PRODUCT_NAME} could not download Pi's packages on ${this.alias}: npm there could not reach the npm registry. Check that host's internet access (and its npm proxy or registry settings in ~/.npmrc), then retry.`, 'pi_download'],
      checksum: [`A Pi package downloaded on ${this.alias} did not match ${PRODUCT_NAME}'s pinned integrity hash, so nothing was installed. Retry; if it happens again, something on that network may be changing downloads.`, 'pi_checksum'],
      space: [`${this.alias} ran out of disk space while installing Pi. Free some space in your home folder there, then retry.`, 'pi_space'],
    };
    if (result.result === 'unsafe') throw unsafeFolder(this.alias, result);
    if (result.result === 'busy') throw setupBusy(this.alias);
    if (failures[result.result]) throw new HostError(...failures[result.result]);
    if (result.result !== 'ok' || !validPiPath(result.path)) {
      throw new HostError(`${PRODUCT_NAME} could not install Pi ${plan.version} in ~/.railyard/pi on ${this.alias}. Check that your home folder there is writable, then retry.`, 'pi_install');
    }
    this.pi = { path: result.path, version: plan.version, source: 'railyard', onPath: false, installed: true, ...(afterFailedUpdate && oldVersion ? { from: oldVersion } : {}) };
    this.facts = { ...this.facts, pi: this.pi.version, piPath: this.pi.path };
    return this.pi;
  }

  // Uploads the bundled relay when the host has none or a different version. A macOS host also
  // gets node-pty next to it (electron/relay-pty.cjs), whose terminals can't use `script`.
  async install() {
    if (this.facts?.relay === this.relay.version) return { uploaded: false };
    const { version, sha256, source } = this.relay;
    if (!VERSION_PATTERN.test(version) || !SHA256_PATTERN.test(sha256)) throw new HostError(`${PRODUCT_NAME}’s bundled relay is invalid. Reinstall ${PRODUCT_NAME}.`, 'bundle');
    const pty = this.facts?.os === 'Darwin' ? this.relay.nodePty : null;
    if (this.facts?.os === 'Darwin' && (!Buffer.isBuffer(pty?.pack) || !SHA256_PATTERN.test(pty.sha256 ?? ''))) {
      throw new HostError(`This copy of ${PRODUCT_NAME} is missing the terminal support it installs on macOS hosts (node-pty). Reinstall ${PRODUCT_NAME}.`, 'bundle');
    }
    // H6: a copy damaged in transfer is deleted on the host and copied once more by itself.
    let result;
    for (let attempt = 0; attempt < 2; attempt++) {
      const upload = await this.run(`${UPLOAD_COMMAND} ${version}`, source, UPLOAD_TIMEOUT_MS);
      if (upload.code !== 0) throw new HostError(`${PRODUCT_NAME} could not copy its relay to ${this.alias}. Check that your home folder there is writable, then retry.`, 'upload');
      if (pty) {
        const ptyUpload = await this.run(`${PTY_UPLOAD_COMMAND} ${version}`, pty.pack, UPLOAD_TIMEOUT_MS);
        if (ptyUpload.code !== 0) throw new HostError(`${PRODUCT_NAME} could not copy its relay to ${this.alias}. Check that your home folder there is writable, then retry.`, 'upload');
      }
      const { stdout } = await this.run(`sh -s -- ${version} ${sha256} '${this.nodePath()}'${pty ? ` ${pty.sha256}` : ''}`, FINALIZE_SCRIPT);
      result = parseKeyValues(stdout).result;
      if (result !== 'checksum') break;
    }
    if (result === 'checksum') {
      throw new HostError(`The relay copied to ${this.alias} was damaged in transfer twice, so ${PRODUCT_NAME} deleted it there and kept the previous relay. Something between this computer and ${this.alias} may be changing data. Check the connection, then retry.`, 'checksum');
    }
    if (result !== 'ok') throw new HostError(`${PRODUCT_NAME} could not install its relay on ${this.alias}. Check that your home folder there is writable, then retry.`, 'install');
    this.facts = { ...this.facts, relay: version };
    return { uploaded: true };
  }

  // ---- H6: the relay folder, a relay that won't start, removal ------------------------

  // The automatic fix for a relay folder the user owns that others can access.
  async fixRelayFolder() {
    const { stdout } = await this.run('sh -s', maintenance.RELAY_FOLDER_FIX_SCRIPT);
    const result = parseKeyValues(stdout).result;
    if (result !== 'ok') {
      throw new HostError(`${PRODUCT_NAME} could not close ~/.railyard/relay on ${this.alias} to other users. Run "chmod -R go-rwx ~/.railyard/relay" there, then retry.`, 'insecure_folder');
    }
  }

  // The last lines of the relay's log on the host, cleaned for display. [] when there is none.
  async relayLog() {
    try {
      const { stdout } = await this.run('sh -s', maintenance.RELAY_LOG_SCRIPT, CHECK_TIMEOUT_MS, 64 * 1024);
      return maintenance.cleanLogLines(stdout);
    } catch { return []; }
  }

  // Starts the relay and says hello. A relay that doesn't start is started once more; if it
  // still doesn't, the error carries the last lines of relay.log (`log`).
  async startRelay(stopIfCancelled = () => {}) {
    const startFailure = (error) => error instanceof HostError && (error.code === 'relay_unavailable' || error.code === 'closed');
    try {
      return await this.openRelay(stopIfCancelled);
    } catch (error) {
      if (!startFailure(error)) throw error;
    }
    stopIfCancelled();
    await sleep(500);
    try {
      return await this.openRelay(stopIfCancelled);
    } catch (error) {
      if (!startFailure(error)) throw error;
      const failure = new HostError(`The relay on ${this.alias} did not start, even after a second try. The last lines of ~/.railyard/relay/relay.log there are below; the log never holds prompts or replies. Fix what it shows, then retry.`, 'relay_start');
      failure.log = await this.relayLog();
      throw failure;
    }
  }

  // Stops the relay (with its terminals and Pi) and deletes ~/.railyard on the host. Returns
  // { removed: true, existed } or throws a HostError saying why nothing was removed.
  async removeRailyard() {
    this.close();
    // The host's lock may make it wait up to a minute for an install still running there.
    const { stdout } = await this.withHostLock(() => this.run('sh -s', maintenance.REMOVE_SCRIPT, 120_000));
    const result = parseKeyValues(stdout).result;
    if (result === 'ok' || result === 'missing') return { removed: true, existed: result === 'ok' };
    throw new HostError(maintenance.removeFailure(result, this.alias), `remove_${['link', 'notdir', 'foreign', 'running', 'busy', 'failed'].includes(result) ? result : 'failed'}`);
  }

  // H6, over the open relay connection: how Pi's environment was resolved, resolving it again,
  // and Test Pi. A relay without these features gets a clear message.
  needsFeature(feature) {
    const features = this.hello?.features;
    if (!Array.isArray(features) || !features.includes(feature)) {
      throw new HostError(`The relay running on ${this.alias} is an older version without this. It updates itself once nothing is running there: let Pi finish, then disconnect and reconnect.`, 'relay_outdated');
    }
  }

  async environmentStatus() {
    if (!this.connected || !this.hello?.features?.includes?.('shell_env')) return null;
    return maintenance.checkEnvironment(await this.request('environment', {}, 30_000));
  }

  async reloadEnvironment() {
    this.needsFeature('shell_env');
    const environment = maintenance.checkEnvironment(await this.request('reload_environment', {}, 60_000));
    if (!environment) throw invalidResponse('environment status');
    return environment;
  }

  async testPi() {
    this.needsFeature('test_pi');
    const result = maintenance.checkTestPi(await this.request('test_pi', {}, 120_000));
    if (!result) throw invalidResponse('Pi test result');
    return result;
  }

  // ---- One-click fixes (H4, electron/host-fixes.cjs) ---------------------------------

  // Runs a local program with an argument array and returns { code, stdout, stderr }.
  // ssh's output here is only parsed, never shown or logged.
  runLocal(command, args, timeout = CHECK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: sshEnv(this.env), windowsHide: true });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new HostError(`${this.alias} did not answer in time. Check that "ssh ${this.alias}" works in a terminal, then retry.`, 'timeout')); }, timeout);
      child.stdout.on('data', (chunk) => { if (stdout.length < 262_144) stdout += chunk; });
      child.stderr.on('data', (chunk) => { if (stderr.length < 262_144) stderr += chunk; });
      child.on('error', () => { clearTimeout(timer); reject(new HostError(`${PRODUCT_NAME} could not run ${command}. Install OpenSSH on this computer, then retry.`, 'no_ssh')); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
  }

  // Connects once and runs `true`, with `extra` ssh options first.
  sshOnce(extra) {
    return this.runLocal(this.sshPath, sshArgs(this.alias, 'true', this.configFile, extra));
  }

  // What ssh's configuration says about this alias: host name, port, known_hosts files, proxy.
  async sshConfig() {
    const { code, stdout } = await this.runLocal(this.sshPath, ['-G', ...(this.configFile ? ['-F', this.configFile] : []), '--', this.alias]);
    const config = hostFixes.parseSshConfig(stdout);
    if (code !== 0 || !hostFixes.HOSTNAME_PATTERN.test(config.hostname) || !config.port) {
      throw new HostError(`${PRODUCT_NAME} could not read the SSH settings for ${this.alias}. Check that "ssh ${this.alias}" works in a terminal, then retry.`, 'host_key_scan');
    }
    return config;
  }

  // 'trusted' (ssh accepted the host key; sign-in may still fail), 'unknown' or 'changed'.
  // Throws the usual failure when the host can't be reached.
  async hostKeyState() {
    const { code, stderr } = await this.sshOnce([]);
    if (code !== 255) return 'trusted';
    const problem = hostFixes.hostKeyProblem(stderr);
    if (problem) return problem;
    const failure = sshFailure(this.alias, stderr);
    if (failure.code === 'auth') return 'trusted';
    throw failure;
  }

  // Fetches an UNKNOWN host key with ssh-keyscan, for the user to compare. Returns
  // { trusted: true } when ssh already trusts it, else { hostname, port, keys } where each key
  // has { type, name, key, fingerprint }. A changed key is refused.
  async scanHostKey() {
    const state = await this.hostKeyState();
    if (state === 'trusted') return { trusted: true };
    if (state === 'changed') throw hostKeyChanged(this.alias);
    const config = await this.sshConfig();
    if (config.proxy) {
      throw new HostError(`${PRODUCT_NAME} can't fetch ${this.alias}'s host key itself: ssh reaches it through a jump host or proxy. Run "ssh ${this.alias}" once in a terminal to check and accept the key, then retry.`, 'host_key_proxy');
    }
    const { stdout } = await this.runLocal(this.keyscanPath, ['-T', String(hostFixes.SCAN_TIMEOUT_S), '-p', String(config.port), '--', config.hostname], (hostFixes.SCAN_TIMEOUT_S + 5) * 1000);
    const keys = hostFixes.parseKeyscan(stdout);
    if (!keys.length) throw new HostError(`${PRODUCT_NAME} could not fetch ${this.alias}'s host key from ${config.hostname} port ${config.port}. Check the host name and your network, then retry.`, 'host_key_scan');
    return { hostname: config.hostname, port: config.port, keys };
  }

  // Trusts a host key the user accepted after seeing `scan`'s fingerprints. Connects once with
  // StrictHostKeyChecking=yes and a private temporary known_hosts file holding exactly those
  // keys, so ssh refuses any other key and writes no known_hosts file of the user's. Only when
  // that connection verified one of them does Railyard append that one key to the known_hosts
  // file ssh -G names (hashed if HashKnownHosts is on). Returns the accepted { type, fingerprint }.
  async acceptHostKey(scan) {
    const state = await this.hostKeyState();
    if (state === 'changed') throw hostKeyChanged(this.alias);
    if (state === 'trusted') return { already: true };
    const mismatch = () => new HostError(`${this.alias} now presents a host key that is not the one ${PRODUCT_NAME} showed you, so nothing was trusted. This can mean someone is intercepting the connection. Check again to fetch and compare its key.`, 'host_key_mismatch');
    const config = await this.sshConfig();
    const file = hostFixes.userKnownHostsFile(config);
    if (!file) throw new HostError(`${PRODUCT_NAME} can't tell which known_hosts file ssh uses for ${this.alias} (UserKnownHostsFile in your SSH config), so nothing was trusted. Run "ssh ${this.alias}" once in a terminal to check and accept the key, then retry.`, 'host_key_file');
    const check = hostFixes.checkKnownHosts(scan.keys);
    let verified;
    try {
      const { code, stderr } = await this.sshOnce(['-v', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${check.file}`, '-o', 'GlobalKnownHostsFile=/dev/null',
        '-o', `HostKeyAlias=${hostFixes.CHECK_ALIAS}`, '-o', 'CheckHostIP=no', '-o', 'UpdateHostKeys=no']);
      if (code === 255 && hostFixes.hostKeyProblem(stderr)) throw mismatch();
      if (code === 255 && sshFailure(this.alias, stderr).code !== 'auth') throw sshFailure(this.alias, stderr);
      // ssh accepted the host's key against the temporary file, so it is one of the shown keys:
      // -v names which one.
      const used = hostFixes.serverKeyFingerprint(stderr);
      verified = used && scan.keys.find((key) => key.fingerprint === used.fingerprint);
      if (!verified) throw mismatch();
    } finally {
      check.remove();
    }
    try {
      hostFixes.appendKnownHost(file, hostFixes.knownHostsLine(hostFixes.knownHostsName(config), verified, config.hashKnownHosts));
    } catch {
      throw new HostError(`${PRODUCT_NAME} checked ${this.alias}'s host key but could not add it to ${file}. Check that file's permissions, then retry.`, 'host_key_file');
    }
    return { type: verified.type, fingerprint: verified.fingerprint };
  }

  // The assisted command for a changed host key: ssh-keygen -R for the file ssh uses.
  async hostKeyRemoval() {
    try { return (await this.assistedCommand('remove_host_key')).display; } catch { return null; }
  }

  // Asks logind on the host to keep the user's processes after logout, without sudo or a
  // password. Returns { enabled: true }, or { enabled: false, user, command } with the user
  // (name, else ID) and the assisted sudo command run on the host through ssh -t (both null
  // when the user can't be shown safely).
  async enableLinger() {
    const { stdout } = await this.run('sh -s', hostFixes.LINGER_SCRIPT);
    const values = parseKeyValues(stdout);
    if (values.linger === 'yes') return { enabled: true };
    const user = hostFixes.lingerUser(values);
    let command = null;
    try { command = user ? (await this.assistedCommand('sudo_linger', { user })).display : null; } catch {}
    return { enabled: false, user, command };
  }

  // ---- Assisted fixes (H5, electron/host-assist.cjs) -----------------------------------

  // The exact command for an assisted fix, from validated values only: this host's alias, the
  // ssh -F file Railyard uses, ssh -G's known_hosts file, and what the caller recorded (`extra`:
  // user, provider, piPath, nodePath, os, osVersion). Returns { fix, file, args, display }.
  async assistedCommand(fix, extra = {}) {
    const { assistedCommand } = require('./host-assist.cjs');
    const values = { ...extra, alias: this.alias, configFile: this.configFile ?? null, platform: process.platform };
    if (fix === 'remove_host_key') Object.assign(values, hostFixes.removeKeyValues(await this.sshConfig(), this.env?.HOME || undefined));
    return assistedCommand(fix, values);
  }

  // What to offer when the host refused the key (sign-in step): ssh-copy-id when this computer
  // has a key, ssh-add when the agent runs but holds none, ssh-keygen when there is no key at
  // all, or an explanation when the host takes no keys. Reads only file names (ssh -G's
  // identity files, ~/.ssh/id_*.pub) and `ssh-add -l`'s exit code, never a key.
  async signInHelp(methods) {
    const { signInPlan, identityFiles } = require('./host-assist.cjs');
    const home = this.env?.HOME || require('node:os').homedir();
    let files = [];
    try {
      const { code, stdout } = await this.runLocal(this.sshPath, ['-G', ...(this.configFile ? ['-F', this.configFile] : []), '--', this.alias]);
      if (code === 0) files = identityFiles(stdout, home);
    } catch {}
    if (!files.length) files = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk'].map((name) => `${home}/.ssh/${name}`);
    const fs = require('node:fs');
    const keys = files.some((file) => fs.existsSync(`${file}.pub`) || fs.existsSync(file));
    let agent = 'none';
    try {
      // 0: the agent holds keys; 1: it holds none; 2: no agent. Its output is not read.
      const { code } = await this.runLocal('ssh-add', ['-l'], 10_000);
      agent = code === 0 ? 'keys' : code === 1 ? 'empty' : 'none';
    } catch {}
    const plan = signInPlan({ methods: methods ?? null, keys, agent });
    const command = async (fix) => {
      if (!fix) return null;
      try { return (await this.assistedCommand(fix)).display; } catch { return null; }
    };
    return { ...plan, agent, command: await command(plan.primary), secondaryCommand: await command(plan.secondary) };
  }

  // Checks the host and installs the relay once per SshHost, without opening the relay
  // connection, so it works while Pi on the host is not signed in or has no models.
  prepareRelay() {
    this.prepared ??= this.withHostLock(async () => {
      await this.check();
      await this.install();
    }).catch((error) => {
      this.prepared = null;
      throw error;
    });
    return this.prepared;
  }

  // Runs `railyard-relay pi-setup <op>` on the host with the same ssh options, alias check and
  // minimal environment as connect(). The request, which may hold API keys, goes only on
  // stdin; the reply is one JSON line on stdout. No relay daemon is needed. Returns the reply's
  // `data`, unchecked: the caller checks it, since the host is not trusted.
  async piSetup(op, request, timeout = PI_SETUP_TIMEOUT_MS) {
    if (!PI_SETUP_OPS.has(op)) throw new HostError('Unknown Pi setup operation.', 'invalid_request');
    await this.prepareRelay();
    const { code, stdout, truncated } = await this.run(piSetupCommand(this.nodePath(), op, this.piPath()), `${JSON.stringify(request)}\n`, timeout, PI_SETUP_MAX_OUTPUT);
    if (truncated) throw invalidResponse('Pi setup reply');
    let reply;
    try { reply = JSON.parse(stdout.trim().split('\n').at(-1)); } catch {
      throw code === 127
        ? new HostError(`${PRODUCT_NAME}'s relay is missing on ${this.alias}. Retry to install it again.`, 'relay_missing')
        : invalidResponse('Pi setup reply');
    }
    if (!isRecord(reply) || typeof reply.ok !== 'boolean') throw invalidResponse('Pi setup reply');
    if (!reply.ok) {
      const message = typeof reply.error === 'string' ? reply.error.replace(/[^\x20-\x7e]/gu, '').slice(0, 500) : '';
      const code = typeof reply.code === 'string' && /^[a-z_]{1,40}$/u.test(reply.code) ? reply.code : 'failed';
      const error = new HostError(`Pi's setup on ${this.alias} could not be ${op === 'apply' ? 'changed' : 'read'}. ${message || 'See ~/.railyard/relay/relay.log there.'}`, 'pi_setup');
      error.hostCode = code;
      if (isRecord(reply.result)) error.result = reply.result;
      throw error;
    }
    return reply.data;
  }

  // Runs the setup steps (electron/host-setup.cjs): check, install the relay if needed, open
  // the relay connection, say hello and check Pi. Each step's progress is emitted as 'setup'.
  async connect() {
    // cancel() during a connect stops it at the next step instead of opening the relay anyway.
    const stopIfCancelled = () => { if (this.cancelled) throw new HostError(`Connecting to ${this.alias} was cancelled.`, 'cancelled'); };
    const { runSetup } = require('./host-setup.cjs');
    const result = await this.withHostLock(() => runSetup(this, { stopIfCancelled, onProgress: (steps) => this.emit('setup', steps) }));
    // H6: whether Pi got the login shell's environment (only the status, never the variables).
    const environment = await this.environmentStatus().catch(() => null);
    return { uploaded: result.uploaded, hello: result.hello, facts: this.facts, runtime: result.runtime, steps: result.steps, node: this.node, pi: this.pi, environment };
  }

  // Runs only the setup steps' checks, which change nothing on the host. Never throws a step's
  // failure: it is in the returned steps.
  checkSetup(onProgress) {
    const { runSetup } = require('./host-setup.cjs');
    return runSetup(this, { checksOnly: true, onProgress });
  }

  // Opens the relay connection (starting the relay if it isn't running) and says hello. A
  // relay that was already running learns which Pi to use; after an update in place, its idle
  // Pi processes restart with the new Pi.
  async openRelay(stopIfCancelled = () => {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        stopIfCancelled();
        const hello = await this.open();
        if (this.pi && Array.isArray(hello?.features) && hello.features.includes('use_pi')) {
          await this.request('use_pi', { path: this.pi.path, reload: Boolean(this.pi.updated) }, CHECK_TIMEOUT_MS).catch(() => {
            this.closeRelay();
            throw new HostError(`The relay on ${this.alias} could not switch to Pi ${this.pi.version} at ${this.pi.path}. Retry to connect again.`, 'pi_switch');
          });
        }
        // K3: a relay that was already running may have the other setting from before.
        if (Array.isArray(hello?.features) && hello.features.includes('pi_commands')) {
          await this.request('set_extensions', { enabled: this.extensions }, CHECK_TIMEOUT_MS).catch(() => {});
        }
        return hello;
      } catch (error) {
        // An idle relay of another version exits so the installed one starts. Try once more.
        if (error instanceof RelayError && error.restarting && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }
        throw error;
      }
    }
  }

  // Pi on the host must have models in scope and be signed in for at least the first of them.
  async verifyPi() {
    const runtime = checkRuntime(await this.request('inspect', {}, CHECK_TIMEOUT_MS));
    if (runtime?.status === 'no-models' || (runtime?.status === 'ready' && !runtime.models?.length)) {
      throw new HostError(`Pi on ${this.alias} has no models in its current scope. Enable models in Pi there, then retry.`, 'pi_no_models');
    }
    if (runtime?.status !== 'ready') {
      throw new HostError(`Pi on ${this.alias} is not ready. Check that "ssh ${this.alias} pi --version" works, then retry.`, 'pi_not_ready');
    }
    const auth = checkAuthInfo(await this.request('check_auth', { modelId: runtime.models[0].id }, CHECK_TIMEOUT_MS));
    if (auth?.status !== 'ready') {
      const error = new HostError(`Pi on ${this.alias} is not signed in. Run "ssh ${this.alias}", start pi and sign in with /login (or add an API key), then retry.`, 'pi_signin');
      // H5: the provider of the first model, for the assisted "pi auth login <provider>".
      const provider = auth?.provider ?? runtime.models[0].provider;
      if (typeof provider === 'string' && require('./host-assist.cjs').PROVIDER_PATTERN.test(provider)) error.provider = provider;
      throw error;
    }
    this.runtime = runtime;
    return runtime;
  }

  open() {
    this.closeRelay();
    const child = spawn(this.sshPath, sshArgs(this.alias, connectCommand(this.nodePath(), this.piPath()), this.configFile), { stdio: ['pipe', 'pipe', 'pipe'], env: sshEnv(this.env), windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 65_536) stderr += chunk; });
    child.stdin.on('error', () => {});
    const client = new RelayClient(child.stdout, child.stdin);
    this.child = child;
    this.client = client;
    let exitCode = null;
    const exited = new Promise((resolve) => child.on('exit', (code) => {
      exitCode = code;
      // Give buffered output a moment, then close even if another process still holds the pipe.
      const timer = setTimeout(resolve, 200, code);
      child.once('close', () => { clearTimeout(timer); resolve(code); });
    }));
    child.on('error', () => client.close(new HostError(`${PRODUCT_NAME} could not run ssh. Install OpenSSH on this computer, then retry.`, 'no_ssh')));
    exited.then(() => client.close());
    client.on('event', (event) => this.emit('event', event));
    client.on('terminal', (message) => this.emit('terminal', message));
    client.once('close', (error) => {
      if (this.client === client) {
        this.client = null;
        this.child = null;
        this.hello = null;
        this.emit('close', error);
      }
    });
    return client.hello(this.relay.version, CHECK_TIMEOUT_MS).then((hello) => {
      if (hello.protocol !== require('../relay/protocol.cjs').PROTOCOL_VERSION) throw new HostError('The relay answered with an unexpected protocol.', 'protocol');
      this.hello = hello;
      return hello;
    }, async (error) => {
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      this.closeRelay();
      if (exitCode === 255) throw sshFailure(this.alias, stderr);
      throw this.relayFailure(error);
    });
  }

  relayFailure(error) {
    if (error instanceof RelayError) {
      if (error.restarting) return error; // connect() retries once the old relay has exited.
      if (error.code === 'incompatible_protocol') return new HostError(`This host's relay is finishing work on an older version. ${PRODUCT_NAME} will use the new relay once that work is done. ${error.message}`, 'relay_busy_old');
      if (error.code === 'insecure_folder') return new HostError(`The relay folder on ${this.alias} can be read by other users, so the relay will not start. ${error.message}`, 'insecure_folder');
      if (error.code === 'relay_unavailable') return new HostError(`The relay on ${this.alias} did not start. See ~/.railyard/relay/relay.log there.`, 'relay_unavailable');
    }
    if (error instanceof HostError) return error;
    return new HostError(`${PRODUCT_NAME} lost its connection to ${this.alias}. Retry to reconnect.`, 'closed');
  }

  request(type, params, timeout) {
    if (!this.client) return Promise.reject(new HostError(`${PRODUCT_NAME} is not connected to ${this.alias}.`, 'disconnected'));
    return this.client.request(type, params, timeout);
  }

  // The Node.js the relay runs with: the setup's choice, or "node" on PATH before it has run.
  nodePath() {
    return this.node?.path ?? 'node';
  }

  // The Pi the relay runs: the setup's choice, or null (the relay looks on PATH) before it has run.
  piPath() {
    return this.pi?.path ?? null;
  }

  get connected() {
    return Boolean(this.client && this.hello);
  }

  // Stops a connect in progress for good: it ends at its next step.
  cancel() {
    this.cancelled = true;
    this.close();
  }

  // Closes the relay connection and stops every ssh command still running (an install
  // included: it stops on the host too).
  close() {
    for (const run of [...this.runs]) run.stop();
    this.runs.clear();
    this.closeRelay();
  }

  closeRelay() {
    const { child, client } = this;
    this.client = null;
    this.child = null;
    this.hello = null;
    if (child) {
      child.stdin.destroy();
      child.kill('SIGTERM');
    }
    client?.close();
  }
}


// ---- Responses from a host ---------------------------------------------------------
// A host is not trusted: every response is checked and copied field by field before use.
const RUNTIME_STATUSES = new Set(['ready', 'missing', 'no-models', 'unsupported']);
const AUTH_STATUSES = new Set(['ready', 'not_ready', 'invalid']);
const AUTH_SOURCES = new Set(['sign-in', 'api-key']);
const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const shortText = (value, max = 500) => typeof value === 'string' && value.length <= max;
const invalidResponse = (what) => new HostError(`The host sent an invalid ${what}.`, 'invalid_response');

function checkRuntime(value) {
  if (!isRecord(value) || !RUNTIME_STATUSES.has(value.status)) throw invalidResponse('Pi status');
  const result = { status: value.status };
  if (value.version !== undefined) {
    if (!shortText(value.version, 64)) throw invalidResponse('Pi status');
    result.version = value.version;
  }
  if (value.message !== undefined) {
    if (!shortText(value.message, 1000)) throw invalidResponse('Pi status');
    result.message = value.message;
  }
  if (value.models !== undefined) {
    if (!Array.isArray(value.models) || value.models.length > 2000) throw invalidResponse('model list');
    result.models = value.models.map((model) => {
      if (!isRecord(model) || !shortText(model.id, 300) || !model.id || !shortText(model.name, 300) || !shortText(model.provider, 200)) throw invalidResponse('model list');
      return { id: model.id, name: model.name, provider: model.provider };
    });
  }
  return result;
}

function checkAuthInfo(value) {
  if (!isRecord(value) || !AUTH_STATUSES.has(value.status)) throw invalidResponse('sign-in status');
  if (value.provider !== undefined && !shortText(value.provider, 200)) throw invalidResponse('sign-in status');
  if (value.source !== undefined && !AUTH_SOURCES.has(value.source)) throw invalidResponse('sign-in status');
  return { status: value.status, ...(value.provider !== undefined ? { provider: value.provider } : {}), ...(value.source !== undefined ? { source: value.source } : {}) };
}

function checkLevels(value) {
  if (!isRecord(value) || !Array.isArray(value.levels) || !value.levels.length || !value.levels.every((level) => EFFORTS.has(level))) throw invalidResponse('list of thinking levels');
  return [...value.levels];
}

const remotePath = (value) => typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0');
function checkListing(value) {
  if (!isRecord(value) || !remotePath(value.path) || !remotePath(value.home) || !(value.parent === null || remotePath(value.parent))
    || !Array.isArray(value.entries) || value.entries.length > 10_000
    || !value.entries.every((name) => typeof name === 'string' && name && name.length <= 255 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0'))) {
    throw invalidResponse('folder list');
  }
  return { path: value.path, parent: value.parent, home: value.home, entries: [...value.entries] };
}

module.exports = { checkPlatform, checkPi, checkLinger, checkRelayFolder, relayFolderState, checkRuntime, checkAuthInfo, checkLevels, checkListing, SshHost, HostError, validateAlias, sshArgs, sshFailure, parseKeyValues, SSH_OPTIONS, connectCommand, piSetupCommand };
