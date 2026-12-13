// `railyard-relay connect`: bridges this process's stdin/stdout (an SSH session) to the
// daemon's Unix socket, starting the daemon first if none answers.
const fs = require('node:fs');
const net = require('node:net');
const { execFileSync, spawn } = require('node:child_process');
const { relayPaths, secureFolder, createLogger, InsecureFolderError } = require('./files.cjs');

const START_TIMEOUT_MS = Number(process.env.RAILYARD_RELAY_START_TIMEOUT_MS) || 15_000;

function tryConnect(path) {
  return new Promise((resolve) => {
    const socket = net.createConnection(path);
    socket.once('connect', () => { socket.removeAllListeners('error'); resolve(socket); });
    socket.once('error', () => resolve(null));
  });
}

// Whether systemd-logind stops this user's processes at logout, and whether lingering is on.
// Either is null when it cannot be determined (no logind, macOS, a container).
function loginPolicy() {
  if (process.platform !== 'linux') return { killUserProcesses: false, linger: null };
  const run = (command, args) => {
    try { return execFileSync(command, args, { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  };
  const kill = run('busctl', ['get-property', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', 'KillUserProcesses']);
  const linger = run('loginctl', ['show-user', String(process.getuid()), '--property=Linger', '--value']);
  return {
    killUserProcesses: kill === 'b true' ? true : kill === 'b false' ? false : null,
    linger: linger === 'yes' ? true : linger === 'no' ? false : null,
  };
}

function passEnv() {
  const names = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'RAILYARD_PI_PATH'];
  return Object.entries(process.env).filter(([name]) => names.includes(name) || name.startsWith('RAILYARD_RELAY_') || name.startsWith('RAILYARD_FAKE_'));
}

// Starts the daemon detached from this SSH session: a new session ID, no controlling
// terminal, standard streams to relay.log. Where logind kills a user's processes at logout,
// a lingering user's daemon runs under the user's systemd manager instead, outside the
// SSH session's scope.
function startDaemon(paths, script, log) {
  const policy = loginPolicy();
  if (policy.killUserProcesses && policy.linger) {
    try {
      execFileSync('systemd-run', ['--user', '--quiet', '--collect', `--unit=railyard-relay-${Date.now()}`,
        ...passEnv().map(([name, value]) => `--setenv=${name}=${value}`), '--', process.execPath, script, 'daemon'],
      { stdio: 'ignore', timeout: 10_000 });
      log('daemon started under the systemd user manager');
      return;
    } catch { log('systemd-run failed; starting the daemon directly'); }
  }
  const out = fs.openSync(paths.log, 'a', 0o600);
  const child = spawn(process.execPath, [script, 'daemon'], { detached: true, stdio: ['ignore', out, out], cwd: paths.home, env: process.env });
  child.unref();
  fs.closeSync(out);
}

function fatal(code, error) {
  process.stdout.write(`${JSON.stringify({ type: 'fatal', code, error })}\n`);
  process.exitCode = 1;
}

async function connect({ home, script } = {}) {
  const paths = relayPaths(home);
  try { secureFolder(paths.dir); } catch (error) {
    return fatal('insecure_folder', error instanceof InsecureFolderError ? error.message : 'The relay folder could not be created.');
  }
  const log = createLogger(paths.log);
  let socket = await tryConnect(paths.socket);
  if (!socket) {
    startDaemon(paths, fs.realpathSync(script), log);
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!socket && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      socket = await tryConnect(paths.socket);
    }
  }
  if (!socket) return fatal('relay_unavailable', 'The relay did not start. See ~/.railyard/relay/relay.log on this host.');
  socket.on('error', () => process.exit(1));
  socket.on('close', () => process.exit(0));
  process.stdin.on('end', () => socket.end());
  process.stdin.pipe(socket, { end: false });
  socket.pipe(process.stdout);
}

module.exports = { connect, loginPolicy, tryConnect };
