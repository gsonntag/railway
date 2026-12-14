// Remote terminals in the relay daemon. Each terminal is a login shell in its session's folder,
// owned by the session (not by a connection), so it keeps running while no client is connected
// and while Railyard is closed. A host terminal (E2) is the same, in the relay's own home
// folder, owned by the host's home (HOME_OWNER) instead of a session. The last 256 KiB of its output is kept in memory only and
// replayed to a client that attaches, before live output. Several clients can be attached to
// one terminal: all of them get its output and any of them can type into it.
//
// Flow control: each attached client acknowledges what it has drawn. The PTY pauses while any
// attached client is more than the high-water mark behind, so a flood waits for the slowest
// viewer; with nobody attached it runs freely into the ring buffer.
//
// Terminal input and output never go to relay.log, the session event log or any file.
const { dirname, join } = require('node:path');
const { TerminalService, nodePtyBackend, scriptBackend, HIGH_WATER } = require('../runner/terminal.cjs');
const { RequestError, splitsPair } = require('./protocol.cjs');

// The platform terminals are made for: this machine's, unless RAILYARD_RELAY_TERMINAL_PLATFORM
// says darwin or linux (tests: a fake macOS host on a Linux machine, tests/fake-ssh.cjs).
function terminalPlatform(env = process.env) {
  const forced = env.RAILYARD_RELAY_TERMINAL_PLATFORM;
  return forced === 'darwin' || forced === 'linux' ? forced : process.platform;
}

/**
 * The relay's PTY backend. Linux: the system `script` (no native code). macOS: BSD `script`
 * exits at once ("tcgetattr/ioctl: Operation not supported on socket") when its input is a
 * pipe, as the relay's is, so the relay uses the node-pty Railyard installed in the node-pty
 * folder next to its script (electron/relay-pty.cjs). Without a script path (the relay's own
 * modules run unbundled, in tests) it loads the node-pty package.
 */
function relayTerminalBackend({ platform = terminalPlatform(), script = null } = {}) {
  if (platform === 'darwin') return nodePtyBackend({ modulePath: script ? join(dirname(script), 'node-pty') : null });
  return scriptBackend();
}

const RING_LIMIT = 256 * 1024;
// When the ring is cut, the cut moves on to the next line break within this many characters,
// so a replay rarely starts in the middle of an escape sequence.
const RING_ALIGN = 4 * 1024;
const MAX_TERMINALS = 32;
// The owner of host terminals. Never a session ID: those start with a letter or digit.
const HOME_OWNER = ':home';
// How an owner is named in messages and lists: { sessionId } or { home: true }.
const ownerFields = (owner) => owner === HOME_OWNER ? { home: true } : { sessionId: owner };
// How a terminal closed by a client (or by the relay shutting down) ends for every client.
const CLOSED = Object.freeze({ exitCode: null, signal: 'SIGHUP' });
const ownerText = (owner) => owner === HOME_OWNER ? 'the home folder' : `session ${owner}`;

class RelayTerminals {
  /**
   * @param {object} options
   * @param {(client: object, message: object) => void} options.send writes one message to a client
   * @param {() => void} options.onChange a terminal opened or ended (the daemon's idle timer)
   * @param {(text: string) => void} [options.log] lifecycle only, never content
   */
  constructor({ send, onChange = () => {}, log = () => {}, env = process.env, script = null, backend = relayTerminalBackend({ platform: terminalPlatform(env), script }), ringLimit = RING_LIMIT, ...serviceOptions }) {
    this.send = send;
    this.onChange = onChange;
    this.log = log;
    this.ringLimit = ringLimit;
    // terminalId → { id, sessionId (the owner: a session ID or HOME_OWNER), ring: string[], ringSize, clients: Map<client, unacked>, createdAt, number, closing }
    this.records = new Map();
    this.counter = 0;
    // Output a shell printed (its first prompt) before open() had recorded the terminal.
    this.early = new Map();
    this.service = new TerminalService({ ...serviceOptions, env, backend, emit: (sessionId, event) => this.onEvent(sessionId, event) });
  }

  get size() {
    return this.records.size;
  }

  /** Opens a shell in cwd for the owner (a session, or HOME_OWNER); the client that opened it is attached. */
  async open(client, sessionId, cwd, cols, rows) {
    if (this.records.size >= MAX_TERMINALS) throw new RequestError(`This host already has ${MAX_TERMINALS} terminals open. Close some first.`, 'too_many_terminals');
    const { terminalId } = await this.service.open({ owner: sessionId, cwd, cols, rows });
    const record = { id: terminalId, sessionId, ring: [], ringSize: 0, clients: new Map(), createdAt: new Date().toISOString(), number: ++this.counter };
    this.records.set(terminalId, record);
    if (client) record.clients.set(client, 0);
    const early = this.early.get(terminalId);
    this.early.delete(terminalId);
    // Sent on the next turn, after the reply, so the client knows the terminal first.
    setImmediate(() => {
      for (const event of early ?? []) this.onEvent(sessionId, event);
      // The shell already exited while starting.
      if (!this.service.terminals.has(terminalId)) this.ended(record, { exitCode: null, signal: null });
    });
    this.log(`terminal opened for ${ownerText(sessionId)} (${this.records.size} open)`);
    this.onChange();
    return { terminalId, ...ownerFields(sessionId), createdAt: record.createdAt };
  }

  record(sessionId, terminalId) {
    const record = this.records.get(terminalId);
    if (!record || record.sessionId !== sessionId) throw new RequestError('This terminal has closed.', 'unknown_terminal');
    return record;
  }

  /**
   * Attaches a client: returns the recent output, after which the client gets live output.
   * The caller writes the reply in the same tick, so nothing is lost or repeated between them.
   */
  attach(client, sessionId, terminalId) {
    const record = this.record(sessionId, terminalId);
    if (!record.clients.has(client)) record.clients.set(client, 0);
    this.settle(record);
    return { terminalId, ...ownerFields(sessionId), createdAt: record.createdAt, data: record.ring.join('') };
  }

  detach(client, sessionId, terminalId) {
    const record = this.record(sessionId, terminalId);
    record.clients.delete(client);
    this.settle(record);
    return { detached: true };
  }

  /** A client went away: it no longer holds back any terminal. */
  detachClient(client) {
    for (const record of this.records.values()) {
      if (record.clients.delete(client)) this.settle(record);
    }
  }

  input(sessionId, terminalId, data) {
    this.record(sessionId, terminalId);
    this.service.write(sessionId, terminalId, data);
  }

  resize(sessionId, terminalId, cols, rows) {
    this.record(sessionId, terminalId);
    this.service.resize(sessionId, terminalId, cols, rows);
  }

  ack(client, terminalId, count) {
    const record = this.records.get(terminalId);
    if (!record || !record.clients.has(client)) return;
    record.clients.set(client, Math.max(0, record.clients.get(client) - count));
    this.settle(record);
  }

  busy(sessionId, terminalId) {
    this.record(sessionId, terminalId);
    return this.service.busy(sessionId, terminalId);
  }

  async close(sessionId, terminalId) {
    const record = this.record(sessionId, terminalId);
    // The shell's own exit (129 after the hang-up) arrives while it closes: every client is told
    // it was closed instead, so another window's tab closes too rather than showing a failure.
    record.closing = true;
    await this.service.close(sessionId, terminalId);
    this.ended(record, CLOSED);
    return { closed: true };
  }

  /** Open terminals, of one owner or of all. Never their output. */
  list(sessionId) {
    return [...this.records.values()].filter((record) => sessionId === undefined || record.sessionId === sessionId)
      .map(({ id, sessionId: owner, createdAt, number, clients }) => ({ terminalId: id, ...ownerFields(owner), createdAt, number, attached: clients.size }));
  }

  // The PTY's unacknowledged output is that of the slowest attached client.
  settle(record) {
    let most = 0;
    for (const unacked of record.clients.values()) most = Math.max(most, unacked);
    this.service.setOutstanding(record.sessionId, record.id, most);
  }

  onEvent(sessionId, event) {
    const record = this.records.get(event.terminalId);
    if (!record) {
      if (this.service.terminals.has(event.terminalId)) {
        const early = this.early.get(event.terminalId) ?? [];
        early.push(event);
        this.early.set(event.terminalId, early);
      }
      return;
    }
    if (event.type === 'data') {
      this.remember(record, event.data);
      for (const [client, unacked] of record.clients) {
        record.clients.set(client, unacked + event.data.length);
        this.send(client, { type: 'terminal', event: 'data', ...ownerFields(sessionId), terminalId: record.id, data: event.data });
      }
      this.settle(record);
    } else if (event.type === 'exit') {
      this.ended(record, record.closing ? CLOSED : event);
    }
  }

  remember(record, data) {
    record.ring.push(data);
    record.ringSize += data.length;
    while (record.ringSize > this.ringLimit && record.ring.length) {
      const excess = record.ringSize - this.ringLimit;
      const first = record.ring[0];
      if (first.length <= excess) {
        record.ring.shift();
        record.ringSize -= first.length;
        continue;
      }
      let cut = excess;
      const newline = first.indexOf('\n', cut);
      if (newline !== -1 && newline - cut < RING_ALIGN) cut = newline + 1;
      // Never keep half of an emoji (a surrogate pair): cut one unit further.
      if (splitsPair(first, cut)) cut += 1;
      record.ring[0] = first.slice(cut);
      record.ringSize -= cut;
    }
  }

  ended(record, { exitCode = null, signal = null } = {}) {
    if (this.records.get(record.id) !== record) return;
    this.records.delete(record.id);
    for (const client of record.clients.keys()) {
      this.send(client, { type: 'terminal', event: 'exit', ...ownerFields(record.sessionId), terminalId: record.id, exitCode, signal });
    }
    record.clients.clear();
    record.ring = [];
    this.log(`terminal ended for ${ownerText(record.sessionId)} (${this.records.size} open)`);
    this.onChange();
  }

  async closeAll() {
    for (const record of this.records.values()) record.closing = true;
    await this.service.closeAll();
    for (const record of [...this.records.values()]) this.ended(record, CLOSED);
  }

  killAllSync() {
    this.service.killAllSync();
  }
}

module.exports = { RelayTerminals, relayTerminalBackend, terminalPlatform, RING_LIMIT, MAX_TERMINALS, HIGH_WATER, HOME_OWNER };
