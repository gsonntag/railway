// Terminals: a login shell in a PTY per terminal, with batched output and flow control.
// Used by Electron main for local terminals and by the relay for remote ones. The PTY backend
// is pluggable: main uses node-pty, loaded lazily so nothing native is loaded until a terminal
// opens; the relay, a single file with no native code, uses the system `script` command on
// Linux (scriptBackend, see docs/side-panel-plan.md "T6 PTY decision") and, on macOS, where BSD
// `script` refuses a pipe as its input, the node-pty Railyard installs next to it
// (relay/terminals.cjs relayTerminalBackend). Terminal input and output are never logged or
// written anywhere.
const { execFile, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { accessSync, constants } = require('node:fs');
const { userInfo } = require('node:os');
const { isAbsolute, join } = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { PRODUCT_NAME } = require('../product.cjs');

const BATCH_MS = 16;
const BATCH_CHARS = 32 * 1024;
// Output sent but not yet acknowledged by the viewer. Above HIGH_WATER the PTY is paused, so
// a flood (`yes`) waits for the viewer instead of filling memory; below LOW_WATER it resumes.
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const KILL_GRACE_MS = 500;
const TERMINAL_ID = /^[A-Za-z0-9_-]{22}$/u;

// Kept out of a literal require() so the relay bundler, which bundles only what it can see,
// never tries to bundle the native module.
const NODE_PTY = 'node-pty';

/**
 * The default backend: node-pty, loaded on first use. Main loads the package; the relay on a
 * macOS host passes modulePath, the absolute path of the node-pty folder Railyard installed
 * next to it (electron/relay-pty.cjs), since BSD `script` can't run there.
 */
function nodePtyBackend({ modulePath = null } = {}) {
  let pty;
  const load = () => {
    if (pty) return pty;
    if (!modulePath) return (pty = require(NODE_PTY));
    try {
      pty = require('node:module').createRequire(__filename)(modulePath);
    } catch (error) {
      const reason = String(error?.message ?? error).split('\n')[0].slice(0, 300);
      throw new Error(`Terminals need node-pty on this host, and the copy ${PRODUCT_NAME} installed with its relay (${modulePath}) could not be loaded: ${reason}. Remove ${PRODUCT_NAME} from this host (in the host's settings), then connect again to reinstall it.`);
    }
    return pty;
  };
  return {
    name: 'node-pty',
    modulePath,
    spawn(file, args, { cwd, env, cols, rows }) {
      const child = load().spawn(file, args, { name: 'xterm-256color', cwd, env, cols, rows, encoding: 'utf8' });
      return {
        pid: child.pid,
        ttyName: typeof child.ptsName === 'string' ? child.ptsName : '',
        write: (data) => child.write(data),
        resize: (columns, lines) => child.resize(columns, lines),
        pause: () => child.pause(),
        resume: () => child.resume(),
        kill: (signal) => child.kill(signal),
        onData: (listener) => child.onData(listener),
        onExit: (listener) => child.onExit(({ exitCode, signal }) => listener({ exitCode, signal })),
      };
    },
  };
}

/** An executable on PATH, or in /usr/bin or /bin, as an absolute path; null when there is none. */
function findProgram(name, env = process.env) {
  for (const dir of [...String(env.PATH ?? '').split(':'), '/usr/bin', '/bin']) {
    if (dir && isAbsolute(dir) && isExecutable(join(dir, name))) return join(dir, name);
  }
  return null;
}

// Run by /bin/sh inside the PTY that `script` made: set the size on that PTY, then become the
// login shell. The values come from the environment, so this text never changes.
const SCRIPT_BOOTSTRAP = 'stty cols "$RAILYARD_PTY_COLS" rows "$RAILYARD_PTY_ROWS" 2>/dev/null; '
  + 's=$RAILYARD_PTY_SHELL; l=$RAILYARD_PTY_LOGIN; unset RAILYARD_PTY_COLS RAILYARD_PTY_ROWS RAILYARD_PTY_SHELL RAILYARD_PTY_LOGIN; '
  + 'SHELL=$s; export SHELL; if [ -n "$l" ]; then exec "$s" -l; else exec "$s"; fi';
const READY_TIMEOUT_MS = 5_000;

/**
 * A PTY from the system `script` command, for the relay, which has no native code. util-linux
 * (`script -qfec <cmd> /dev/null`) and BSD/macOS (`script -q /dev/null <cmd>`) both start the
 * command on a new PTY, copy our pipe into it and its output to our pipe. Pausing our end of the
 * pipe stops `script` reading the PTY, so flow control reaches the shell. A resize runs `stty`
 * on the PTY's device (`-F` on Linux, `-f` on macOS), which also sends SIGWINCH.
 * spawn() returns at once; `ready` resolves once the shell's process ID and terminal are known.
 */
function scriptBackend({ platform = process.platform, ps, script, stty, find = findProgram } = {}) {
  return {
    name: 'script',
    spawn(file, args, { cwd, env, cols, rows }) {
      if (args.some((arg) => arg !== '-l')) throw new Error('The script backend starts a shell with -l or no arguments.');
      const scriptPath = script ?? find('script', env);
      const sttyPath = stty ?? find('stty', env);
      if (!scriptPath || !sttyPath) throw new Error('Terminals need the script and stty commands on this host (util-linux on Linux).');
      // ps finds the shell and its terminal device; without it every terminal would time out.
      let listProcesses = ps;
      if (!listProcesses) {
        const psPath = find('ps', env);
        if (!psPath) throw new Error('Terminals need the ps command on this host (procps on Linux). Install it, then open the terminal again.');
        listProcesses = (psArgs) => runPs(psArgs, psPath);
      }
      const childEnv = { ...env, SHELL: '/bin/sh', RAILYARD_PTY_SHELL: file, RAILYARD_PTY_COLS: String(cols), RAILYARD_PTY_ROWS: String(rows), RAILYARD_PTY_LOGIN: args.includes('-l') ? '1' : '' };
      const scriptArgs = platform === 'darwin' ? ['-q', '/dev/null', '/bin/sh', '-c', SCRIPT_BOOTSTRAP] : ['-qfec', SCRIPT_BOOTSTRAP, '/dev/null'];
      // Its own process group, so ending a terminal never signals the relay's group.
      const child = spawn(scriptPath, scriptArgs, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => {});
      const decoder = new StringDecoder('utf8');
      const dataListeners = [];
      const exitListeners = [];
      let exited = null;
      let size = { cols, rows };
      let resizing = null;
      const handle = {
        pid: child.pid,
        scriptPid: child.pid,
        ttyName: '',
        write: (data) => { if (!exited && child.stdin.writable) child.stdin.write(data); },
        resize(columns, lines) {
          size = { cols: columns, rows: lines };
          if (resizing) return;
          // One stty at a time; the latest size wins.
          const apply = () => {
            if (exited || !handle.ttyName) { resizing = null; return; }
            const wanted = size;
            const flag = platform === 'darwin' ? '-f' : '-F';
            execFile(sttyPath, [flag, handle.ttyName, 'cols', String(wanted.cols), 'rows', String(wanted.rows)], { timeout: 5_000 }, () => {
              if (size !== wanted) apply(); else resizing = null;
            });
          };
          resizing = true;
          handle.ready.then(apply, () => { resizing = null; });
        },
        pause: () => child.stdout.pause(),
        resume: () => child.stdout.resume(),
        kill: (signal = 'SIGHUP') => { try { process.kill(child.pid, signal); } catch {} },
        onData: (listener) => dataListeners.push(listener),
        onExit: (listener) => { if (exited) listener(exited); else exitListeners.push(listener); },
      };
      child.stdout.on('data', (chunk) => {
        const text = decoder.write(chunk);
        if (text) for (const listener of dataListeners) listener(text);
      });
      const finish = (code, signal) => {
        if (exited) return;
        const rest = decoder.end();
        if (rest) for (const listener of dataListeners) listener(rest);
        exited = { exitCode: code ?? null, signal: signal ?? null };
        for (const listener of exitListeners) listener(exited);
      };
      child.on('close', finish);
      child.on('error', () => finish(127, null));
      // The shell is `script`'s child on a terminal device: find both with ps.
      handle.ready = (async () => {
        const deadline = Date.now() + READY_TIMEOUT_MS;
        while (Date.now() < deadline && !exited) {
          try {
            const rows = (await listProcesses(['-A', '-o', 'pid=,ppid=,tty='])).split('\n').map((line) => line.trim().split(/\s+/u));
            const row = rows.find(([, ppid, tty]) => Number(ppid) === child.pid && tty && !/^\?+$/u.test(tty) && tty !== '-');
            if (row) {
              handle.pid = Number(row[0]);
              handle.ttyName = `/dev/${row[2]}`;
              return;
            }
          } catch {}
          await delay(25);
        }
        throw new Error('The terminal could not start on this host.');
      })();
      handle.ready.catch(() => handle.kill('SIGKILL'));
      return handle;
    },
  };
}

function isExecutable(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

/** The user's login shell: $SHELL, then the account's shell, then /bin/sh. */
function loginShell(env = process.env) {
  if (isExecutable(env.SHELL)) return env.SHELL;
  try {
    const { shell } = userInfo();
    if (isExecutable(shell)) return shell;
  } catch {}
  return '/bin/sh';
}

/** The shell's environment: the app's, minus Electron's own switches, with a 256-color TERM. */
function shellEnvironment(env, shell) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && !key.startsWith('ELECTRON_') && key !== 'NODE_OPTIONS') result[key] = value;
  }
  return { ...result, SHELL: shell, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
}

function runPs(args, program = 'ps') {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      // ps exits 1 when -p matches nothing; that is an answer, not a failure.
      if (error && !(error.code === 1 && !stdout)) reject(error);
      else resolve(String(stdout));
    });
  });
}

/** Every process started from the shell: its descendants and anything on its terminal. */
async function terminalProcesses(pid, ttyName, ps = runPs) {
  const rows = (await ps(['-A', '-o', 'pid=,ppid=,pgid=,tty='])).split('\n').map((line) => line.trim().split(/\s+/u)).filter((row) => row.length >= 3)
    .map(([p, parent, group, tty]) => ({ pid: Number(p), ppid: Number(parent), pgid: Number(group), tty: tty ?? '' }));
  const tty = ttyName.replace(/^\/dev\//u, '');
  const found = new Set([pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) {
      if (found.has(row.pid)) continue;
      if (found.has(row.ppid) || (tty && row.tty === tty)) { found.add(row.pid); grew = true; }
    }
  }
  const groups = new Set(rows.filter((row) => found.has(row.pid) && row.pgid > 1).map((row) => row.pgid));
  for (const row of rows) if (groups.has(row.pgid)) found.add(row.pid);
  found.delete(process.pid);
  return { pids: [...found].filter((value) => value > 1), groups: [...groups].filter((value) => value > 1 && value !== process.pid) };
}

function signal(target, name) {
  try { process.kill(target, name); return true; } catch { return false; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class TerminalService {
  /**
   * @param {object} options
   * @param {(owner: unknown, event: object) => void} options.emit receives
   *   { type: 'data', terminalId, data } and { type: 'exit', terminalId, exitCode, signal }.
   */
  constructor({ emit, backend = nodePtyBackend(), env = process.env, shell, ps = runPs,
    batchMs = BATCH_MS, batchChars = BATCH_CHARS, highWater = HIGH_WATER, lowWater = LOW_WATER, killGraceMs = KILL_GRACE_MS } = {}) {
    if (typeof emit !== 'function') throw new TypeError('An emit callback is required.');
    Object.assign(this, { emit, backend, env, shell, ps, batchMs, batchChars, highWater, lowWater, killGraceMs });
    this.terminals = new Map();
    this.closing = false;
  }

  /**
   * Starts the login shell in cwd. The caller has already resolved cwd from a session.
   * command: { file, args } runs that program instead of the shell, with that argument array
   * and no shell in between (host setup's assisted fixes, electron/host-assist.cjs). onExit
   * gets only { exitCode, signal } when it ends: the output still goes only to the owner.
   */
  async open({ owner, cwd, cols = 80, rows = 24, command = null, onExit = null }) {
    if (this.closing) throw new Error(`${PRODUCT_NAME} is closing.`);
    const shell = this.shell ?? loginShell(this.env);
    let file = shell;
    let args = ['-l'];
    if (command) {
      if (typeof command.file !== 'string' || !command.file || !Array.isArray(command.args)
        || ![command.file, ...command.args].every((word) => typeof word === 'string' && !word.includes('\0'))) throw new Error('Invalid terminal command.');
      // Found on PATH as a shell would find it, so the program run is the one the command names.
      file = command.file.includes('/') ? command.file : findProgram(command.file, this.env);
      if (!file || !isExecutable(file)) throw new Error(`${command.file} was not found on this computer.`);
      args = [...command.args];
    }
    const terminalId = randomBytes(16).toString('base64url');
    const child = this.backend.spawn(file, args, { cwd, env: shellEnvironment(this.env, shell), cols: dimension(cols, 80), rows: dimension(rows, 24) });
    const terminal = { id: terminalId, owner, child, command: Boolean(command), pending: '', timer: null, unacked: 0, paused: false, exited: false, ending: false, closing: null };
    this.terminals.set(terminalId, terminal);
    child.onData((data) => this.output(terminal, data));
    child.onExit(({ exitCode, signal: exitSignal }) => {
      terminal.exited = true;
      this.flush(terminal);
      this.terminals.delete(terminalId);
      this.emit(owner, { type: 'exit', terminalId, exitCode: exitCode ?? null, signal: exitSignal ?? null });
      if (onExit) {
        try { onExit({ exitCode: exitCode ?? null, signal: exitSignal ?? null }); } catch {}
      }
    });
    // A backend that learns the shell's process ID after spawning (scriptBackend) says when.
    if (child.ready) {
      try {
        await child.ready;
      } catch (error) {
        this.terminals.delete(terminalId);
        throw error;
      }
    }
    return { terminalId };
  }

  get(owner, terminalId) {
    if (typeof terminalId !== 'string' || !TERMINAL_ID.test(terminalId)) throw new Error('Invalid terminal.');
    const terminal = this.terminals.get(terminalId);
    // Another window's terminal looks the same as one that does not exist.
    if (!terminal || terminal.owner !== owner) throw new Error('This terminal has closed.');
    return terminal;
  }

  write(owner, terminalId, data) {
    const terminal = this.get(owner, terminalId);
    if (!terminal.exited && !terminal.closing) terminal.child.write(data);
  }

  resize(owner, terminalId, cols, rows) {
    const terminal = this.get(owner, terminalId);
    if (!terminal.exited && !terminal.closing) terminal.child.resize(dimension(cols, 80), dimension(rows, 24));
  }

  /** The viewer has processed count characters of output. */
  ack(owner, terminalId, count) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal || terminal.owner !== owner) return;
    terminal.unacked = Math.max(0, terminal.unacked - count);
    if (terminal.paused && terminal.unacked <= this.lowWater) {
      terminal.paused = false;
      if (!terminal.exited) terminal.child.resume();
    }
  }

  /**
   * Sets the output still unacknowledged to `count`, for a caller that tracks acknowledgements
   * itself (the relay, with several viewers per terminal): above the high-water mark the PTY
   * pauses, at or below the low one it resumes.
   */
  setOutstanding(owner, terminalId, count) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal || terminal.owner !== owner || terminal.exited) return;
    terminal.unacked = Math.max(0, count);
    if (terminal.paused && terminal.unacked <= this.lowWater) {
      terminal.paused = false;
      terminal.child.resume();
    } else if (!terminal.paused && terminal.unacked > this.highWater) {
      terminal.paused = true;
      terminal.child.pause();
    }
  }

  /** True while a program other than the shell runs in the foreground. */
  async busy(owner, terminalId) {
    const terminal = this.get(owner, terminalId);
    if (terminal.exited) return false;
    // A command terminal is its program: closing it stops that program.
    if (terminal.command) return true;
    try {
      const group = Number((await this.ps(['-o', 'tpgid=', '-p', String(terminal.child.pid)])).trim());
      return Number.isInteger(group) && group > 0 && group !== terminal.child.pid;
    } catch {
      return true;
    }
  }

  async close(owner, terminalId) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal || terminal.owner !== owner) return { closed: false };
    await this.end(terminal);
    return { closed: true };
  }

  /** Closes every terminal a window opened, for example when it closes or reloads. */
  async closeOwner(owner) {
    await Promise.all([...this.terminals.values()].filter((terminal) => terminal.owner === owner).map((terminal) => this.end(terminal)));
  }

  async closeAll() {
    this.closing = true;
    await Promise.all([...this.terminals.values()].map((terminal) => this.end(terminal)));
  }

  /** Last resort when the process exits without closeAll: kill each shell's process group. */
  killAllSync() {
    for (const terminal of this.terminals.values()) {
      signal(-terminal.child.pid, 'SIGKILL');
      signal(terminal.child.pid, 'SIGKILL');
      if (terminal.child.scriptPid) signal(terminal.child.scriptPid, 'SIGKILL');
    }
  }

  get size() {
    return this.terminals.size;
  }

  output(terminal, data) {
    // A closing terminal's tab is gone: its last output goes nowhere.
    if (terminal.ending) return;
    terminal.pending += data;
    if (terminal.pending.length >= this.batchChars) this.flush(terminal);
    else terminal.timer ??= setTimeout(() => this.flush(terminal), this.batchMs);
  }

  flush(terminal) {
    if (terminal.timer) clearTimeout(terminal.timer);
    terminal.timer = null;
    if (!terminal.pending || terminal.ending) return;
    const data = terminal.pending;
    terminal.pending = '';
    terminal.unacked += data.length;
    this.emit(terminal.owner, { type: 'data', terminalId: terminal.id, data });
    if (!terminal.paused && !terminal.exited && terminal.unacked > this.highWater) {
      terminal.paused = true;
      terminal.child.pause();
    }
  }

  // Ends the shell and everything started from it: SIGHUP (as when a terminal window closes),
  // then SIGKILL for anything still running after a short grace period.
  end(terminal) {
    // From here on no output is sent, batched output included.
    terminal.ending = true;
    if (terminal.timer) clearTimeout(terminal.timer);
    terminal.timer = null;
    terminal.pending = '';
    terminal.closing ??= (async () => {
      const { pid, ttyName } = terminal.child;
      let targets = { pids: [pid], groups: [pid] };
      try { targets = await terminalProcesses(pid, ttyName, this.ps); } catch {}
      const groups = new Set([pid, ...targets.groups]);
      for (const group of groups) signal(-group, 'SIGHUP');
      for (const target of targets.pids) signal(target, 'SIGHUP');
      if (terminal.paused && !terminal.exited) terminal.child.resume();
      const deadline = Date.now() + this.killGraceMs;
      while (Date.now() < deadline && targets.pids.some(alive)) await delay(25);
      for (const group of groups) signal(-group, 'SIGKILL');
      for (const target of targets.pids) if (alive(target)) signal(target, 'SIGKILL');
      // scriptBackend: `script` itself exits once the shell has; this is in case it did not.
      if (terminal.child.scriptPid && alive(terminal.child.scriptPid)) signal(terminal.child.scriptPid, 'SIGKILL');
      if (terminal.timer) clearTimeout(terminal.timer);
      terminal.timer = null;
      terminal.pending = '';
      this.terminals.delete(terminal.id);
    })();
    return terminal.closing;
  }
}

function dimension(value, fallback) {
  return Number.isInteger(value) && value >= 1 && value <= 1000 ? value : fallback;
}

module.exports = { TerminalService, nodePtyBackend, scriptBackend, findProgram, loginShell, shellEnvironment, terminalProcesses, TERMINAL_ID, BATCH_MS, BATCH_CHARS, HIGH_WATER, LOW_WATER };
