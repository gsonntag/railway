// The user's shell environment, resolved the way VS Code Remote does it (host setup, "Pi's
// environment"): settings such as AZURE_OPENAI_BASE_URL are often exported only in interactive
// shell files (below .bashrc's "not interactive → return" guard), so Pi under the relay would
// not see them. The relay runs the user's login shell once as an interactive login shell,
// `$SHELL -ilc <fixed script>`, with stdin from /dev/null and a timeout, and reads an `env -0`
// dump between two random markers. The environment is never logged and never leaves the
// relay: Railyard only hears whether it worked, and why not.
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { basename } = require('node:path');
const os = require('node:os');

const SHELL_ENV_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_VARIABLES = 10_000;
const MAX_VALUE_LENGTH = 128 * 1024;
// The marker is random per run and reaches the shell only through its environment, so nothing
// the shell's files print can fake it. `env -u` leaves the marker out of the dump. The dump
// starts at "<marker>{" and ends at "}<marker>": a startup file that prints the marker itself
// (echo, env) prints neither. This script is the same in sh, dash, bash, zsh, fish and csh.
const MARKER_NAME = 'RAILYARD_ENV_MARKER';
const SHELL_ENV_SCRIPT = `printf "%s{" "$${MARKER_NAME}"; env -u ${MARKER_NAME} -0; printf "}%s" "$${MARKER_NAME}"`;
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/u;
// Why a resolution fell back to the plain SSH environment. Railyard words each one.
const FALLBACK_REASONS = ['no_shell', 'spawn', 'timeout', 'exit', 'no_markers', 'empty', 'too_large'];

// Variables taken from the relay itself, never from the shell: its own settings, the folder
// Pi's setup is read from (Railyard's Pi setup copy uses the same one), and who the user is.
const RELAY_OWNED = new Set(['HOME', 'USER', 'LOGNAME', 'SHELL', 'PI_CODING_AGENT_DIR']);
// Variables that describe the shell run itself, or a login session the relay outlives.
const DROPPED = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'PS1', 'PS2', 'PS3', 'PS4', 'PROMPT_COMMAND', 'TERM', 'COLUMNS', 'LINES', 'HISTFILE',
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'SSH_ORIGINAL_COMMAND', 'DISPLAY', 'WAYLAND_DISPLAY',
  'XDG_SESSION_ID', 'XDG_SESSION_TYPE', 'XDG_SESSION_CLASS', 'XDG_VTNR', 'XDG_SEAT', 'MAIL', MARKER_NAME]);

const executable = (path) => {
  try { fs.accessSync(path, fs.constants.X_OK); return fs.statSync(path).isFile(); } catch { return false; }
};
const absolute = (value) => typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0');

// The user's shell: $SHELL, else the one in the user database. null when there is none.
function userShell(env) {
  let fromDatabase = null;
  try { fromDatabase = os.userInfo().shell; } catch {}
  for (const candidate of [env.SHELL, fromDatabase]) if (absolute(candidate) && executable(candidate)) return candidate;
  return null;
}

// The shell's name for messages: "bash", "zsh", "fish"…, or "shell" when it is unusual.
const shellName = (path) => {
  const name = path ? basename(path) : '';
  return /^[A-Za-z0-9._+-]{1,32}$/u.test(name) ? name : 'shell';
};

// The variables between the two markers, or null when they are not both there.
function parseDump(output, marker) {
  const open = Buffer.from(`${marker}{`);
  const close = Buffer.from(`}${marker}`);
  const start = output.indexOf(open);
  const end = output.lastIndexOf(close);
  if (start < 0 || end < start + open.length) return null;
  const env = {};
  let count = 0;
  for (const entry of output.subarray(start + open.length, end).toString('utf8').split('\0')) {
    const equals = entry.indexOf('=');
    if (equals < 1) continue;
    const name = entry.slice(0, equals);
    const value = entry.slice(equals + 1);
    if (!NAME_PATTERN.test(name) || value.length > MAX_VALUE_LENGTH) continue;
    env[name] = value;
    if (++count >= MAX_VARIABLES) break;
  }
  return env;
}

/**
 * Runs the user's login shell once and returns { status: 'ok', env, shell } or
 * { status: 'fallback', reason, shell }. Never throws. The shell gets `env` (the relay's own
 * environment) plus the marker, runs in `home`, and is killed with its whole process group on
 * timeout and once it has finished, so nothing its startup files started is left behind.
 */
function resolveShellEnv({ env = process.env, home = os.homedir(), timeoutMs = SHELL_ENV_TIMEOUT_MS, shell = userShell(env) } = {}) {
  const name = shell ? shellName(shell) : null;
  const fallback = (reason) => ({ status: 'fallback', reason, shell: name });
  if (!shell) return Promise.resolve(fallback('no_shell'));
  const marker = `__RAILYARD_ENV_${randomBytes(16).toString('hex')}__`;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(shell, ['-ilc', SHELL_ENV_SCRIPT], { cwd: home, env: { ...env, [MARKER_NAME]: marker }, stdio: ['ignore', 'pipe', 'ignore'], detached: true, windowsHide: true });
    } catch {
      resolve(fallback('spawn'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    let exitCode = null;
    const killGroup = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      killGroup();
      child.stdout?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(fallback('timeout')), timeoutMs);
    let grace = null;
    child.on('error', () => finish(fallback('spawn')));
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) { finish(fallback('too_large')); return; }
      chunks.push(chunk);
    });
    const judge = () => {
      if (exitCode !== 0) return finish(fallback('exit'));
      const parsed = parseDump(Buffer.concat(chunks), marker);
      if (!parsed) return finish(fallback('no_markers'));
      if (!Object.keys(parsed).length) return finish(fallback('empty'));
      finish({ status: 'ok', env: parsed, shell: name });
    };
    child.stdout.on('close', () => { if (exitCode !== null) judge(); });
    child.on('exit', (code, signal) => {
      exitCode = signal ? -1 : code;
      // Something the startup files started may still hold the output open: give it a moment.
      grace = setTimeout(judge, 200);
    });
  });
}

/**
 * The environment Pi runs with: the shell's, without the variables that describe the shell
 * run or a login session, with the relay's own values for its settings (RAILYARD_*), Pi's agent
 * folder and the user's identity, and the relay's other variables where the shell has none.
 * PATH is the shell's, then any folders only the relay's had; the caller puts the chosen
 * Node.js first.
 */
function composeEnv(base, shellEnv) {
  const result = {};
  for (const [name, value] of Object.entries(shellEnv ?? {})) {
    if (DROPPED.has(name) || RELAY_OWNED.has(name) || name.startsWith('RAILYARD_') || name.startsWith('BASH_FUNC_')) continue;
    result[name] = value;
  }
  for (const [name, value] of Object.entries(base ?? {})) {
    if (typeof value !== 'string' || name === 'PATH') continue;
    if (RELAY_OWNED.has(name) || name.startsWith('RAILYARD_') || !Object.hasOwn(result, name)) result[name] = value;
  }
  const folders = [...String(shellEnv?.PATH ?? '').split(':'), ...String(base?.PATH ?? '').split(':')].filter(Boolean);
  result.PATH = [...new Set(folders)].join(':');
  return result;
}

module.exports = { resolveShellEnv, composeEnv, parseDump, userShell, shellName, SHELL_ENV_SCRIPT, SHELL_ENV_TIMEOUT_MS, FALLBACK_REASONS, MARKER_NAME };
