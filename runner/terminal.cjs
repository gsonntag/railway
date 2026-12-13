// Terminals: a login shell in a PTY per terminal, with batched output and flow control.
// Used by Electron main for local terminals, and later by the relay. The PTY backend is
// pluggable: the default loads node-pty lazily, so nothing native is loaded until a
// terminal opens. Terminal input and output are never logged or written anywhere.
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { accessSync, constants } = require('node:fs');
const { userInfo } = require('node:os');
const { isAbsolute } = require('node:path');

const BATCH_MS = 16;
const BATCH_CHARS = 32 * 1024;
// Output sent but not yet acknowledged by the viewer. Above HIGH_WATER the PTY is paused, so
// a flood (`yes`) waits for the viewer instead of filling memory; below LOW_WATER it resumes.
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const KILL_GRACE_MS = 500;
const TERMINAL_ID = /^[A-Za-z0-9_-]{22}$/u;

/** The default backend: node-pty, loaded on first use. */
function nodePtyBackend() {
  let pty;
  return {
    spawn(file, args, { cwd, env, cols, rows }) {
      pty ??= require('node-pty');
      const child = pty.spawn(file, args, { name: 'xterm-256color', cwd, env, cols, rows, encoding: 'utf8' });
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

function runPs(args) {
  return new Promise((resolve, reject) => {
    execFile('ps', args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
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

  /** Starts the login shell in cwd. The caller has already resolved cwd from a session. */
  async open({ owner, cwd, cols = 80, rows = 24 }) {
    if (this.closing) throw new Error('Railyard is closing.');
    const shell = this.shell ?? loginShell(this.env);
    const terminalId = randomBytes(16).toString('base64url');
    const child = this.backend.spawn(shell, ['-l'], { cwd, env: shellEnvironment(this.env, shell), cols: dimension(cols, 80), rows: dimension(rows, 24) });
    const terminal = { id: terminalId, owner, child, pending: '', timer: null, unacked: 0, paused: false, exited: false, closing: null };
    this.terminals.set(terminalId, terminal);
    child.onData((data) => this.output(terminal, data));
    child.onExit(({ exitCode, signal: exitSignal }) => {
      terminal.exited = true;
      this.flush(terminal);
      this.terminals.delete(terminalId);
      this.emit(owner, { type: 'exit', terminalId, exitCode: exitCode ?? null, signal: exitSignal ?? null });
    });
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

  /** True while a program other than the shell runs in the foreground. */
  async busy(owner, terminalId) {
    const terminal = this.get(owner, terminalId);
    if (terminal.exited) return false;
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
    }
  }

  get size() {
    return this.terminals.size;
  }

  output(terminal, data) {
    terminal.pending += data;
    if (terminal.pending.length >= this.batchChars) this.flush(terminal);
    else terminal.timer ??= setTimeout(() => this.flush(terminal), this.batchMs);
  }

  flush(terminal) {
    if (terminal.timer) clearTimeout(terminal.timer);
    terminal.timer = null;
    if (!terminal.pending) return;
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

module.exports = { TerminalService, nodePtyBackend, loginShell, shellEnvironment, terminalProcesses, TERMINAL_ID, BATCH_MS, BATCH_CHARS, HIGH_WATER, LOW_WATER };
