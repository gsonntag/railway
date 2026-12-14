// The relay daemon: one per user per machine. It listens only on a Unix socket in the
// user's 0700 relay folder, runs Pi sessions with the shared runner, logs every session
// event with a sequence number, and keeps working while no client is connected. For the side
// panel it also runs terminals (relay/terminals.cjs) and git in a session's recorded folder;
// their content (terminal data, diffs, commit messages) is never logged.
const fs = require('node:fs');
const net = require('node:net');
const { dirname, isAbsolute, join } = require('node:path');
const { PiRunner, canonicalDirectory, sessionTitle, findPi, buildPath } = require('../runner/pi-runner.cjs');
const { PROTOCOL_VERSION, FEATURES, LineReader, RequestError, parseRequest, settledState, cleanErrorMessage, cleanSessionName } = require('./protocol.cjs');
const git = require('../runner/git.cjs');
const { writeCommitMessage, testPi, CommitMessageError } = require('../runner/commit-message.cjs');
const { resolveShellEnv, composeEnv, SHELL_ENV_TIMEOUT_MS } = require('./shell-env.cjs');
const { RelayTerminals, HOME_OWNER } = require('./terminals.cjs');
const { SessionLog } = require('./session-log.cjs');
const { followLog, relayPaths, secureFolder, createLogger } = require('./files.cjs');
const { RELAY_VERSION } = require('./version.cjs');
const { loginPolicy } = require('./system.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const MINUTE = 60_000;
const MAX_COMMIT_MESSAGES = 8;
// Requests that start Pi or git, which wait until the user's shell environment is resolved.
const USES_ENV = new Set(['inspect', 'check_auth', 'thinking_levels', 'start_session', 'prompt', 'session_command', 'commit_message', 'test_pi',
  'git_status', 'git_diff', 'git_branches', 'git_commit', 'git_push']);
// Requests that start Pi work, refused while a Pi update holds the relay (pi_hold).
const STARTS_PI_WORK = new Set(['start_session', 'prompt', 'session_command', 'commit_message', 'test_pi']);
const LOCK_START_GRACE_MS = 10_000;
const envMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

// Runs Pi in the folder the relay recorded for each session.
class RelayRunner extends PiRunner {
  constructor(options, log) {
    super(options);
    this.log = log;
  }

  // A session is "saved" for naming purposes once its first turn was logged.
  savedSession(sessionId) {
    const meta = this.log.meta(sessionId);
    return meta && meta.lastSeq > 0 ? meta : undefined;
  }

  // J: a name given by hand is in the session's meta.
  manualName(sessionId) {
    const meta = this.log.meta(sessionId);
    return meta?.titleSource === 'manual' ? meta.title : undefined;
  }

  async resolveDirectory({ sessionId }) {
    const meta = this.log.meta(sessionId);
    if (!meta) throw new RequestError('This session is not on this host.', 'unknown_session');
    const directory = await canonicalDirectory(meta.cwd);
    if (directory !== meta.cwd) throw new Error('That project folder is unavailable on this host.');
    return directory;
  }

  isAlive(sessionId) {
    // The runner forgets a session whose Pi process exited.
    return this.sessions.has(sessionId);
  }
}

// K2: a new file in a session's folder for /export: pi-session-<time>.html, never overwriting.
function exportPath(folder) {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  for (let index = 1; ; index++) {
    const path = join(folder, `pi-session-${stamp}${index > 1 ? `-${index}` : ''}.html`);
    if (!fs.existsSync(path)) return path;
  }
}

class RelayDaemon {
  // shellEnv: resolve the user's login shell environment for Pi when the daemon starts (host
  // setup, "Pi's environment"). On by default for the real daemon process.
  // script: the relay bundle's path, next to which a macOS host has node-pty (relay/terminals.cjs).
  constructor({ home, env = process.env, idleExitMs, piIdleMs, followStdio = false, onExit = (code) => process.exit(code), terminalBackend, shellEnv = followStdio, script = null } = {}) {
    this.paths = relayPaths(home);
    this.idleExitMs = idleExitMs ?? envMs('RAILYARD_RELAY_IDLE_EXIT_MS', 30 * MINUTE);
    this.piIdleMs = piIdleMs ?? envMs('RAILYARD_RELAY_PI_IDLE_MS', 15 * MINUTE);
    this.onExit = onExit;
    const write = createLogger(this.paths.log);
    // Run as the daemon process, its stdout and stderr follow relay.log across rotations.
    this.log = followStdio ? (message) => { write(message); followLog(this.paths.log); } : write;
    this.sessionLog = new SessionLog(this.paths.sessions);
    // Pi runs with the relay's own Node.js first on its PATH (H3): a Pi whose script starts with
    // "#!/usr/bin/env node" must not pick an older system Node.js the SSH PATH has first.
    this.runner = new RelayRunner({ env: { ...env, PATH: nodeFirstPath(env.PATH) }, emit: (event) => this.onRunnerEvent(event) }, this.sessionLog);
    // The relay's own environment, which the shell's is merged with, and the last resolution's
    // outcome: { status: 'pending' | 'ok' | 'fallback', reason?, shell? }. Never the variables.
    this.baseEnv = env;
    this.resolveShell = shellEnv;
    this.environment = { status: shellEnv ? 'pending' : 'fallback', ...(shellEnv ? {} : { reason: 'not_resolved' }) };
    this.envReady = Promise.resolve();
    this.envLoading = null;
    this.piTests = 0;
    // The connection of a Pi update in progress on this host (pi_hold), or null.
    this.piHolder = null;
    this.clients = new Set();
    this.state = new Map(); // sessionId → { busy, pending, piTimer }
    this.terminals = new RelayTerminals({
      env, script, ...(terminalBackend ? { backend: terminalBackend } : {}),
      send: (client, message) => this.send(client, message),
      onChange: () => this.scheduleIdleExit(),
      log: (text) => this.log(text),
    });
    this.commitMessages = new Map(); // requestId → { client, sessionId, controller }
    this.writing = new Set(); // folders with a commit or push running
    this.idleTimer = null;
    this.stopping = false;
  }

  async start() {
    secureFolder(this.paths.dir);
    if (!(await this.acquireLock())) return false;
    process.umask(0o077);
    try {
      this.recover();
      try { fs.unlinkSync(this.paths.socket); } catch {}
      this.server = net.createServer((socket) => this.accept(socket));
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.paths.socket, () => { this.server.off('error', reject); resolve(); });
      });
      fs.chmodSync(this.paths.socket, 0o600);
    } catch (error) {
      this.releaseLock();
      throw error;
    }
    this.log(`relay ${RELAY_VERSION} started (protocol ${PROTOCOL_VERSION})`);
    if (this.resolveShell) this.envReady = this.loadEnvironment();
    this.scheduleIdleExit();
    return true;
  }

  // One daemon per user: relay.pid is created exclusively. A pid can be reused by an unrelated
  // process after a crash or reboot, so a lock counts as held only while relay.sock answers,
  // or while it is young enough that its daemon may still be starting. Replacing a stale lock
  // is serialised through relay.pid.takeover, also created exclusively: only its holder may
  // delete relay.pid, and it checks again first. Everyone else steps aside; their connect
  // finds the winner's socket.
  async acquireLock() {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.createLock()) return true;
      const seen = await this.lockState();
      if (seen.state === 'held') return false;
      if (seen.state === 'missing') continue;
      if (!this.takeOver()) return false;
      try {
        // Only a lock that is still there and still stale is removed. A missing one may be
        // re-created by a rival at any moment, so it is never "removed" blindly.
        const now = await this.lockState();
        if (now.state === 'held') return false;
        if (now.state === 'stale' && sameFile(fs.statSync(this.paths.lock, { throwIfNoEntry: false }), now.stat)) fs.rmSync(this.paths.lock, { force: true });
      } finally {
        fs.rmSync(this.takeoverPath, { force: true });
      }
    }
    return false;
  }

  get takeoverPath() { return `${this.paths.lock}.takeover`; }

  // The pid is written to a private file first and then linked into place, so relay.pid
  // never exists without its pid in it. link() fails if relay.pid already exists.
  createLock() {
    const temp = `${this.paths.lock}.${process.pid}`;
    fs.writeFileSync(temp, `${process.pid}\n`, { mode: 0o600 });
    try {
      fs.linkSync(temp, this.paths.lock);
      this.lockHeld = true;
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return false;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  // The lock file as it is now: { state: 'missing' }, { state: 'held' } when its socket
  // answers or it is young and names a live process, else { state: 'stale', stat }.
  async lockState() {
    let stat;
    let pid = 0;
    try {
      stat = fs.statSync(this.paths.lock);
      pid = Number(fs.readFileSync(this.paths.lock, 'utf8').trim());
    } catch { return { state: 'missing' }; }
    if (await socketAnswers(this.paths.socket)) return { state: 'held' };
    if (Date.now() - stat.mtimeMs < LOCK_START_GRACE_MS) {
      // A young lock is a daemon still starting unless it plainly names a dead process.
      const valid = Number.isInteger(pid) && pid > 0;
      if (!valid || (pid !== process.pid && alive(pid))) return { state: 'held' };
    }
    return { state: 'stale', stat };
  }

  takeOver() {
    try {
      fs.closeSync(fs.openSync(this.takeoverPath, 'wx', 0o600));
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // A takeover left by a process that died midway is cleared for the next start.
      try { if (Date.now() - fs.statSync(this.takeoverPath).mtimeMs > LOCK_START_GRACE_MS) fs.rmSync(this.takeoverPath, { force: true }); } catch {}
      return false;
    }
  }

  releaseLock() {
    if (!this.lockHeld) return;
    this.lockHeld = false;
    try {
      if (Number(fs.readFileSync(this.paths.lock, 'utf8').trim()) === process.pid) fs.rmSync(this.paths.lock, { force: true });
    } catch {}
  }

  // Sessions left working by a crashed daemon or a reboot become interrupted.
  recover() {
    for (const id of this.sessionLog.load()) {
      const meta = this.sessionLog.meta(id);
      if (meta.state !== 'working') continue;
      const turnId = this.sessionLog.activeTurnId(id);
      if (turnId) this.record(id, { type: 'settled', turnId, aborted: true, failed: false, interrupted: true, at: new Date().toISOString() });
      else this.setState(id, 'interrupted');
      this.log(`session ${id} was working when the relay stopped; marked interrupted`);
    }
  }

  accept(socket) {
    const client = { socket, ready: false, subscriptions: new Set() };
    this.clients.add(client);
    this.scheduleIdleExit();
    this.log(`client connected (${this.clients.size} connected)`);
    const reader = new LineReader((line) => this.receive(client, line), () => {
      this.send(client, { type: 'response', id: null, ok: false, error: 'A request was too large.', code: 'too_large' });
      socket.end();
    });
    socket.on('data', (chunk) => reader.push(chunk));
    socket.on('error', () => {});
    socket.on('close', () => {
      this.clients.delete(client);
      this.terminals.detachClient(client);
      if (this.piHolder === client) {
        this.piHolder = null;
        this.log('Pi update finished; Pi work may start again');
      }
      for (const entry of this.commitMessages.values()) if (entry.client === client) entry.controller.abort();
      this.log(`client disconnected (${this.clients.size} connected)`);
      this.scheduleIdleExit();
    });
  }

  receive(client, line) {
    let request;
    try { request = parseRequest(line); } catch (error) {
      this.send(client, { type: 'response', id: error.requestId ?? null, ok: false, error: error.message, code: error.code });
      return;
    }
    if (!client.ready && request.type !== 'hello') {
      this.send(client, { type: 'response', id: request.id, ok: false, error: 'Send hello first.', code: 'hello_required' });
      return;
    }
    Promise.resolve().then(() => this.handle(client, request)).then(
      (data) => { if (data !== undefined) this.send(client, { type: 'response', id: request.id, ok: true, data }); },
      (error) => {
        const known = error instanceof RequestError || (error instanceof Error && !error.code);
        if (!known) this.log(`request ${request.type} failed: ${error?.code ?? 'error'}`);
        this.send(client, { type: 'response', id: request.id, ok: false, error: known ? error.message : 'The relay could not complete that request.', code: error.code ?? 'failed' });
      },
    );
  }

  async handle(client, { id: requestId, type, params }) {
    if (this.piHolder && STARTS_PI_WORK.has(type)) throw new RequestError('Pi is being updated on this host. Try again in a minute.', 'pi_updating');
    // Registered before anything is awaited (the environment too), so its cancel always finds it.
    if (type === 'commit_message') return this.commitMessage(client, params);
    if (USES_ENV.has(type)) await this.envReady;
    switch (type) {
      case 'pi_busy': return { busy: this.piWorking() };
      case 'pi_hold': {
        if (this.piHolder || this.piWorking()) return { held: false };
        this.piHolder = client;
        this.log('Pi update started; new Pi work waits for it');
        return { held: true };
      }
      case 'hello': return this.hello(client, requestId, params);
      case 'ping': return { pong: true };
      case 'reload_pi': return this.reloadPi();
      case 'use_pi': return this.usePi(params);
      case 'environment': await this.envReady; return { ...this.environment };
      case 'reload_environment': return this.reloadEnvironment();
      case 'test_pi': return this.testPi(params);
      case 'inspect': return this.inspect();
      case 'check_auth': await this.ensureCatalog(); return this.runner.checkAuth(params.modelId);
      case 'thinking_levels': await this.ensureCatalog(); return { levels: await this.runner.thinkingLevels(params.modelId) };
      case 'list_directories': return listDirectories(params.path, this.paths.home);
      case 'list_sessions': return { sessions: this.sessionLog.list() };
      case 'start_session': return this.startSession(params);
      case 'prompt': return this.prompt(params);
      case 'stop': return this.runner.stopSession(params.sessionId);
      case 'rename_session': return this.renameSession(params);
      case 'session_command': return this.sessionCommand(params);
      case 'list_commands': return this.runner.listCommands(params.sessionId);
      case 'set_extensions': return this.setExtensions(params.enabled);
      case 'subscribe': return this.subscribe(client, requestId, params);
      case 'unsubscribe': client.subscriptions.delete(params.sessionId); return { unsubscribed: true };
      // E2: `home: true` names a host terminal, in the relay's own home folder; otherwise the
      // session's recorded folder. The folder never comes from the client.
      case 'terminal_open': return this.terminals.open(client, terminalOwner(params), params.home ? this.paths.home : await this.sessionFolder(params.sessionId), params.cols, params.rows).catch(terminalError);
      case 'terminal_attach': {
        // The reply carries the recent output and is written before any later live output.
        const data = this.terminals.attach(client, terminalOwner(params), params.terminalId);
        this.send(client, { type: 'response', id: requestId, ok: true, data });
        return undefined;
      }
      case 'terminal_detach': return this.terminals.detach(client, terminalOwner(params), params.terminalId);
      case 'terminal_input': this.terminals.input(terminalOwner(params), params.terminalId, params.data); return { written: true };
      case 'terminal_resize': this.terminals.resize(terminalOwner(params), params.terminalId, params.cols, params.rows); return { resized: true };
      case 'terminal_ack': this.terminals.ack(client, params.terminalId, params.count); return { acked: true };
      case 'terminal_busy': return { busy: await this.terminals.busy(terminalOwner(params), params.terminalId) };
      case 'terminal_close': return this.terminals.close(terminalOwner(params), params.terminalId);
      case 'terminal_list': return { terminals: this.terminals.list(terminalOwner(params)) };
      case 'git_status': return gitCall(async () => git.status(await this.sessionFolder(params.sessionId), { env: this.runner.env, base: params.base }));
      case 'git_diff': return gitCall(async () => git.diff(await this.sessionFolder(params.sessionId), params.view, { env: this.runner.env, base: params.base }));
      case 'git_branches': return gitCall(async () => git.listBranches(await this.sessionFolder(params.sessionId), { env: this.runner.env }));
      case 'git_commit': return gitCall(async () => {
        const cwd = await this.sessionFolder(params.sessionId);
        return this.exclusive(cwd, () => git.commit(cwd, params.message, { env: this.runner.env }));
      });
      case 'git_push': return gitCall(async () => {
        const cwd = await this.sessionFolder(params.sessionId);
        return this.exclusive(cwd, () => git.push(cwd, { env: this.runner.env }));
      });
      case 'commit_message_cancel': {
        const entry = this.commitMessages.get(params.requestId);
        if (!entry || entry.client !== client) return { cancelled: false };
        entry.controller.abort();
        return { cancelled: true };
      }
      default: throw new RequestError('Unknown request type.', 'unknown_request');
    }
  }

  hello(client, requestId, { protocol, relayVersion }) {
    const idle = !this.anyWorking() && [...this.clients].every((other) => other === client || !other.ready);
    if (protocol !== PROTOCOL_VERSION) {
      // An idle relay on another protocol exits, so the next connection starts the installed version.
      const restarting = idle;
      this.send(client, { type: 'response', id: requestId, ok: false, code: 'incompatible_protocol', restarting, relayVersion: RELAY_VERSION, protocol: PROTOCOL_VERSION,
        error: `${PRODUCT_NAME} uses relay protocol ${protocol}, but this host's relay ${RELAY_VERSION} uses protocol ${PROTOCOL_VERSION}.` });
      if (restarting) this.shutdown('replaced by a newer protocol');
      return undefined;
    }
    if (relayVersion && relayVersion !== RELAY_VERSION && idle) {
      this.send(client, { type: 'response', id: requestId, ok: false, code: 'restarting', restarting: true, relayVersion: RELAY_VERSION, protocol: PROTOCOL_VERSION,
        error: `This host's relay ${RELAY_VERSION} is restarting as ${relayVersion}.` });
      this.shutdown(`replaced by ${relayVersion}`);
      return undefined;
    }
    client.ready = true;
    this.login ??= loginPolicy();
    return { protocol: PROTOCOL_VERSION, relayVersion: RELAY_VERSION, features: FEATURES, platform: process.platform, arch: process.arch, node: process.version, pid: process.pid, login: this.login };
  }

  // The folder the relay recorded for a session, as for Pi. Terminals and git never take a path.
  async sessionFolder(sessionId) {
    return this.runner.resolveDirectory({ sessionId });
  }

  // One commit or push at a time per folder; reads may run alongside.
  async exclusive(cwd, operation) {
    if (this.writing.has(cwd)) throw new RequestError('Another commit or push is running. Try again in a moment.', 'busy');
    this.writing.add(cwd);
    try { return await operation(); } finally { this.writing.delete(cwd); }
  }

  // "Let AI write it" on this host: one Pi call with no session and no tools, using the
  // session's model. The diff and the message are never logged.
  async commitMessage(client, { sessionId, requestId }) {
    if (this.commitMessages.has(requestId)) throw new RequestError('Invalid request.');
    if ([...this.commitMessages.values()].some((entry) => entry.sessionId === sessionId)) throw new RequestError('A message is already being written for this session.', 'busy');
    if (this.commitMessages.size >= MAX_COMMIT_MESSAGES) throw new RequestError('Too many messages are being written. Try again in a moment.', 'busy');
    // Registered before anything is awaited, so a cancel sent right after the request finds it.
    const controller = new AbortController();
    this.commitMessages.set(requestId, { client, sessionId, controller });
    this.scheduleIdleExit();
    try {
      await this.envReady;
      const cwd = await this.sessionFolder(sessionId);
      await this.ensureCatalog();
      const modelId = this.sessionLog.meta(sessionId)?.modelId;
      if (!this.runner.models.some(({ id }) => id === modelId)) throw new RequestError('This session’s model is no longer available in Pi on this host. Pick another model in the chat first.', 'model_unavailable');
      if (controller.signal.aborted) throw new RequestError('Writing the message was cancelled.', 'cancelled');
      const executable = this.runner.catalog?.process?.spawnfile || await findPi(this.runner.executablePath, this.runner.env.PATH);
      return { message: await writeCommitMessage({ cwd, executable, env: this.runner.env, modelId, signal: controller.signal, gitOptions: { env: this.runner.env } }) };
    } catch (error) {
      if (error instanceof CommitMessageError || error instanceof git.GitError) throw new RequestError(error.message, error.code);
      throw error;
    } finally {
      this.commitMessages.delete(requestId);
      this.scheduleIdleExit();
    }
  }

  // Resolves the user's shell environment and gives it to Pi (and git). On failure Pi keeps the
  // relay's own environment, the plain SSH one. Only the outcome is logged, never a variable.
  loadEnvironment() {
    this.envLoading ??= (async () => {
      const result = await resolveShellEnv({ env: this.baseEnv, home: this.paths.home, timeoutMs: envMs('RAILYARD_RELAY_SHELL_ENV_TIMEOUT_MS', SHELL_ENV_TIMEOUT_MS) })
        .catch(() => ({ status: 'fallback', reason: 'spawn', shell: null }));
      const env = result.status === 'ok' ? composeEnv(this.baseEnv, result.env) : this.baseEnv;
      this.runner.env = { ...env, PATH: buildPath(nodeFirstPath(env.PATH)) };
      this.environment = { status: result.status, ...(result.reason ? { reason: result.reason } : {}), ...(result.shell ? { shell: result.shell } : {}) };
      this.log(result.status === 'ok' ? `shell environment loaded from ${result.shell}` : `shell environment not loaded (${result.reason}); Pi uses the SSH environment`);
      return this.environment;
    })().finally(() => { this.envLoading = null; });
    return this.envLoading;
  }

  // "Reload environment": resolve it again, then restart idle Pi processes so they get it.
  // Working sessions keep theirs until their Pi next starts.
  async reloadEnvironment() {
    await this.envReady;
    this.envReady = this.loadEnvironment();
    const environment = await this.envReady;
    await this.reloadPi();
    return { ...environment };
  }

  // "Test Pi": one throwaway prompt with the default model (or the one named): no saved
  // session, no tools. Returns Pi's reply or its own error. Neither is logged.
  async testPi({ modelId }) {
    if (this.piTests > 0) throw new RequestError('Pi is already being tested on this host.', 'busy');
    this.piTests++;
    this.scheduleIdleExit();
    try {
      await this.ensureCatalog();
      const model = modelId ? this.runner.models.find(({ id }) => id === modelId) : this.runner.models[0];
      if (!model) throw new RequestError('That model is not available in Pi on this host.', 'model_unavailable');
      const executable = this.runner.catalog?.process?.spawnfile || await findPi(this.runner.executablePath, this.runner.env.PATH);
      const result = await testPi({ executable, env: this.runner.env, modelId: model.id });
      return { ...result, modelId: model.id, modelName: model.name };
    } finally {
      this.piTests--;
      this.scheduleIdleExit();
    }
  }

  async ensureCatalog() {
    const result = await this.runner.inspect();
    if (result.status !== 'ready') {
      this.runner.inspectPromise = null; // Look again next time; Pi may have been fixed.
      throw new RequestError(result.message || 'Pi is not ready on this host.', 'pi_not_ready');
    }
    return result;
  }

  async inspect() {
    const result = await this.runner.inspect();
    if (result.status !== 'ready') this.runner.inspectPromise = null;
    return result;
  }

  // The Pi setup changed: drop the catalog and stop every idle session's Pi, so the next
  // request reads the new setup. Sessions that are working, or about to, are left alone and
  // pick up the change when their Pi next starts.
  async reloadPi() {
    const idle = [...this.runner.sessions.keys()].filter((id) => !this.sessionState(id).busy && !this.runner.isWorking(id));
    let stopped = 0;
    for (const sessionId of idle) {
      if (await this.runner.releaseSession(sessionId).catch(() => false)) stopped++;
    }
    await this.runner.resetCatalog();
    this.log(`Pi setup changed; stopped ${stopped} idle Pi process${stopped === 1 ? '' : 'es'} and dropped the model catalog`);
    return { stopped };
  }

  // K3: whether Pi loads extensions here, as the host's setting in Railyard says. A change
  // stops idle Pi processes and drops the catalog, as reload_pi does.
  async setExtensions(enabled) {
    const changed = this.runner.extensions !== enabled;
    this.runner.extensions = enabled;
    if (changed) {
      await this.reloadPi();
      this.log(`Pi extensions ${enabled ? 'on' : 'off'}`);
    }
    return { extensions: enabled, changed };
  }

  // Railyard's setup names the Pi to start (H3). A different Pi, or reload after an update in
  // place, stops idle Pi processes and drops the catalog, as reload_pi does; working sessions
  // keep theirs until their Pi next starts.
  async usePi({ path, reload = false }) {
    try {
      await fs.promises.access(path, fs.constants.X_OK);
      if (!(await fs.promises.stat(path)).isFile()) throw new Error('not a file');
    } catch {
      throw new RequestError('That Pi is not on this host.', 'pi_missing');
    }
    const changed = this.runner.executablePath !== path;
    this.runner.executablePath = path;
    if (changed || reload) await this.reloadPi();
    return { changed };
  }

  async startSession({ sessionId, cwd, modelId, thinkingLevel }) {
    await this.ensureCatalog();
    if (!this.sessionLog.has(sessionId)) {
      if (cwd === undefined) throw new RequestError('Choose a project folder before starting a session.');
      const directory = await canonicalDirectory(resolvePath(cwd, this.paths.home));
      this.sessionLog.create({ id: sessionId, cwd: directory, modelId, effort: thinkingLevel });
      this.log(`session ${sessionId} created`);
    } else if (cwd !== undefined) {
      const directory = await canonicalDirectory(resolvePath(cwd, this.paths.home)).catch(() => null);
      if (directory !== this.sessionLog.meta(sessionId).cwd) throw new RequestError('A session cannot change its project folder.');
    }
    await this.ensurePi(sessionId, modelId, thinkingLevel);
    return { sessionId, cwd: this.sessionLog.meta(sessionId).cwd };
  }

  // Starts the session's Pi if it is not running. Requests that need it at the same moment (a
  // prompt, a slash command, start_session) share one start instead of the runner refusing the
  // second as "already starting".
  ensurePi(sessionId, modelId, thinkingLevel) {
    if (this.runner.isAlive(sessionId)) return Promise.resolve();
    const state = this.sessionState(sessionId);
    if (state.starting) return state.starting;
    const starting = (async () => {
      await this.runner.releaseSession(sessionId).catch(() => {});
      await this.runner.startSession({ sessionId, modelId, thinkingLevel });
    })().finally(() => { if (state.starting === starting) state.starting = null; });
    state.starting = starting;
    return starting;
  }

  // J: a name given by hand. It goes into the session's meta, as a `renamed` event to every
  // subscribed client, and to Pi now if it runs for the session (else when it next starts).
  // relay.log says a session was renamed, never the name.
  async renameSession({ sessionId, name }) {
    const meta = this.sessionLog.meta(sessionId);
    if (!meta) throw new RequestError('This session is not on this host.', 'unknown_session');
    const title = cleanSessionName(name);
    if (title === undefined) throw new RequestError('Enter a session name.');
    if (meta.title !== title || meta.titleSource !== 'manual') {
      this.sessionLog.update(sessionId, { title, titleSource: 'manual' });
      this.record(sessionId, { type: 'renamed', title, at: new Date().toISOString() });
      this.log(`session ${sessionId} renamed`);
    }
    await this.runner.sendName(sessionId, title);
    return { title };
  }

  // K2: one of the app's slash commands for a session, through Pi's RPC (never as a message).
  // A Pi stopped while idle starts again for it, except for /model and /thinking, which the
  // next prompt sets anyway. An export is written into the session's folder under a new name,
  // never a path from the client. relay.log names the command only.
  async sessionCommand({ sessionId, command, ...args }) {
    const meta = this.sessionLog.meta(sessionId);
    if (!meta) throw new RequestError('This session is not on this host.', 'unknown_session');
    const state = this.sessionState(sessionId);
    // /compact holds the session like a prompt from the check on, so a prompt that arrives
    // while its Pi starts is told Pi is busy instead of running alongside it.
    const claims = command === 'compact';
    if (claims) {
      if (state.busy || this.runner.isWorking(sessionId)) throw new RequestError('Pi is working on this session. Try /compact when it finishes.', 'busy');
      state.busy = true;
    }
    clearTimeout(state.piTimer);
    this.scheduleIdleExit();
    try {
      await this.ensureCatalog();
      const lazy = command === 'model' || command === 'thinking';
      if (!lazy) await this.ensurePi(sessionId, meta.modelId, meta.effort);
      const outputPath = command === 'export' ? exportPath(meta.cwd) : undefined;
      const result = await this.runner.runCommand(sessionId, command, { ...args, ...(outputPath ? { outputPath } : {}) });
      this.log(`session ${sessionId} command ${command}`);
      return result;
    } finally {
      if (claims) state.busy = false;
      this.afterTurn(sessionId);
    }
  }

  // Only one prompt runs per session. Events that arrive before Pi accepts the prompt are
  // held, so the log always has turn_started before the turn's text.
  async prompt({ sessionId, turnId, message, modelId, thinkingLevel, delivery }) {
    const meta = this.sessionLog.meta(sessionId);
    if (!meta) throw new RequestError('This session is not on this host.', 'unknown_session');
    const state = this.sessionState(sessionId);
    if (state.busy || this.runner.isWorking(sessionId)) throw new RequestError('Pi is already working on this session.', 'busy');
    state.busy = true;
    clearTimeout(state.piTimer);
    this.scheduleIdleExit();
    try {
      await this.ensureCatalog();
      await this.ensurePi(sessionId, modelId, thinkingLevel);
      state.pending = { turnId, held: [] };
      const startedAt = new Date().toISOString();
      const result = await this.runner.prompt({ sessionId, turnId, message, modelId, thinkingLevel, ...(delivery ? { delivery } : {}) });
      const held = state.pending.held;
      state.pending = null;
      if (!result.accepted) {
        state.busy = false;
        this.afterTurn(sessionId);
        return result;
      }
      if (meta.titleSource !== 'manual' && (meta.lastSeq === 0 || meta.title === 'New session')) this.sessionLog.update(sessionId, { title: sessionTitle(message) });
      this.sessionLog.update(sessionId, { modelId, effort: thinkingLevel });
      const modelName = this.runner.models.find(({ id }) => id === modelId)?.name ?? modelId;
      this.record(sessionId, { type: 'turn_started', turnId, prompt: message, modelId, modelName, effort: thinkingLevel, ...(delivery ? { delivery } : {}), at: startedAt });
      this.log(`session ${sessionId} turn started`);
      for (const event of held) this.onRunnerEvent(event);
      return result;
    } catch (error) {
      state.pending = null;
      state.busy = false;
      this.afterTurn(sessionId);
      throw error;
    }
  }

  onRunnerEvent(event) {
    const { sessionId, type } = event;
    if (!this.sessionLog.has(sessionId)) return;
    const state = this.sessionState(sessionId);
    if (state.pending) {
      state.pending.held.push(event);
      return;
    }
    const at = new Date().toISOString();
    if (type === 'text') this.record(sessionId, { type, turnId: event.turnId, text: event.text });
    else if (type === 'activity') this.record(sessionId, { type, turnId: event.turnId, label: event.label });
    else if (type === 'settled') {
      // A stop requested before Pi accepted the prompt settles a turn that was never logged.
      if (this.sessionLog.activeTurnId(sessionId) !== event.turnId) return;
      // Pi's error goes to the session's event log, which holds the transcript, never to relay.log.
      const errorMessage = event.failed ? cleanErrorMessage(event.errorMessage) : undefined;
      this.record(sessionId, { type, turnId: event.turnId, aborted: event.aborted, failed: event.failed, ...(errorMessage ? { errorMessage } : {}), at });
      this.log(`session ${sessionId} turn settled (${event.aborted ? 'stopped' : event.failed ? 'failed' : 'done'})`);
    } else if (type === 'exit') {
      // Pi exiting while idle is not a failure: the next prompt resumes the session.
      if (state.busy || this.sessionLog.meta(sessionId).state === 'working') this.record(sessionId, { type: 'exit', at });
      this.log(`session ${sessionId} Pi process exited`);
    }
  }

  // Appends an event, updates the session's state and sends it to subscribed clients.
  record(sessionId, event) {
    const record = this.sessionLog.append(sessionId, event);
    this.broadcast(sessionId, record);
    if (event.type === 'turn_started') this.setState(sessionId, 'working');
    if (event.type === 'settled') {
      this.setState(sessionId, settledState(event));
      this.sessionState(sessionId).busy = false;
      this.afterTurn(sessionId);
    }
    if (event.type === 'exit' && this.sessionLog.meta(sessionId).state === 'working') {
      this.setState(sessionId, 'failed');
      this.sessionState(sessionId).busy = false;
      this.afterTurn(sessionId);
    }
  }

  setState(sessionId, state) {
    if (this.sessionLog.meta(sessionId).state === state) return;
    this.sessionLog.update(sessionId, { state });
    this.broadcast(sessionId, this.sessionLog.append(sessionId, { type: 'state', state }));
  }

  broadcast(sessionId, { seq, event }) {
    for (const client of this.clients) {
      if (client.subscriptions.has(sessionId)) this.send(client, { type: 'event', sessionId, seq, event });
    }
  }

  // Replays logged events after afterSeq, then streams live ones. Reading the log, writing
  // the replay and joining the subscribers happen in one tick, so nothing is missed or repeated.
  subscribe(client, requestId, { sessionId, afterSeq }) {
    const meta = this.sessionLog.meta(sessionId);
    if (!meta) throw new RequestError('This session is not on this host.', 'unknown_session');
    const records = this.sessionLog.readAfter(sessionId, afterSeq);
    for (const { seq, event } of records) this.send(client, { type: 'event', sessionId, seq, event });
    client.subscriptions.add(sessionId);
    this.send(client, { type: 'response', id: requestId, ok: true, data: {
      lastSeq: meta.lastSeq, state: meta.state, title: meta.title, ...(meta.titleSource ? { titleSource: meta.titleSource } : {}), cwd: meta.cwd, replayed: records.length,
      activeTurnId: this.sessionLog.activeTurnId(sessionId),
    } });
    return undefined;
  }

  sessionState(sessionId) {
    let state = this.state.get(sessionId);
    if (!state) this.state.set(sessionId, state = { busy: false, pending: null, piTimer: null, starting: null });
    return state;
  }

  // Stops an idle session's Pi after a while; the next prompt resumes it with --session-id.
  afterTurn(sessionId) {
    const state = this.sessionState(sessionId);
    clearTimeout(state.piTimer);
    state.piTimer = setTimeout(() => {
      if (state.busy) return;
      this.runner.releaseSession(sessionId).then((released) => {
        if (released) this.log(`session ${sessionId} Pi stopped after being idle`);
      }, () => {});
    }, this.piIdleMs);
    state.piTimer.unref?.();
    this.scheduleIdleExit();
  }

  // Work keeps the relay running: a working Pi session, an open terminal or a commit message
  // being written.
  // Pi doing something for someone: a session turn (from the moment a prompt is accepted), a
  // commit message, Test Pi or /compact. Idle Pi processes and terminals don't count.
  piWorking() {
    if (this.commitMessages.size > 0 || this.piTests > 0) return true;
    for (const [id, state] of this.state) if (state.busy || this.runner.isWorking(id)) return true;
    return this.sessionLog.list().some((session) => session?.state === 'working');
  }

  anyWorking() {
    if (this.terminals.size > 0 || this.commitMessages.size > 0 || this.piTests > 0) return true;
    for (const [id, state] of this.state) if (state.busy || this.runner.isWorking(id)) return true;
    return false;
  }

  // Exits after the idle timeout with no clients, no working session and no open terminal.
  scheduleIdleExit() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.stopping || this.clients.size || this.anyWorking()) return;
    this.idleTimer = setTimeout(() => {
      if (!this.clients.size && !this.anyWorking()) this.shutdown('idle');
    }, this.idleExitMs);
  }

  send(client, message) {
    if (!client.socket.destroyed && client.socket.writable) client.socket.write(`${JSON.stringify(message)}\n`);
  }

  // An unexpected error: nothing async can be trusted any more. Kill Pi so no orphan keeps
  // working with nobody recording it, free the socket and lock, and exit.
  crash(error) {
    this.log(`relay crashed: ${error?.code ?? error?.name ?? 'error'}`);
    try { this.runner.killAll(); } catch {}
    try { this.terminals.killAllSync(); } catch {}
    try { this.server?.close(); } catch {}
    if (this.lockHeld) try { fs.unlinkSync(this.paths.socket); } catch {}
    try { this.releaseLock(); } catch {}
  }

  async shutdown(reason) {
    if (this.stopping) return;
    this.stopping = true;
    clearTimeout(this.idleTimer);
    this.log(`relay stopping: ${reason}`);
    for (const state of this.state.values()) clearTimeout(state.piTimer);
    // Work stopped by a shutdown signal is recorded as interrupted.
    for (const [id, state] of this.state) {
      if (!state.busy && !this.runner.isWorking(id)) continue;
      const turnId = this.sessionLog.activeTurnId(id);
      if (turnId) this.record(id, { type: 'settled', turnId, aborted: true, failed: false, interrupted: true, at: new Date().toISOString() });
    }
    for (const entry of this.commitMessages.values()) entry.controller.abort();
    await this.terminals.closeAll().catch(() => {});
    this.server?.close();
    for (const client of this.clients) client.socket.end();
    if (this.lockHeld) try { fs.unlinkSync(this.paths.socket); } catch {}
    this.releaseLock();
    await this.runner.close().catch(() => {});
    this.onExit(0);
  }
}

// git's and the terminal service's errors are short and display-safe: they reach the client as
// request errors (with their codes), and are never logged.
async function gitCall(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof git.GitError) throw new RequestError(error.message, error.code);
    throw error;
  }
}

// A terminal request's owner: the host's home (E2) or a session; undefined for all of them.
function terminalOwner(params) {
  return params.home ? HOME_OWNER : params.sessionId;
}

function terminalError(error) {
  if (error instanceof RequestError) throw error;
  throw new RequestError(error?.message && /^(?:Terminals need|The terminal could not|This host already has)/u.test(error.message) ? error.message : 'The terminal could not start on this host.', error?.code ?? 'terminal_failed');
}

// True when something accepts connections on the socket. Only a missing socket or a refused
// connection means no daemon; a slow answer is treated as a running daemon.
function socketAnswers(path) {
  return new Promise((resolve) => {
    const socket = net.connect(path);
    const done = (answer) => { clearTimeout(timer); socket.destroy(); resolve(answer); };
    const timer = setTimeout(() => done(true), 2_000);
    socket.once('connect', () => done(true));
    socket.once('error', (error) => done(!['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(error.code)));
  });
}

function sameFile(a, b) {
  return Boolean(a && b) && a.ino === b.ino && a.dev === b.dev && a.mtimeMs === b.mtimeMs;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// PATH with the relay's Node.js folder first: the one Railyard chose (RAILYARD_RELAY_NODE, set
// by the command that starts the relay), else this process's.
function nodeFirstPath(value = '', node = process.env.RAILYARD_RELAY_NODE) {
  const folder = typeof node === 'string' && node.startsWith('/') ? dirname(node) : dirname(process.execPath);
  return [...new Set([folder, ...String(value).split(':').filter(Boolean)])].join(':');
}

function resolvePath(input, home) {
  if (!input || input === '~') return home;
  if (input.startsWith('~/')) return join(home, input.slice(2));
  return isAbsolute(input) ? input : join(home, input);
}

// Folder names only. Never file names, contents or other metadata.
async function listDirectories(input, home) {
  const path = await canonicalDirectory(resolvePath(input, home)).catch(() => {
    throw new RequestError('That folder is unavailable on this host.', 'unavailable');
  });
  let entries;
  try { entries = await fs.promises.readdir(path, { withFileTypes: true }); } catch {
    throw new RequestError('That folder cannot be read on this host.', 'unavailable');
  }
  const names = [];
  for (const entry of entries) {
    if (entry.isDirectory()) names.push(entry.name);
    else if (entry.isSymbolicLink()) {
      try { if ((await fs.promises.stat(join(path, entry.name))).isDirectory()) names.push(entry.name); } catch {}
    }
  }
  names.sort((a, b) => a.localeCompare(b));
  return { path, parent: path === '/' ? null : dirname(path), home, entries: names.slice(0, 5_000) };
}

module.exports = { nodeFirstPath, RelayDaemon, listDirectories, resolvePath };
