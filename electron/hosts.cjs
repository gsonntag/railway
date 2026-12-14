// Railyard's hosts behind one backend interface: LocalHost wraps the local Pi runner,
// RemoteHost reaches a relay over SSH. HostRegistry keeps the saved host list
// (<userData>/hosts.json), routes each session to its host, and applies relay events to
// the session cache. It never connects at launch, except for R7's auto-reconnect.
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { join } = require('node:path');
const { SshHost, HostError, validateAlias, checkRuntime, checkAuthInfo, checkLevels, checkListing } = require('./ssh-host.cjs');
const { validNodePath, VERSION_PATTERN: NODE_VERSION_PATTERN } = require('./host-node.cjs');
const { piRecord } = require('./host-pi.cjs');
const { ID_PATTERN, TERMINAL_ID_PATTERN, turnFromStarted, settledStatus, settledState, cleanErrorMessage, cleanSessionName, cleanCommandResult, cleanPiCommands } = require('../relay/protocol.cjs');
const { sessionTitle, validateId, findPi, buildPath } = require('../runner/pi-runner.cjs');
const { agentDir, piModelsCheck, piModelList } = require('../runner/pi-setup.cjs');
const { PiSetupCopies, localEnd, remoteEnd } = require('./pi-setup-copy.cjs');
const { validateFix, SETUP_FIXES } = require('./host-assist.cjs');
const { environmentMessage } = require('./host-maintenance.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const HOSTS_VERSION = 1;
const HOST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const LOCAL = 'local';
// How long a shown host key can be accepted.
const HOST_KEY_SCAN_MS = 10 * 60_000;
const envMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
// Errors that a later attempt may fix by itself, so an open session keeps retrying.
const TRANSIENT = new Set(['unreachable', 'timeout', 'closed', 'disconnected', 'relay_unavailable']);

function validateHostId(id) {
  if (typeof id !== 'string' || !HOST_ID_PATTERN.test(id)) throw new Error('Invalid host identifier.');
  return id;
}

function validateLabel(label, alias) {
  if (label === undefined || label === null || label === '') return alias;
  if (typeof label !== 'string' || label.length > 60 || /[\u0000-\u001f\u007f]/u.test(label)) throw new Error('Use a label of up to 60 characters.');
  return label.trim() || alias;
}

// The Node.js a host's relay runs with, as recorded in hosts.json (H2): its absolute path,
// version, where it came from and whether Railyard installed it. Anything else is dropped.
const NODE_SOURCES = new Set(['path', 'nvm', 'fnm', 'volta', 'asdf', 'mise', 'homebrew', 'usr-local', 'railyard']);
function nodeRecord(node) {
  if (!node || !validNodePath(node.path) || typeof node.version !== 'string' || !NODE_VERSION_PATTERN.test(node.version) || !NODE_SOURCES.has(node.source)) return undefined;
  return { path: node.path, version: node.version, source: node.source, railyard: node.source === 'railyard' };
}

function validateRemotePath(path) {
  if (path === undefined || path === null) return undefined;
  if (typeof path !== 'string' || path.length > 4096 || path.includes('\0')) throw new Error('Enter a folder path of up to 4,096 characters.');
  return path;
}

// The local computer, through the existing local runner. Its folders come from the
// desktop folder dialog only.
class LocalHost {
  constructor(server) {
    this.server = server;
    this.id = LOCAL;
  }

  inspect() { return this.server.inspect(); }
  checkAuth(modelId) { return this.server.checkAuth(modelId); }
  thinkingLevels(modelId) { return this.server.thinkingLevels(modelId); }
  chooseFolder(folder) { return this.server.selectProject(folder); }
  startSession(options) { return this.server.startSession(options); }
  prompt(options) { return this.server.prompt(options); }
  stop(sessionId) { return this.server.stopSession(sessionId); }
  subscribe() { return Promise.resolve(); }
  // After a Pi setup import: forget the cached model catalog and read Pi's again. Open
  // sessions pick the change up when their Pi next starts.
  async refreshSetup() {
    await this.server.resetCatalog();
    return this.server.inspect();
  }
  close() { return this.server.close(); }
}

// One saved SSH host and its relay connection.
class RemoteHost extends EventEmitter {
  constructor(record, { relay, env, makeSsh, nodeCacheDir = null, onRecord = () => {} }) {
    super();
    this.record = record;
    this.relay = relay;
    this.env = env;
    this.makeSsh = makeSsh;
    this.nodeCacheDir = nodeCacheDir;
    this.onRecord = onRecord;
    this.ssh = null;
    this.status = 'disconnected';
    this.message = '';
    this.code = '';
    this.runtime = null;
    this.connecting = null;
    this.pending = null;
    this.generation = 0;
    this.retryTimer = null;
    this.retryDelay = 0;
    this.facts = null;
    this.steps = null; // the last setup run's checklist (electron/host-setup.cjs)
    // H5: values the assisted fixes need, kept from the last failure: Pi's provider when Pi is
    // not signed in, and the user linger was refused for.
    this.piProvider = null;
    this.lingerUser = null;
    // H6: how the relay resolved Pi's environment on the current connection ({ status, reason?,
    // shell? }, never the variables).
    this.environment = null;
  }

  get id() { return this.record.id; }

  // Records the Node.js the relay runs with in hosts.json, so the next connect prefers it.
  recordNode(value) {
    const node = nodeRecord(value);
    if (!node || JSON.stringify(node) === JSON.stringify(this.record.node)) return;
    this.record.node = node;
    this.onRecord();
  }

  // Records the Pi the relay runs (H3) the same way.
  recordPi(value) {
    const pi = piRecord(value);
    if (!pi || JSON.stringify(pi) === JSON.stringify(this.record.pi)) return;
    this.record.pi = pi;
    this.onRecord();
  }

  // What every SshHost for this host is made with.
  sshOptions() {
    return { id: this.id, alias: this.record.alias, relay: this.relay, env: this.env, recordedNode: this.record.node ?? null, nodeCacheDir: this.nodeCacheDir, recordedPi: this.record.pi ?? null, extensions: this.record.extensions === true };
  }
  get connected() { return this.status === 'connected' && Boolean(this.ssh?.connected); }

  info() {
    const { id, label, alias, autoReconnect } = this.record;
    // The code lets the window offer a fix, e.g. copying a Pi setup when Pi isn't signed in.
    return { id, kind: 'ssh', label, alias, autoReconnect, extensions: this.record.extensions === true, status: this.status, ...(this.message ? { message: this.message } : {}), ...(this.code && this.status !== 'connected' ? { code: this.code } : {}),
      ...(this.steps ? { steps: this.steps.map((step) => ({ ...step, ...(step.action ? { action: { ...step.action } } : {}), ...(step.log ? { log: [...step.log] } : {}) })) } : {}),
      ...(this.record.removed ? { removed: true } : {}),
      ...(this.environment && this.status === 'connected' ? { environment: { ...this.environment, message: environmentMessage(this.environment, label) } } : {}) };
  }

  setStatus(status, message = '', code = '') {
    this.status = status;
    this.message = message;
    this.code = code;
    this.emit('status', this.info());
  }

  connect() {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    if (!this.relay) {
      this.setStatus('attention', `This copy of ${PRODUCT_NAME} has no relay to install. Rebuild it with npm run build.`, 'bundle');
      return Promise.reject(new HostError(this.message, 'bundle'));
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.setStatus('connecting');
    // disconnect() bumps the generation, so an attempt that finishes after it is closed, not kept.
    const generation = ++this.generation;
    const cancelled = () => new HostError(`Connecting to ${this.record.label} was cancelled.`, 'cancelled');
    const ssh = this.makeSsh(this.sshOptions());
    this.pending = ssh;
    // Each step's progress updates the host row's checklist. A cancelled attempt's are dropped.
    ssh.on('setup', (steps) => {
      if (generation !== this.generation) return;
      this.steps = steps;
      this.emit('status', this.info());
    });
    const attempt = ssh.connect().then((result) => {
      if (generation !== this.generation) {
        ssh.close();
        throw cancelled();
      }
      this.ssh = ssh;
      this.runtime = result.runtime;
      this.facts = result.facts;
      this.environment = result.environment ?? null;
      this.recordNode(ssh.node);
      this.recordPi(ssh.pi);
      this.retryDelay = 0;
      ssh.on('event', (event) => this.emit('relay-event', event));
      ssh.on('terminal', (message) => this.emit('terminal', message));
      ssh.once('close', () => {
        if (this.ssh !== ssh) return;
        this.ssh = null;
        this.setStatus('disconnected', `The connection to ${this.record.label} was lost.`, 'closed');
        this.emit('dropped');
      });
      this.setStatus('connected');
      this.emit('connected');
    }, (error) => {
      ssh.close();
      if (generation !== this.generation) throw cancelled();
      // A later step (e.g. Pi sign-in) failed; the Node.js and Pi chosen or installed stay recorded.
      this.recordNode(ssh.node);
      this.recordPi(ssh.pi);
      const code = error?.code ?? 'closed';
      this.piProvider = code === 'pi_signin' && typeof error.provider === 'string' ? error.provider : null;
      const message = error instanceof HostError ? error.message : `${PRODUCT_NAME} could not connect to ${this.record.label}. Retry to reconnect.`;
      this.setStatus(TRANSIENT.has(code) ? 'disconnected' : 'attention', message, code);
      throw new HostError(message, code);
    }).finally(() => {
      if (this.connecting === attempt) this.connecting = null;
      if (this.pending === ssh) this.pending = null;
    });
    this.connecting = attempt;
    return attempt;
  }

  disconnect() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.generation++;
    const pending = this.pending;
    this.pending = null;
    this.connecting = null;
    pending?.cancel?.();
    pending?.close();
    const ssh = this.ssh;
    this.ssh = null;
    ssh?.close();
    if (this.status !== 'disconnected' || this.message) this.setStatus('disconnected');
    // A connection closed on purpose (idle, Disconnect, quit) is not "dropped", but the side
    // panel's remote terminals still need to know their output stopped.
    if (ssh) this.emit('closed');
  }

  request(type, params, timeout) {
    if (!this.connected) return Promise.reject(new HostError(`${PRODUCT_NAME} is not connected to ${this.record.label}. Reconnect, then retry.`, 'disconnected'));
    return this.ssh.request(type, params, timeout);
  }

  scheduleRetry(base, max, shouldRetry) {
    if (this.retryTimer || this.connecting || this.connected || !TRANSIENT.has(this.code || 'closed')) return;
    this.retryDelay = this.retryDelay ? Math.min(this.retryDelay * 2, max) : base;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!shouldRetry()) return;
      this.connect().catch((error) => { if (error?.code !== 'cancelled') this.scheduleRetry(base, max, shouldRetry); });
    }, this.retryDelay);
    this.retryTimer.unref?.();
  }
}

class HostRegistry {
  constructor({ dir, localServer, store, relay = null, env = process.env, emit = () => {}, makeSsh = (options) => new SshHost(options), retryBaseMs, retryMaxMs, idleMs, localAgentDir } = {}) {
    this.path = join(dir, 'hosts.json');
    this.dir = dir;
    // K3: this computer's own settings (<userData>/settings.json): whether its Pi loads extensions.
    this.settingsPath = join(dir, 'settings.json');
    this.local = new LocalHost(localServer);
    if (localServer) localServer.extensions = this.readSettings().localExtensions === true;
    this.store = store;
    this.relay = relay;
    this.env = env;
    this.emit = emit;
    this.makeSsh = makeSsh;
    this.hosts = new Map();
    this.sessionHosts = new Map(); // sessionId → hostId, for remote sessions not yet in the cache
    this.remoteCwd = new Map(); // sessionId → folder on the host, from start_session or subscribe
    this.cursors = new Map(); // sessionId → last relay seq applied
    this.live = new Set(); // remote sessions whose catch-up finished on the current connection
    this.syncing = new Map(); // sessionId → subscribe promise
    // J: names given by hand to remote sessions not in the cache yet (a draft's first send):
    // sessionId → { title, pending }, pending while the host's relay does not have it.
    this.draftTitles = new Map();
    this.openSessionId = null;
    this.openHostId = null;
    this.held = new Set(); // hosts the user connected by hand
    this.idleTimers = new Map();
    this.retryBase = retryBaseMs ?? envMs('RAILYARD_RECONNECT_BASE_MS', 2_000);
    this.retryMax = retryMaxMs ?? envMs('RAILYARD_RECONNECT_MAX_MS', 60_000);
    this.idleMs = idleMs ?? envMs('RAILYARD_HOST_IDLE_MS', 10_000);
    this.closed = false;
    // This computer's Pi agent folder, for Pi setup copies.
    this.localAgentDir = localAgentDir ?? agentDir(env);
    this.copies = new PiSetupCopies();
    this.hostKeyScans = new Map(); // hostId → the host key scan last shown (H4)
    // The side panel's remote terminals (electron/remote-terminals.cjs) listen here for terminal
    // output and for hosts connecting and dropping.
    this.panel = new EventEmitter();
  }

  load() {
    let data;
    try { data = JSON.parse(fs.readFileSync(this.path, 'utf8')); } catch { data = null; }
    const hosts = data?.version === HOSTS_VERSION && Array.isArray(data.hosts) ? data.hosts : [];
    for (const record of hosts) {
      try {
        validateHostId(record.id);
        validateAlias(record.alias);
        const node = nodeRecord(record.node);
        const pi = piRecord(record.pi);
        this.addRemote({ id: record.id, kind: 'ssh', label: validateLabel(record.label, record.alias), alias: record.alias, autoReconnect: record.autoReconnect === true, ...(record.extensions === true ? { extensions: true } : {}), ...(node ? { node } : {}), ...(pi ? { pi } : {}), ...(record.removed === true ? { removed: true } : {}) });
      } catch {}
    }
    return this.list();
  }

  save() {
    const hosts = [...this.hosts.values()].map(({ record: { id, kind, label, alias, autoReconnect, extensions, node, pi, removed } }) => ({ id, kind, label, alias, autoReconnect, ...(extensions ? { extensions: true } : {}), ...(node ? { node } : {}), ...(pi ? { pi } : {}), ...(removed ? { removed: true } : {}) }));
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.path}.tmp-${process.pid}`;
    fs.writeFileSync(temp, `${JSON.stringify({ version: HOSTS_VERSION, hosts }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, this.path);
  }

  addRemote(record) {
    const host = new RemoteHost(record, { relay: this.relay, env: this.env, makeSsh: this.makeSsh, nodeCacheDir: join(this.dir, 'node-cache'),
      onRecord: () => { try { if (this.hosts.get(record.id) === host) this.save(); } catch {} } });
    host.on('status', (info) => this.emit({ type: 'host', host: info }));
    host.on('relay-event', (event) => this.onRelayEvent(host, event));
    host.on('terminal', (message) => this.panel.emit('terminal', host, message));
    host.on('closed', () => this.panel.emit('dropped', host));
    host.on('connected', () => this.onConnected(host));
    host.on('dropped', () => this.onDropped(host));
    this.hosts.set(record.id, host);
    return host;
  }

  list() {
    return [...this.hosts.values()].map((host) => host.info());
  }

  remote(hostId) {
    validateHostId(hostId);
    const host = this.hosts.get(hostId);
    if (!host) throw new Error(`That host is not in ${PRODUCT_NAME}’s host list.`);
    return host;
  }

  host(hostId) {
    return hostId === undefined || hostId === null || hostId === LOCAL ? this.local : this.remote(hostId);
  }

  // Where a session runs: its cache entry, then sessions started on a host in this run.
  sessionHost(sessionId) {
    validateId(sessionId, 'session');
    const entry = this.store?.get(sessionId);
    if (entry?.host?.kind === 'ssh') return this.remote(entry.host.id);
    if (entry) return this.local;
    const hostId = this.sessionHosts.get(sessionId);
    return hostId ? this.remote(hostId) : this.local;
  }

  // ---- Host management -------------------------------------------------------------

  async add(alias, label) {
    validateAlias(alias);
    const record = { id: randomUUID(), kind: 'ssh', label: validateLabel(label, alias), alias, autoReconnect: false };
    const host = this.addRemote(record);
    this.save();
    // Connect once to check the host and install the relay.
    await host.connect().catch(() => {});
    this.scheduleIdle(host);
    return host.info();
  }

  remove(hostId, { confirm = false } = {}) {
    const host = this.remote(hostId);
    const working = (this.store?.list() ?? []).filter((entry) => entry.host?.kind === 'ssh' && entry.host.id === hostId && entry.state === 'working');
    if (working.length && confirm !== true) {
      const error = new Error(`${host.record.label} has ${working.length === 1 ? 'a session' : `${working.length} sessions`} that Pi was working on when ${PRODUCT_NAME} last saw it. Remove it anyway?`);
      error.code = 'confirm';
      throw error;
    }
    // Removing a host never touches the remote machine: no uninstall, nothing deleted there.
    host.disconnect();
    host.removeAllListeners();
    this.hosts.delete(hostId);
    this.held.delete(hostId);
    this.hostKeyScans.delete(hostId);
    this.save();
    return { removed: true };
  }

  async connect(hostId) {
    const host = this.remote(hostId);
    this.held.add(hostId);
    // Connecting by hand after "Remove Railyard from this host" sets the host up again.
    this.unmarkRemoved(host);
    await host.connect();
    return host.info();
  }

  unmarkRemoved(host) {
    if (!host.record.removed) return;
    delete host.record.removed;
    try { this.save(); } catch {}
  }

  disconnect(hostId) {
    const host = this.remote(hostId);
    this.held.delete(hostId);
    host.disconnect();
    return host.info();
  }

  readSettings() {
    try {
      const data = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
      return data?.version === 1 && isObject(data) ? data : {};
    } catch { return {}; }
  }

  writeSettings(settings) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.settingsPath}.tmp-${process.pid}`;
    fs.writeFileSync(temp, `${JSON.stringify({ ...settings, version: 1 }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, this.settingsPath);
  }

  // K3: "Load Pi extensions on <host>". This computer's setting is in settings.json, a saved
  // host's in hosts.json. Idle Pi processes stop so the next start uses it; a connected relay
  // hears it now, and any relay again on each connect.
  async setExtensions(hostId, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Invalid setting.');
    if (hostId === LOCAL) {
      this.writeSettings({ ...this.readSettings(), localExtensions: enabled });
      await this.local.server.setExtensions(enabled);
      return { extensions: enabled };
    }
    const host = this.remote(hostId);
    if (enabled) host.record.extensions = true;
    else delete host.record.extensions;
    this.save();
    if (host.connected && hasFeature(host, 'pi_commands')) await host.request('set_extensions', { enabled }, 30_000).catch(() => {});
    else if (host.connecting) {
      // A connect on its way was made with the old setting: it sends this one instead, and if
      // its relay already heard the old one, it hears this one once connected.
      if (host.pending) host.pending.extensions = enabled;
      host.connecting.then(() => {
        if ((host.record.extensions === true) !== enabled || !host.connected || !hasFeature(host, 'pi_commands')) return undefined;
        return host.request('set_extensions', { enabled }, 30_000);
      }).catch(() => {});
    }
    host.emit('status', host.info());
    return { extensions: enabled };
  }

  // K3: Pi's own commands for a session whose Pi runs. A remote session's come from its relay.
  async listCommands(sessionId) {
    const host = this.sessionHost(sessionId);
    if (host === this.local) return this.local.server.listCommands(sessionId);
    if (!host.connected || !hasFeature(host, 'pi_commands')) return { commands: [] };
    const result = await host.request('list_commands', { sessionId }, 30_000).catch(() => null);
    return { commands: cleanPiCommands(result, { extensions: host.record.extensions === true, keepApproval: true }) };
  }

  setAutoReconnect(hostId, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Invalid setting.');
    const host = this.remote(hostId);
    host.record.autoReconnect = enabled;
    this.save();
    return host.info();
  }

  async listDirectories(hostId, path) {
    const host = this.remote(hostId);
    const params = path === undefined || path === null || path === '' ? {} : { path: validateRemotePath(path) };
    await host.connect();
    return checkListing(await host.request('list_directories', params));
  }

  // ---- Pi on a host --------------------------------------------------------------

  async inspect(hostId) {
    const host = this.host(hostId);
    if (host === this.local) return { ...await host.inspect(), extensions: this.local.server.extensions === true };
    if (!host.connected) throw new HostError(`${PRODUCT_NAME} is not connected to ${host.record.label}.`, 'disconnected');
    host.runtime = checkRuntime(await host.request('inspect'));
    return host.runtime;
  }

  checkAuth(hostId, modelId) {
    const host = this.host(hostId);
    return host === this.local ? host.checkAuth(modelId) : host.request('check_auth', { modelId }).then(checkAuthInfo);
  }

  async thinkingLevels(hostId, modelId) {
    const host = this.host(hostId);
    return host === this.local ? host.thinkingLevels(modelId) : checkLevels(await host.request('thinking_levels', { modelId }));
  }

  // ---- One-click fixes (H4) --------------------------------------------------------
  // Each is started by the user from the host's checklist, by host ID only.

  // Fetches the host's unknown key for the user to compare. The keys stay here; the window
  // gets only their types and fingerprints. A changed key is refused (electron/ssh-host.cjs).
  async scanHostKey(hostId) {
    const host = this.remote(hostId);
    this.hostKeyScans.delete(hostId);
    const scan = await this.makeSsh(host.sshOptions()).scanHostKey();
    if (scan.trusted) return { trusted: true };
    this.hostKeyScans.set(hostId, { ...scan, at: Date.now() });
    return { alias: host.record.alias, hostname: scan.hostname, port: scan.port, keys: scan.keys.map(({ type, name, fingerprint }) => ({ type, name, fingerprint })) };
  }

  // Trusts the key last shown for this host (Railyard adds the key ssh verified to the known_hosts
  // file ssh uses), then connects.
  async acceptHostKey(hostId) {
    const host = this.remote(hostId);
    const scan = this.hostKeyScans.get(hostId);
    this.hostKeyScans.delete(hostId);
    if (!scan || Date.now() - scan.at > HOST_KEY_SCAN_MS) {
      throw new HostError(`${PRODUCT_NAME} no longer has the key it showed for ${host.record.label}. Check and trust the host key again.`, 'host_key_expired');
    }
    const accepted = await this.makeSsh(host.sshOptions()).acceptHostKey(scan);
    await host.connect().catch(() => {});
    this.scheduleIdle(host);
    return { ...(accepted.fingerprint ? { fingerprint: accepted.fingerprint } : {}), host: host.info() };
  }

  // Declining: forget the shown key. Nothing was written anywhere.
  cancelHostKey(hostId) {
    this.remote(hostId);
    return { cancelled: this.hostKeyScans.delete(hostId) };
  }

  // "Keep work running after you log out": loginctl enable-linger on the host, no sudo. When
  // the host refuses, returns the assisted sudo command for the user to run.
  async enableLinger(hostId) {
    const host = this.remote(hostId);
    const result = await this.makeSsh(host.sshOptions()).enableLinger();
    if (!result.enabled) {
      host.lingerUser = result.user ?? null;
      return { enabled: false, command: result.command ?? null };
    }
    await host.connect().catch(() => {});
    this.scheduleIdle(host);
    return { enabled: true, host: host.info() };
  }

  // ---- H6: Pi's environment, Test Pi and removal -------------------------------------
  // Host panel actions, by host ID only. Main never receives the environment itself.

  // Connects if needed (a user action), then has the relay resolve the login shell's
  // environment again and restart idle Pi processes with it.
  async reloadEnvironment(hostId) {
    const host = this.remote(hostId);
    // Like Connect, a user action: the host stays connected until Disconnect.
    this.held.add(hostId);
    this.unmarkRemoved(host);
    await host.connect();
    this.scheduleIdle(host);
    host.environment = await host.ssh.reloadEnvironment();
    host.emit('status', host.info());
    return host.info();
  }

  // One throwaway prompt with the default model on the host: Pi's reply or its own error. The
  // result goes only to the window; it is never logged or stored.
  async testPi(hostId) {
    const host = this.remote(hostId);
    this.held.add(hostId);
    this.unmarkRemoved(host);
    await host.connect();
    this.scheduleIdle(host);
    return host.ssh.testPi();
  }

  // "Remove Railyard from this host": stops the relay there (its terminals and Pi stop too) and
  // deletes ~/.railyard; ~/.pi is left alone. The host stays in the list, so its sessions'
  // transcripts stay readable here, but its setup record (Node.js and Pi) is dropped, it no
  // longer reconnects by itself, and only Connect sets it up again, from scratch.
  async removeRailyard(hostId, { confirm = false } = {}) {
    const host = this.remote(hostId);
    if (confirm !== true) {
      const error = new Error(`Remove ${PRODUCT_NAME} from ${host.record.label}? This stops the relay there, with its terminals and any Pi work, and deletes ~/.railyard. ~/.pi is left alone.`);
      error.code = 'confirm';
      throw error;
    }
    host.record.removed = true;
    this.held.delete(hostId);
    host.disconnect();
    try {
      await this.makeSsh(host.sshOptions()).removeRailyard();
    } catch (error) {
      delete host.record.removed;
      const message = error instanceof HostError ? error.message : `${PRODUCT_NAME} could not remove itself from ${host.record.label}. Check that "ssh ${host.record.alias}" works in a terminal, then retry.`;
      host.setStatus('attention', message, error?.code ?? 'remove_failed');
      throw new HostError(message, error?.code ?? 'remove_failed');
    }
    delete host.record.node;
    delete host.record.pi;
    host.record.autoReconnect = false;
    host.steps = null;
    host.facts = null;
    host.environment = null;
    host.runtime = null;
    // Pi work there was stopped with the relay, whose log is gone: those sessions were interrupted.
    for (const sessionId of this.knownSessions(hostId)) {
      this.cursors.delete(sessionId);
      this.live.delete(sessionId);
      try { if (this.store?.get(sessionId)?.state === 'working') this.store.updateSession(sessionId, { state: 'interrupted' }); } catch {}
    }
    try { this.save(); } catch {}
    host.setStatus('disconnected', `${PRODUCT_NAME} was removed from ${host.record.label}: the relay was stopped and ~/.railyard was deleted. ~/.pi (Pi's settings, sign-ins and sessions) was left alone. Connect to set ${PRODUCT_NAME} up there again.`, 'removed');
    return host.info();
  }

  // ---- Assisted fixes (H5, electron/host-assist.cjs) ---------------------------------
  // The window asks by host ID and fix ID only. Main builds the command from validated values
  // it holds, and only for a fix the host needs now. Railyard runs it in a terminal the user
  // types in, and learns only its exit code.

  // Returns { fix, file, args, display }.
  async assistedCommand(hostId, fix) {
    const host = this.remote(hostId);
    validateFix(fix);
    const needs = (ok) => {
      if (!ok) throw new HostError(`${host.record.label} doesn't need this fix now. Check the host again.`, 'fix_not_needed');
    };
    const ssh = this.makeSsh(host.sshOptions());
    switch (fix) {
      case 'copy_ssh_key': case 'add_ssh_key': case 'create_ssh_key':
        needs(host.code === 'auth' && host.status !== 'connected');
        return ssh.assistedCommand(fix);
      case 'remove_host_key':
        needs(host.code === 'host_key_changed' && host.status !== 'connected');
        return ssh.assistedCommand(fix);
      case 'sudo_linger':
        needs(host.code === 'linger' && host.status !== 'connected' && Boolean(host.lingerUser));
        return ssh.assistedCommand(fix, { user: host.lingerUser });
      case 'pi_login':
        needs(host.code === 'pi_signin' && host.status !== 'connected' && Boolean(host.piProvider));
        return ssh.assistedCommand(fix, { provider: host.piProvider, piPath: host.record.pi?.path ?? null, nodePath: host.record.node?.path ?? null });
      case 'install_git':
        // The host check's OS facts, from the last connection.
        needs(Boolean(host.facts?.os));
        return ssh.assistedCommand(fix, { os: host.facts.os, osVersion: host.facts.osVersion });
      default:
        throw new Error('Invalid fix.');
    }
  }

  // The fix's command exited (exitCode only; its output was never read). A setup fix runs the
  // setup again, from the first step, so the failed step and the rest are checked. The window
  // hears of it either way, e.g. to refresh the Diff tab after git was installed.
  afterAssist(hostId, fix, exitCode) {
    const host = this.hosts.get(hostId);
    if (!host) return;
    this.emit({ type: 'host-fix', hostId, fix, exitCode: Number.isInteger(exitCode) ? exitCode : null });
    if (!SETUP_FIXES.has(fix) || this.closed) return;
    host.connect().then(() => this.scheduleIdle(host), () => {});
  }

  // ---- Copying a Pi setup ------------------------------------------------------
  // Only ever started by the user; nothing here runs on connect or reconnect. The renderer
  // gets plans and results without secrets; exported items stay in this process.

  // direction: 'to_host' (this computer → host) | 'from_host' (host → this computer).
  // Returns a plan with an opaque `token` for applyPiSetupCopy (see electron/pi-setup-copy.cjs).
  // This computer's end of a copy: its agent folder, main's environment (for keys and base URLs
  // set there), and this computer's Pi to check a merged models.json before an import writes it
  // and to list the models it knows.
  localCopyEnd() {
    const server = this.local.server;
    const env = server?.env ?? this.env;
    const extraEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith('RAILYARD_FAKE_')));
    const findPiPath = () => findPi(server?.executablePath, buildPath(env.PATH));
    return localEnd(this.localAgentDir, { checkModels: piModelsCheck(findPiPath, { extraEnv }), listModels: piModelList(findPiPath, { extraEnv }), env: this.env });
  }

  async planPiSetupCopy(hostId, direction) {
    const host = this.remote(hostId);
    if (!this.relay) throw new HostError(`This copy of ${PRODUCT_NAME} has no relay to install. Rebuild it with npm run build.`, 'bundle');
    const { id, label, alias } = host.record;
    const ssh = this.makeSsh(host.sshOptions());
    return this.copies.plan({ direction, host: { id, label, alias }, ends: { local: this.localCopyEnd(), host: remoteEnd(ssh) } });
  }

  // choices: { providers: string[] (row IDs, `<provider>/<part>`), selection?: 'add'|'replace'|'keep'|'skip', confirmedBaseUrls?: string[] }.
  // Applies the copy, then checks Pi again where it landed: a host is reconnected (or
  // re-verified over its open connection) so verifyPi runs; this computer drops its model
  // catalog and inspects Pi again.
  async applyPiSetupCopy(token, choices) {
    const result = await this.copies.apply(token, choices);
    return { ...result, refresh: await this.refreshAfterCopy(result) };
  }

  cancelPiSetupCopy(token) {
    return this.copies.cancel(token);
  }

  async refreshAfterCopy({ direction, hostId }) {
    if (direction === 'from_host') {
      try {
        const runtime = await this.local.refreshSetup();
        return { target: LOCAL, status: runtime.status, models: runtime.models?.length ?? 0, ...(runtime.message ? { message: runtime.message } : {}) };
      } catch (error) {
        return { target: LOCAL, status: 'error', models: 0, message: error instanceof Error ? error.message : `${PRODUCT_NAME} could not read Pi’s model list.` };
      }
    }
    const host = this.hosts.get(hostId);
    if (!host) return { target: hostId, status: 'removed' };
    if (host.connected) {
      // A working session keeps its connection: verify Pi again over it.
      try {
        host.runtime = await host.ssh.verifyPi();
        host.setStatus('connected');
        return { target: hostId, status: 'connected' };
      } catch (error) {
        return { target: hostId, status: 'attention', code: error?.code ?? 'failed', message: error instanceof HostError ? error.message : `Pi on ${host.record.label} could not be checked.` };
      }
    }
    await host.connect().catch(() => {});
    this.scheduleIdle(host);
    return { target: hostId, status: host.status, ...(host.code ? { code: host.code } : {}), ...(host.message ? { message: host.message } : {}) };
  }

  // ---- Sessions ------------------------------------------------------------------

  async startSession(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid session options.');
    const { sessionId, hostId, cwd, ...rest } = options;
    validateId(sessionId, 'session');
    const saved = this.store?.get(sessionId);
    const host = saved ? this.sessionHost(sessionId) : this.host(hostId);
    if (host === this.local) {
      // Local folders come only from the folder dialog's project ID; a renderer path is ignored.
      if (hostId !== undefined && hostId !== LOCAL) throw new Error('A session cannot change its host.');
      return this.local.startSession({ sessionId, ...rest });
    }
    if (hostId !== undefined && hostId !== host.id) throw new Error('A session cannot change its host.');
    validateId(sessionId, 'session');
    const { modelId, thinkingLevel } = rest;
    const params = { sessionId, modelId, thinkingLevel };
    if (!saved) {
      const path = validateRemotePath(cwd);
      if (!path) throw new Error('Choose a folder on this host before starting a session.');
      params.cwd = path;
    }
    if (!host.connected) throw new HostError(`${PRODUCT_NAME} is not connected to ${host.record.label}. Reconnect, then retry.`, 'disconnected');
    this.sessionHosts.set(sessionId, host.id);
    const result = await host.request('start_session', params, 90_000);
    if (!isRemoteDirectory(result?.cwd)) throw new HostError(`${host.record.label} sent an invalid folder for this session.`, 'invalid_response');
    this.remoteCwd.set(sessionId, result.cwd);
    await this.subscribe(host, sessionId);
    return { sessionId, cwd: result.cwd };
  }

  async prompt(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid prompt options.');
    const host = this.sessionHost(options.sessionId);
    if (host === this.local) return this.local.prompt(options);
    validateId(options.turnId, 'turn');
    const { sessionId, turnId, message, modelId, thinkingLevel, delivery } = options;
    if (!host.connected) throw new HostError(`${PRODUCT_NAME} is not connected to ${host.record.label}. Reconnect, then retry.`, 'disconnected');
    if (!this.live.has(sessionId)) await this.subscribe(host, sessionId);
    return host.request('prompt', { sessionId, turnId, message, modelId, thinkingLevel, ...(delivery ? { delivery } : {}) }, 120_000);
  }

  async stopSession(sessionId) {
    const host = this.sessionHost(sessionId);
    if (host === this.local) return this.local.stop(sessionId);
    if (!host.connected) throw new HostError(`Stop is unavailable while ${PRODUCT_NAME} is disconnected from ${host.record.label}.`, 'disconnected');
    return host.request('stop', { sessionId }, 70_000);
  }

  // J: renames a session by hand. A local one goes to the local runner. A remote one is saved
  // here first and then sent to its relay (rename_session), which tells Pi and every client.
  // While the host is disconnected, or its relay predates rename_session, the name is kept
  // here only (titlePending) and sent once a relay that has the feature is connected.
  async renameSession(sessionId, name) {
    validateId(sessionId, 'session');
    const title = cleanSessionName(name);
    if (title === undefined) throw new Error('Enter a session name.');
    const host = this.sessionHost(sessionId);
    if (host === this.local) return this.local.server.renameSession(sessionId, title);
    const saved = this.store?.get(sessionId);
    if (!saved && !this.sessionHosts.has(sessionId)) throw new Error('This session is not saved.');
    if (saved) this.store.renameSession(sessionId, title, { pending: true });
    else this.draftTitles.set(sessionId, { title, pending: true });
    if (!host.connected) return { title, synced: false, reason: 'disconnected' };
    if (!hasFeature(host, 'rename_session')) return { title, synced: false, reason: 'relay_outdated' };
    return this.sendTitle(host, sessionId, title);
  }

  // K2: one of the app's slash commands (checked by the IPC handler). A local session's runs in
  // the local runner, with main's save dialog for /export; a remote one's in its host's relay
  // (session_command), whose answer is checked again here because the host is not trusted.
  async runCommand(sessionId, command, args, chooseExportPath) {
    const host = this.sessionHost(sessionId);
    if (host === this.local) return this.local.server.runSessionCommand(sessionId, command, args, chooseExportPath);
    if (!host.connected && host.connecting) await host.connecting.catch(() => {});
    if (!host.connected) throw new HostError(`${PRODUCT_NAME} is not connected to ${host.record.label}. Reconnect, then retry.`, 'disconnected');
    if (!hasFeature(host, 'session_commands')) {
      throw new HostError(`The relay running on ${host.record.label} is an older version without slash commands. It updates itself once nothing is running there: let Pi finish, then disconnect and reconnect ${host.record.label}.`, 'relay_outdated');
    }
    const result = await host.request('session_command', { sessionId, command, ...args }, command === 'compact' ? 16 * 60_000 : 130_000);
    return cleanCommandResult(command, result);
  }

  // K2: /new on this computer gets a project ID for a session's folder. A remote session's
  // folder is a path on its host, which the window already has.
  async projectFromSession(sessionId) {
    const host = this.sessionHost(sessionId);
    if (host !== this.local) throw new Error('This session runs on another host.');
    return this.local.server.projectFromSession(sessionId);
  }

  async sendTitle(host, sessionId, title) {
    try {
      await host.request('rename_session', { sessionId, name: title }, 30_000);
    } catch (error) {
      return { title, synced: false, reason: error?.code === 'unknown_request' ? 'relay_outdated' : 'failed' };
    }
    // Unless another rename replaced it meanwhile, the relay has the name now.
    const entry = this.store?.get(sessionId);
    if (entry) {
      if (entry.title === title && entry.titlePending) try { this.store.renameSession(sessionId, title); } catch {}
    } else {
      const draft = this.draftTitles.get(sessionId);
      if (draft?.title === title) draft.pending = false;
    }
    return { title, synced: true };
  }

  // The session shown in the window. Opening a remote session connects only its host.
  openSession(sessionId, hostId) {
    if (sessionId === null) {
      this.openSessionId = null;
      this.openHostId = null;
    } else {
      validateId(sessionId, 'session');
      let host;
      try { host = this.store?.get(sessionId) ? this.sessionHost(sessionId) : this.host(hostId); } catch { host = this.local; }
      this.openSessionId = sessionId;
      this.openHostId = host === this.local ? null : host.id;
    }
    for (const host of this.hosts.values()) this.scheduleIdle(host);
    if (!this.openHostId) return { hostId: LOCAL };
    const host = this.hosts.get(this.openHostId);
    if (host.connected) {
      if (this.store?.get(sessionId) && !this.live.has(sessionId)) this.subscribe(host, sessionId).catch(() => {});
    } else if (host.record.removed) {
      // Railyard was removed from this host: only Connect, by hand, sets it up again.
    } else {
      host.connect().catch((error) => { if (error?.code !== 'cancelled') this.retry(host); });
    }
    return { hostId: host.id, status: host.status };
  }

  // ---- Relay events and catch-up -----------------------------------------------

  knownSessions(hostId) {
    const ids = new Set();
    for (const entry of this.store?.list() ?? []) if (entry.host?.kind === 'ssh' && entry.host.id === hostId) ids.add(entry.id);
    for (const [sessionId, id] of this.sessionHosts) if (id === hostId) ids.add(sessionId);
    return [...ids];
  }

  cursor(sessionId) {
    if (this.cursors.has(sessionId)) return this.cursors.get(sessionId);
    const value = this.store?.get(sessionId) ? this.store.remoteCursor(sessionId) : 0;
    this.cursors.set(sessionId, value);
    return value;
  }

  // Subscribes from the cached cursor. Replayed events go into the cache; the renderer is
  // told once with a "synced" event and then receives live events.
  subscribe(host, sessionId) {
    if (this.syncing.has(sessionId)) return this.syncing.get(sessionId);
    this.live.delete(sessionId);
    const request = (afterSeq) => host.request('subscribe', { sessionId, afterSeq }).then((result) => {
      // The host's log is behind what the cache has seen (its relay folder was replaced or
      // restored): forget the cached turns and cursor, and rebuild them from the start.
      if (afterSeq > 0 && Number.isSafeInteger(result?.lastSeq) && result.lastSeq < afterSeq) {
        this.cursors.set(sessionId, 0);
        try { this.store?.resetRemote(sessionId); } catch {}
        return request(0);
      }
      return result;
    });
    const pending = request(this.cursor(sessionId)).then((response) => {
      // Only checked values go to the cache and the renderer.
      const result = isObject(response) ? response : {};
      const state = SESSION_STATES.has(result.state) ? result.state : undefined;
      const activeTurnId = isTurnId(result.activeTurnId) ? result.activeTurnId : null;
      const replayed = Number.isSafeInteger(result.replayed) && result.replayed >= 0 ? result.replayed : 0;
      if (isRemoteDirectory(result.cwd)) this.remoteCwd.set(sessionId, result.cwd);
      this.live.add(sessionId);
      const entry = this.store?.get(sessionId);
      if (entry && state && entry.state !== state) try { this.store.updateSession(sessionId, { state }); } catch {}
      this.emit({ type: 'synced', sessionId, hostId: host.id, state: state ?? entry?.state ?? 'idle', activeTurnId, replayed });
      // J: a name kept here while the relay could not take it is sent now.
      if (entry?.titlePending && hasFeature(host, 'rename_session')) this.sendTitle(host, sessionId, entry.title).catch(() => {});
      return result;
    }).finally(() => {
      this.syncing.delete(sessionId);
      this.scheduleIdle(host); // only now does wanted() stop counting this catch-up
    });
    this.syncing.set(sessionId, pending);
    return pending;
  }

  onConnected(host) {
    for (const sessionId of this.knownSessions(host.id)) this.subscribe(host, sessionId).catch(() => {});
    this.scheduleIdle(host);
    this.panel.emit('connected', host);
  }

  onDropped(host) {
    for (const sessionId of this.knownSessions(host.id)) this.live.delete(sessionId);
    this.retry(host);
    this.panel.emit('dropped', host);
  }

  // ---- The side panel on a host (T6) -------------------------------------------------

  // The host a session runs on, or null for a local session.
  panelHost(sessionId) {
    const host = this.sessionHost(sessionId);
    return host === this.local ? null : host;
  }

  // Sends a terminal or git request for a remote session to its host's relay. Waits for a
  // connection already being made; an older relay without these requests gets a clear message.
  async hostRequest(host, type, params, timeout) {
    if (!host.connected && host.connecting) await host.connecting.catch(() => {});
    if (!host.connected) throw new HostError(`${PRODUCT_NAME} is not connected to ${host.record.label}. Reconnect, then retry.`, 'disconnected');
    const features = host.ssh?.hello?.features;
    if (!Array.isArray(features) || !features.includes('terminals') || !features.includes('git')) {
      throw new HostError(`The relay running on ${host.record.label} is an older version without terminals or the Diff tab. It updates itself once nothing is running there: let Pi finish, then disconnect and reconnect ${host.record.label}.`, 'relay_outdated');
    }
    return host.request(type, params, timeout);
  }

  // E2: a host terminal's request, for a host the window names by ID. Its relay must offer
  // host terminals; the folder is the relay's own home, never one from here.
  async homeRequest(hostId, type, params, timeout) {
    const host = this.remote(hostId);
    if (!host.connected && host.connecting) await host.connecting.catch(() => {});
    if (host.connected && !hasFeature(host, 'home_terminals') && hasFeature(host, 'terminals')) {
      throw new HostError(`The relay running on ${host.record.label} is an older version without host terminals. It updates itself once nothing is running there: let Pi finish and close its terminals, then disconnect and reconnect ${host.record.label}.`, 'relay_outdated');
    }
    return { host, result: await this.hostRequest(host, type, { ...params, home: true }, timeout) };
  }

  panelRequest(sessionId, type, params, timeout) {
    const host = this.panelHost(sessionId);
    if (!host) throw new Error('This session runs on this computer.');
    return this.hostRequest(host, type, params, timeout);
  }

  // The host panel's list of a host's open terminals, without their output. Not connecting
  // for it: a disconnected host reports none known.
  async listTerminals(hostId) {
    const host = this.remote(hostId);
    if (!host.connected) return { connected: false, terminals: [] };
    return { connected: true, terminals: checkTerminalList(await this.hostRequest(host, 'terminal_list', {})) };
  }

  async closeTerminal(hostId, terminalId) {
    const host = this.remote(hostId);
    const entry = (await this.listTerminals(hostId)).terminals.find((terminal) => terminal.terminalId === terminalId);
    if (!entry) return { closed: false };
    await this.hostRequest(host, 'terminal_close', { ...(entry.home ? { home: true } : { sessionId: entry.sessionId }), terminalId });
    return { closed: true };
  }

  // Retries with backoff only while a session of this host is open in the window.
  retry(host) {
    if (this.closed) return;
    host.scheduleRetry(this.retryBase, this.retryMax, () => !this.closed && this.hosts.get(host.id) === host && this.openHostId === host.id && !host.record.removed);
  }

  // Events come from an untrusted host: a malformed one is skipped and never throws out of here.
  onRelayEvent(host, message) {
    try {
      this.applyRelayEvent(host, message);
    } catch {}
  }

  applyRelayEvent(host, { sessionId, seq, event }) {
    if (typeof sessionId !== 'string' || !Number.isSafeInteger(seq)) return;
    if (this.store?.get(sessionId) ? this.sessionHost(sessionId) !== host : this.sessionHosts.get(sessionId) !== host.id) return;
    const cursor = this.cursor(sessionId);
    if (seq <= cursor) return; // Already applied.
    if (seq !== cursor + 1) {
      // A catch-up on its way (a relay-log reset replaying from 0) will bring it, in order.
      if (this.syncing.has(sessionId)) return;
      // A gap should not happen; resubscribe from what the cache has.
      this.syncing.delete(sessionId);
      this.subscribe(host, sessionId).catch(() => {});
      return;
    }
    this.cursors.set(sessionId, seq);
    if (!event || typeof event !== 'object' || !validEvent(event)) {
      // Skip it but keep the cursor moving, so the next event is not taken for a gap.
      try { this.store?.setCursor(sessionId, seq); } catch {}
      return;
    }
    this.applyToCache(host, sessionId, seq, event);
    this.forward(sessionId, event);
    if (event.type === 'renamed') this.applyRename(sessionId, event);
    if (event.type === 'settled' || event.type === 'state') this.scheduleIdle(host);
  }

  forward(sessionId, event) {
    if (!this.live.has(sessionId)) return;
    if (event.type === 'text') this.emit({ type: 'text', sessionId, turnId: event.turnId, text: event.text });
    else if (event.type === 'activity') this.emit({ type: 'activity', sessionId, turnId: event.turnId, label: event.label });
    else if (event.type === 'settled') {
      const errorMessage = settledError(event);
      this.emit({ type: 'settled', sessionId, turnId: event.turnId, aborted: event.aborted === true, failed: event.failed === true, ...(errorMessage ? { errorMessage } : {}) });
    }
  }

  // J: a `renamed` event from the relay (this window's rename, or another client's). A name kept
  // here that the relay does not have yet wins until it is sent. The window is told either way.
  applyRename(sessionId, event) {
    const title = cleanSessionName(event.title);
    if (title === undefined) return;
    const entry = this.store?.get(sessionId);
    if (entry) {
      if (entry.titlePending) return;
      if (entry.title !== title || entry.titleSource !== 'manual') try { this.store.renameSession(sessionId, title); } catch {}
    } else {
      if (this.draftTitles.get(sessionId)?.pending) return;
      this.draftTitles.set(sessionId, { title, pending: false });
    }
    this.emit({ type: 'renamed', sessionId, title });
  }

  // Applies one relay event to the cache with the same rules as turnsFromEvents.
  applyToCache(host, sessionId, seq, event) {
    const store = this.store;
    if (!store) return;
    try {
      if (event.type === 'turn_started') {
        if (!store.get(sessionId)) {
          const cwd = this.remoteCwd.get(sessionId);
          if (typeof cwd !== 'string') return;
          // A name given by hand before the first message (J) is kept.
          const draft = this.draftTitles.get(sessionId);
          const named = draft ? { title: draft.title, titleSource: 'manual', ...(draft.pending ? { titlePending: true } : {}) } : { title: sessionTitle(event.prompt) };
          store.createSession({ id: sessionId, host: { kind: 'ssh', id: host.id }, ...named, cwd, modelId: event.modelId, effort: event.effort, state: 'working', lastSeq: seq });
          this.draftTitles.delete(sessionId);
        }
        store.setCursor(sessionId, seq);
        store.addTurn(sessionId, turnFromStarted(event));
        store.updateSession(sessionId, { modelId: event.modelId, effort: event.effort, state: 'working' });
        return;
      }
      if (!store.get(sessionId)) return;
      if (event.type === 'text') {
        store.setCursor(sessionId, seq);
        store.appendText(sessionId, event.turnId, event.text);
      } else if (event.type === 'activity') {
        store.setCursor(sessionId, seq);
        store.updateTurn(sessionId, event.turnId, { activity: event.label }, { flush: false });
      } else if (event.type === 'settled') {
        store.setCursor(sessionId, seq);
        const errorMessage = settledError(event);
        store.updateTurn(sessionId, event.turnId, { status: settledStatus(event), settledAt: event.at, ...(errorMessage ? { errorMessage } : {}) });
        store.updateSession(sessionId, { state: settledState(event) });
      } else if (event.type === 'state') {
        store.setCursor(sessionId, seq, { flush: true });
        store.updateSession(sessionId, { state: event.state });
      } else {
        store.setCursor(sessionId, seq, { flush: true });
      }
    } catch {}
  }

  // ---- Connection lifetime -----------------------------------------------------

  // A host stays connected while one of its sessions is open or working, while a window
  // shows one of its terminals, or while the user holds it. Otherwise it disconnects after a short grace period.
  wanted(host) {
    if (this.held.has(host.id) || this.openHostId === host.id) return true;
    // A terminal tab on this host is open in a window (electron/remote-terminals.cjs).
    if (this.panelWants?.(host.id)) return true;
    for (const sessionId of this.knownSessions(host.id)) {
      if (this.syncing.has(sessionId)) return true;
      if (this.store?.get(sessionId)?.state === 'working') return true;
    }
    return false;
  }

  scheduleIdle(host) {
    clearTimeout(this.idleTimers.get(host.id));
    this.idleTimers.delete(host.id);
    if (this.closed || !host.connected || this.wanted(host)) return;
    const timer = setTimeout(() => {
      this.idleTimers.delete(host.id);
      if (host.connected && !this.wanted(host)) host.disconnect();
    }, this.idleMs);
    timer.unref?.();
    this.idleTimers.set(host.id, timer);
  }

  // R7: at launch, connect only hosts with auto-reconnect on and a session last seen working.
  // An archived session (A1) does not count, even if it was last seen working.
  start() {
    const started = [];
    for (const host of this.hosts.values()) {
      if (!host.record.autoReconnect || host.record.removed) continue;
      if (!this.knownSessions(host.id).some((sessionId) => this.reconnectsFor(sessionId))) continue;
      started.push(host.id);
      host.connect().catch(() => {});
    }
    return started;
  }

  reconnectsFor(sessionId) {
    const entry = this.store?.get(sessionId);
    return entry?.state === 'working' && !entry.archivedAt;
  }

  // A1: a session was unarchived. If it was last seen working and its host has auto-reconnect
  // on, the host connects as it would have at launch. Returns whether a connection was started.
  sessionUnarchived(sessionId) {
    validateId(sessionId, 'session');
    if (this.closed || !this.reconnectsFor(sessionId)) return false;
    let host;
    try { host = this.sessionHost(sessionId); } catch { return false; }
    if (host === this.local || !host.record.autoReconnect || host.record.removed || host.connected || host.connecting) return false;
    host.connect().catch(() => {});
    return true;
  }

  // A1: archiving a remote session closes its terminals on the host, so they no longer keep the
  // relay running. Only over a connection already open or being made: no host is contacted for
  // it. Returns how many were closed; failures are not errors (archiving goes on).
  async closeSessionTerminals(sessionId) {
    validateId(sessionId, 'session');
    let host;
    try { host = this.sessionHost(sessionId); } catch { return { closed: 0 }; }
    if (host === this.local || (!host.connected && !host.connecting)) return { closed: 0 };
    let closed = 0;
    try {
      const running = checkTerminalList(await this.hostRequest(host, 'terminal_list', { sessionId })).filter((entry) => entry.sessionId === sessionId);
      for (const { terminalId } of running) {
        try {
          await this.hostRequest(host, 'terminal_close', { sessionId, terminalId });
          closed += 1;
        } catch {}
      }
    } catch {}
    this.scheduleIdle(host);
    return { closed };
  }

  // Quitting never stops remote work: connections close and the relay keeps going.
  async close() {
    this.closed = true;
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    for (const host of this.hosts.values()) host.disconnect();
    await this.local.close();
  }
}

const isTurnId = (value) => typeof value === 'string' && ID_PATTERN.test(value);
// A host's terminal list, checked and copied field by field: the host is not trusted. A host
// terminal (E2) has home: true and sessionId null.
function checkTerminalList(value) {
  if (!isObject(value) || !Array.isArray(value.terminals) || value.terminals.length > 1_000) throw new HostError('The host sent an invalid terminal list.', 'invalid_response');
  return value.terminals.map((entry) => {
    const home = isObject(entry) && entry.home === true && entry.sessionId === undefined;
    if (!isObject(entry) || typeof entry.terminalId !== 'string' || !TERMINAL_ID_PATTERN.test(entry.terminalId) || !home && !isTurnId(entry.sessionId)) throw new HostError('The host sent an invalid terminal list.', 'invalid_response');
    return {
      terminalId: entry.terminalId, sessionId: home ? null : entry.sessionId, ...(home ? { home: true } : {}),
      createdAt: typeof entry.createdAt === 'string' && entry.createdAt.length <= 40 ? entry.createdAt : null,
      number: Number.isSafeInteger(entry.number) && entry.number > 0 ? entry.number : null,
      attached: Number.isSafeInteger(entry.attached) && entry.attached >= 0 ? entry.attached : 0,
    };
  });
}
const isString = (value) => typeof value === 'string';
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isBoolean = (value) => typeof value === 'boolean';
const optional = (value, check) => value === undefined || check(value);
const SESSION_STATES = new Set(['idle', 'working', 'stopped', 'failed', 'interrupted']);
const isRemoteDirectory = (value) => typeof value === 'string' && value.startsWith('/') && value.length <= 4096 && !value.includes('\0');
// Pi's error for a failed turn, cleaned again here because the host is not trusted.
const settledError = (event) => settledStatus(event) === 'error' ? cleanErrorMessage(event.errorMessage) : undefined;
// Whether a connected host's relay offers a feature, from its hello reply.
function hasFeature(host, feature) {
  const features = host.ssh?.hello?.features;
  return Array.isArray(features) && features.includes(feature);
}

function validEvent(event) {
  switch (event.type) {
    case 'turn_started': return isTurnId(event.turnId) && isString(event.prompt) && isString(event.modelId) && isString(event.effort)
      && optional(event.modelName, isString) && optional(event.delivery, (value) => value === 'next' || value === 'queued') && optional(event.at, isString);
    case 'text': return isTurnId(event.turnId) && isString(event.text);
    case 'activity': return isTurnId(event.turnId) && isString(event.label);
    case 'settled': return isTurnId(event.turnId) && optional(event.at, isString)
      && optional(event.aborted, isBoolean) && optional(event.failed, isBoolean) && optional(event.interrupted, isBoolean)
      && optional(event.errorMessage, isString);
    case 'state': return SESSION_STATES.has(event.state);
    case 'renamed': return isString(event.title) && optional(event.at, isString);
    default: return isString(event.type);
  }
}

module.exports = { HostRegistry, LocalHost, RemoteHost, validateHostId, validateLabel, validateRemotePath, checkTerminalList, LOCAL };
