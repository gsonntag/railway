// A relay protocol client over any pair of streams: a child process running
// `railyard-relay connect` locally in tests, or over SSH in Railyard.
const { EventEmitter } = require('node:events');
const { ID_PATTERN, TERMINAL_ID_PATTERN, LineReader, PROTOCOL_VERSION } = require('./protocol.cjs');

const MAX_INCOMING_LINE = 8 * 1024 * 1024;

class RelayError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.code = code;
    Object.assign(this, details);
  }
}

class RelayClient extends EventEmitter {
  constructor(input, output) {
    super();
    this.output = output;
    this.pending = new Map();
    this.sequence = 0;
    this.closed = false;
    this.reader = new LineReader((line) => this.receive(line), () => this.close(new RelayError('The relay sent an invalid response.', 'invalid_response')), MAX_INCOMING_LINE);
    input.on('data', (chunk) => this.reader.push(chunk));
    input.on('end', () => this.close());
    input.on('error', () => this.close());
    output.on('error', () => this.close());
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch {
      this.close(new RelayError('The relay sent an invalid response.', 'invalid_response'));
      return;
    }
    if (message?.type === 'response' && typeof message.id === 'string') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      // Where an attach's reply (a terminal's recent output) sits among the terminal's live
      // output: emitted here, in stream order, before anything after the reply is handled.
      if (message.ok && pending.attach) this.emit('terminal', { event: 'attached', ...pending.attach });
      if (message.ok) pending.resolve(message.data);
      else pending.reject(new RelayError(typeof message.error === 'string' ? message.error : 'The relay could not complete that request.', message.code, { restarting: message.restarting === true, relayVersion: message.relayVersion, protocol: message.protocol }));
    } else if (message?.type === 'event' && typeof message.sessionId === 'string' && ID_PATTERN.test(message.sessionId) && Number.isSafeInteger(message.seq) && message.seq >= 1
      && message.event && typeof message.event === 'object' && typeof message.event.type === 'string') {
      // A replay can take longer than the timeout on a slow link: while events keep arriving,
      // a pending subscribe is not timed out.
      for (const pending of this.pending.values()) if (pending.type === 'subscribe') pending.arm();
      this.emit('event', message);
    } else if (message?.type === 'terminal' && (message.home === true ? message.sessionId === undefined : typeof message.sessionId === 'string' && ID_PATTERN.test(message.sessionId))
      && typeof message.terminalId === 'string' && TERMINAL_ID_PATTERN.test(message.terminalId)) {
      // Terminal output (event 'data') and its end (event 'exit'), of a session's terminal or
      // (E2, home: true) a host terminal. Only checked fields go on.
      const owner = message.home === true ? { home: true } : { sessionId: message.sessionId };
      if (message.event === 'data' && typeof message.data === 'string') {
        this.emit('terminal', { event: 'data', ...owner, terminalId: message.terminalId, data: message.data });
      } else if (message.event === 'exit') {
        const exitCode = Number.isSafeInteger(message.exitCode) ? message.exitCode : null;
        const signal = typeof message.signal === 'string' && /^SIG[A-Z0-9]{1,10}$/u.test(message.signal) ? message.signal : null;
        this.emit('terminal', { event: 'exit', ...owner, terminalId: message.terminalId, exitCode, signal });
      }
    } else if (message?.type === 'fatal') {
      this.close(new RelayError(typeof message.error === 'string' ? message.error : 'The relay could not start.', typeof message.code === 'string' ? message.code : 'fatal'));
    }
  }

  request(type, params = {}, timeout = 30_000) {
    if (this.closed) return Promise.reject(this.closeError ?? new RelayError('The relay connection is closed.', 'closed'));
    const id = `r${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, type, timer: null };
      if (type === 'terminal_attach' && typeof params.terminalId === 'string') {
        entry.attach = { ...(params.home === true ? { home: true } : { sessionId: params.sessionId }), terminalId: params.terminalId };
      }
      entry.arm = () => {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new RelayError('The relay did not respond in time.', 'timeout'));
        }, timeout);
        entry.timer.unref?.();
      };
      entry.arm();
      this.pending.set(id, entry);
      this.output.write(`${JSON.stringify({ id, type, ...params })}\n`);
    });
  }

  hello(relayVersion, timeout) {
    return this.request('hello', { protocol: PROTOCOL_VERSION, ...(relayVersion ? { relayVersion } : {}) }, timeout);
  }

  close(error) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error ?? new RelayError('The relay connection closed.', 'closed');
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(this.closeError);
    }
    this.pending.clear();
    this.emit('close', this.closeError);
  }
}

module.exports = { RelayClient, RelayError };
