// Remote terminals as seen from Railyard main (T6). The relay on the session's host owns each
// shell; main only passes keystrokes, sizes and acknowledgements to it, and its output to the
// windows (owners) attached to the terminal. A terminal outlives its windows and Railyard: when
// the last window lets go it is only detached, and it can be attached again later, getting its
// recent output first. Terminal data is never logged or written anywhere.
//
// A terminal belongs to a session (in its folder), or (E2) to its host's home: a host terminal,
// opened from the host's page by host ID, in the folder the relay there resolves as its home.
// Requests and messages name that owner as { sessionId } or { home: true }; a terminal is never
// reached through another owner.
// No Electron imports, so Node can test this directly.
const { TERMINAL_ID_PATTERN, MAX_TERMINAL_INPUT, splitsPair } = require('../relay/protocol.cjs');
const { checkTerminalList } = require('./hosts.cjs');

class RemoteTerminals {
  /**
   * @param {object} options
   * @param {import('./hosts.cjs').HostRegistry} options.hosts
   * @param {(owner: any, event: object) => void} options.emit sends a terminals:event to a window
   */
  constructor({ hosts, emit }) {
    this.hosts = hosts;
    this.emit = emit;
    // terminalId → { id, hostId, host, sessionId (null for a host terminal), owners: Map<owner, unacked>, outstanding }
    this.terminals = new Map();
    // Output that arrived just before the reply to open or attach was handled: kept briefly so
    // the shell's first prompt is not lost. terminalId → { hostId, events, size, timer }
    this.early = new Map();
    // Terminals that ended (exited, or closed), with how: never attached again, and dropped from
    // a list reply that was on its way when they ended. terminalId → { exitCode, signal }
    this.ended = new Map();
    // Attaches on their way: output after the reply (the client's 'attached' mark) is held until
    // the reply is handled, so it follows the replay. terminalId → { hostId, replied, after }
    this.attaching = new Map();
    // A host stays connected while a window shows one of its terminals, so output keeps coming.
    hosts.panelWants = (hostId) => [...this.terminals.values()].some((record) => record.hostId === hostId && record.owners.size > 0);
    hosts.panel.on('terminal', (host, message) => this.onTerminal(host, message));
    hosts.panel.on('connected', (host) => this.onConnected(host));
    hosts.panel.on('dropped', (host) => this.onDropped(host));
  }

  /** True for a session that runs on a remote host. */
  isRemoteSession(sessionId) {
    return Boolean(this.hosts.panelHost(sessionId));
  }

  has(terminalId) {
    return this.terminals.has(terminalId);
  }

  owned(owner, terminalId) {
    const record = this.terminals.get(terminalId);
    if (!record || !record.owners.has(owner)) throw new Error('This terminal has closed.');
    return record;
  }

  async open(owner, sessionId, cols, rows) {
    const host = this.hosts.panelHost(sessionId);
    const result = await this.hosts.panelRequest(sessionId, 'terminal_open', { sessionId, cols, rows });
    return this.opened(owner, host, sessionId, result);
  }

  /** E2: opens a host terminal, in the home folder the host's relay resolves. */
  async openHome(owner, hostId, cols, rows) {
    const { host, result } = await this.hosts.homeRequest(hostId, 'terminal_open', { cols, rows });
    return this.opened(owner, host, null, result);
  }

  opened(owner, host, sessionId, result) {
    const terminalId = checkTerminalId(result?.terminalId);
    const record = this.track(host, sessionId, terminalId);
    record.owners.set(owner, 0);
    this.takeEarly(record);
    return { terminalId };
  }

  /** Attaches a window to a running terminal: its recent output comes back to write first. */
  async attach(owner, sessionId, terminalId) {
    const host = this.hosts.panelHost(sessionId);
    const existing = this.terminals.get(terminalId);
    if (this.ended.has(terminalId) || existing && existing.sessionId !== sessionId) throw new Error('This terminal has closed.');
    return this.attachVia(host, terminalId, async () => {
      const result = await this.hosts.panelRequest(sessionId, 'terminal_attach', { sessionId, terminalId });
      return this.attached(owner, host, sessionId, terminalId, result);
    });
  }

  // While an attach is on its way, output after its reply waits for it. A second attach of the
  // same terminal at the same moment goes without (its window may see such output first).
  async attachVia(host, terminalId, run) {
    if (this.attaching.has(terminalId)) {
      const result = await run();
      const record = this.terminals.get(terminalId);
      if (record) setImmediate(() => this.takeEarly(record));
      return result;
    }
    const entry = { hostId: host?.id, replied: false, after: [] };
    this.attaching.set(terminalId, entry);
    try {
      const result = await run();
      // Delivered after the reply, so the window writes the replay first.
      setImmediate(() => this.releaseAttach(terminalId, entry));
      return result;
    } catch (error) {
      this.releaseAttach(terminalId, entry);
      throw error;
    }
  }

  /** The attach is handled: output held back for it goes on now. */
  releaseAttach(terminalId, entry, host) {
    if (this.attaching.get(terminalId) !== entry) return;
    this.attaching.delete(terminalId);
    const record = this.terminals.get(terminalId);
    if (record && !host) this.takeEarly(record);
    for (const message of entry.after) this.onTerminal(host ?? record?.host ?? { id: entry.hostId, connected: false }, message);
  }

  /** E2: attaches a window to a host terminal still running on the host. */
  async attachHome(owner, hostId, terminalId) {
    const existing = this.terminals.get(terminalId);
    if (this.ended.has(terminalId) || existing && (existing.sessionId !== null || existing.hostId !== hostId)) throw new Error('This terminal has closed.');
    return this.attachVia({ id: hostId }, terminalId, async () => {
      const { host, result } = await this.hosts.homeRequest(hostId, 'terminal_attach', { terminalId });
      return this.attached(owner, host, null, terminalId, result);
    });
  }

  attached(owner, host, sessionId, terminalId, result) {
    const ended = this.ended.get(terminalId);
    if (ended) {
      // It exited while the attach was on its way: nothing is tracked for it, and the window
      // learns it ended once it has the reply.
      this.dropEarly(terminalId);
      setImmediate(() => this.emit(owner, { type: 'exit', terminalId, ...ended }));
      return { terminalId, data: typeof result?.data === 'string' ? result.data : '' };
    }
    const record = this.track(host, sessionId, terminalId);
    record.owners.set(owner, 0);
    // Early output and output after the reply go to the window once attachVia releases them.
    return { terminalId, data: typeof result?.data === 'string' ? result.data : '' };
  }

  /** E2: the host terminals running on a host, for the host page's tabs after a relaunch. */
  async listHome(hostId) {
    const { result } = await this.hosts.homeRequest(hostId, 'terminal_list', {});
    return { terminals: checkTerminalList(result).filter((entry) => entry.home && !this.ended.has(entry.terminalId)).map(({ terminalId, createdAt, number }) => ({ terminalId, createdAt, number })) };
  }

  /** The session's terminals running on its host, for tabs to come back after a relaunch. */
  async list(sessionId) {
    const result = await this.hosts.panelRequest(sessionId, 'terminal_list', { sessionId });
    return { terminals: checkTerminalList(result).filter((entry) => entry.sessionId === sessionId && !this.ended.has(entry.terminalId)).map(({ terminalId, createdAt, number }) => ({ terminalId, createdAt, number })) };
  }

  async write(owner, terminalId, data) {
    const record = this.owned(owner, terminalId);
    // A large paste goes in pieces, in order, never cut inside an emoji (a surrogate pair).
    for (let start = 0; start < data.length;) {
      let end = Math.min(data.length, start + MAX_TERMINAL_INPUT);
      if (splitsPair(data, end)) end -= 1;
      await this.request(record, 'terminal_input', { ...ownerOf(record), terminalId, data: data.slice(start, end) });
      start = end;
    }
  }

  async resize(owner, terminalId, cols, rows) {
    const record = this.owned(owner, terminalId);
    await this.request(record, 'terminal_resize', { ...ownerOf(record), terminalId, cols, rows });
  }

  async busy(owner, terminalId) {
    const record = this.owned(owner, terminalId);
    const result = await this.request(record, 'terminal_busy', { ...ownerOf(record), terminalId });
    return result?.busy === true;
  }

  async close(owner, terminalId) {
    const record = this.terminals.get(terminalId);
    if (!record || !record.owners.has(owner)) return { closed: false };
    this.terminals.delete(terminalId);
    this.markEnded(terminalId, { exitCode: null, signal: 'SIGHUP' });
    await this.request(record, 'terminal_close', { ...ownerOf(record), terminalId }).catch(() => {});
    this.hosts.scheduleIdle(record.host);
    return { closed: true };
  }

  /** The window has drawn count characters: the relay may send that much more. */
  ack(owner, terminalId, count) {
    const record = this.terminals.get(terminalId);
    if (!record || !record.owners.has(owner)) return;
    record.owners.set(owner, Math.max(0, record.owners.get(owner) - count));
    this.settle(record);
  }

  /** A window closed or reloaded: its remote terminals keep running on their hosts. */
  closeOwner(owner) {
    for (const [terminalId, record] of this.terminals) {
      if (!record.owners.delete(owner)) continue;
      if (record.owners.size) { this.settle(record); continue; }
      this.terminals.delete(terminalId);
      this.request(record, 'terminal_detach', { ...ownerOf(record), terminalId }).catch(() => {});
      this.hosts.scheduleIdle(record.host);
    }
  }

  track(host, sessionId, terminalId) {
    let record = this.terminals.get(terminalId);
    if (!record) this.terminals.set(terminalId, record = { id: terminalId, hostId: host.id, host, sessionId, owners: new Map(), outstanding: 0 });
    return record;
  }

  request(record, type, params) {
    return this.hosts.hostRequest(record.host, type, params);
  }

  // What the relay sent and the slowest window has not drawn yet is held back; the rest is
  // acknowledged to the relay.
  settle(record) {
    let most = 0;
    for (const unacked of record.owners.values()) most = Math.max(most, unacked);
    const done = record.outstanding - most;
    if (done <= 0) return;
    record.outstanding = most;
    if (record.host.connected) this.hosts.hostRequest(record.host, 'terminal_ack', { terminalId: record.id, count: done }).catch(() => {});
  }

  /** The terminal ended: it is never attached again from here. Bounded, oldest forgotten first. */
  markEnded(terminalId, { exitCode = null, signal = null } = {}) {
    this.ended.delete(terminalId);
    this.ended.set(terminalId, { exitCode, signal });
    while (this.ended.size > 1024) this.ended.delete(this.ended.keys().next().value);
  }

  dropEarly(terminalId) {
    const entry = this.early.get(terminalId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.early.delete(terminalId);
  }

  onTerminal(host, message) {
    const pending = this.attaching.get(message.terminalId);
    if (pending && pending.hostId === host.id) {
      if (message.event === 'attached') { pending.replied = true; return; }
      if (pending.replied) { pending.after.push(message); return; }
    }
    if (message.event === 'attached') return;
    const record = this.terminals.get(message.terminalId);
    const sessionId = messageOwner(message);
    // A host's exit counts only for its own terminals.
    if (message.event === 'exit' && (!record || record.hostId === host.id && record.sessionId === sessionId)) this.markEnded(message.terminalId, message);
    if (!record || record.hostId !== host.id || record.sessionId !== sessionId) {
      // Output for a terminal no window shows here: acknowledge it so the relay never waits,
      // and keep it a moment in case its open or attach reply is about to be handled.
      if (message.event === 'data' && host.connected) host.request('terminal_ack', { terminalId: message.terminalId, count: message.data.length }).catch(() => {});
      if (!record) this.keepEarly(host, message);
      return;
    }
    if (message.event === 'data') {
      record.outstanding += message.data.length;
      for (const [owner, unacked] of record.owners) {
        record.owners.set(owner, unacked + message.data.length);
        this.emit(owner, { type: 'data', terminalId: message.terminalId, data: message.data });
      }
      this.settle(record);
    } else {
      this.terminals.delete(message.terminalId);
      for (const owner of record.owners.keys()) this.emit(owner, { type: 'exit', terminalId: message.terminalId, exitCode: message.exitCode, signal: message.signal });
      this.hosts.scheduleIdle(host);
    }
  }

  keepEarly(host, message) {
    let entry = this.early.get(message.terminalId);
    if (!entry) {
      if (this.early.size >= 64) return;
      entry = { hostId: host.id, sessionId: messageOwner(message), events: [], size: 0, timer: setTimeout(() => this.early.delete(message.terminalId), 5_000) };
      entry.timer.unref?.();
      this.early.set(message.terminalId, entry);
    }
    const size = message.event === 'data' ? message.data.length : 0;
    if (entry.size + size > 256 * 1024) return;
    entry.size += size;
    entry.events.push(message);
  }

  takeEarly(record) {
    const entry = this.early.get(record.id);
    if (!entry) return;
    this.early.delete(record.id);
    clearTimeout(entry.timer);
    if (entry.hostId !== record.hostId || entry.sessionId !== record.sessionId) return;
    for (const message of entry.events) {
      if (this.terminals.get(record.id) !== record) return;
      if (message.event === 'data') {
        // Already acknowledged to the relay.
        for (const owner of record.owners.keys()) this.emit(owner, { type: 'data', terminalId: record.id, data: message.data });
      } else this.onTerminal(record.host, message);
    }
  }

  // The connection came back: attach every terminal a window still shows, and replace what the
  // window has with the terminal's recent output.
  onConnected(host) {
    for (const [terminalId, record] of this.terminals) {
      if (record.hostId !== host.id) continue;
      record.host = host;
      // Output after the reply waits for the replay, which replaces what the window has.
      const entry = { hostId: host.id, replied: false, after: [] };
      // An attach still on its way was on the old connection; the replay covers what it held.
      this.attaching.set(terminalId, entry);
      this.hosts.hostRequest(host, 'terminal_attach', { ...ownerOf(record), terminalId }).then((result) => {
        if (this.terminals.get(terminalId) !== record) return this.releaseAttach(terminalId, entry, host);
        record.outstanding = 0;
        for (const owner of record.owners.keys()) {
          record.owners.set(owner, 0);
          this.emit(owner, { type: 'replay', terminalId, data: typeof result?.data === 'string' ? result.data : '' });
        }
        this.releaseAttach(terminalId, entry, host);
      }, (error) => {
        this.releaseAttach(terminalId, entry, host);
        if (error?.code !== 'unknown_terminal' || this.terminals.get(terminalId) !== record) return;
        this.terminals.delete(terminalId);
        this.markEnded(terminalId);
        for (const owner of record.owners.keys()) this.emit(owner, { type: 'exit', terminalId, exitCode: null, signal: null });
      });
    }
  }

  onDropped(host) {
    for (const [terminalId, record] of this.terminals) {
      if (record.hostId !== host.id) continue;
      record.outstanding = 0;
      for (const owner of record.owners.keys()) {
        record.owners.set(owner, 0);
        this.emit(owner, { type: 'disconnected', terminalId });
      }
    }
  }
}

/**
 * An error from a host's relay, made safe to show: a HostError (Railyard's own wording) passes;
 * a relay's message, which comes from an untrusted host, becomes one short plain line.
 */
function remoteError(error, fallback) {
  const { HostError } = require('./ssh-host.cjs');
  const { RelayError } = require('../relay/client.cjs');
  if (error instanceof HostError) return new Error(error.message);
  if (error instanceof RelayError && error.code !== 'timeout' && error.code !== 'closed') {
    const line = String(error.message ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 300);
    if (line) return new Error(line);
  }
  if (error instanceof RelayError && error.code === 'timeout') return new Error('The host did not answer in time. Try again.');
  if (error instanceof RelayError) return new Error('The connection to the host was lost. Reconnect, then retry.');
  return new Error(fallback);
}

// The owner a request names: the record's session, or the host's home (E2).
const ownerOf = (record) => record.sessionId === null ? { home: true } : { sessionId: record.sessionId };
// A relay message's owner as records keep it: its session ID, or null for a host terminal.
const messageOwner = (message) => message.home === true ? null : message.sessionId;

function checkTerminalId(value) {
  if (typeof value !== 'string' || !TERMINAL_ID_PATTERN.test(value)) throw new Error('The host sent an invalid terminal.');
  return value;
}

module.exports = { RemoteTerminals, remoteError };
