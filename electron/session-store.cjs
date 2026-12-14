// Railyard's session cache: a display copy of the session list, transcripts and
// each session's last known state. It is never the model's source of truth;
// Pi's own session files are. No Electron or React imports, so Node can test it.
const fs = require('node:fs');
const { join } = require('node:path');
const { cleanSessionName } = require('../relay/protocol.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const VERSION = 1;
const INDEX = 'index.json';
const STATES = new Set(['idle', 'working', 'stopped', 'failed', 'interrupted']);
const TURN_STATUSES = new Set(['active', 'done', 'error', 'stopped']);
// Pi's --session-id rule: letters, digits, '_' and '-', starting and ending with a letter or digit.
const ID_PATTERN = /^[A-Za-z0-9](?:[\w-]{0,78}[A-Za-z0-9])?$/u;
const TEMP_PATTERN = /\.tmp-\d+-\d+$/u;
const TEXT_FLUSH_MS = 1_000;

function validateSessionId(id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid session identifier.');
  return id;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function validEntry(entry) {
  return isObject(entry) && typeof entry.id === 'string' && ID_PATTERN.test(entry.id)
    && isObject(entry.host) && typeof entry.host.kind === 'string'
    && typeof entry.title === 'string' && typeof entry.cwd === 'string'
    && typeof entry.createdAt === 'string' && typeof entry.updatedAt === 'string'
    && STATES.has(entry.state);
}

// archivedAt (A1) is additive: an entry without it, or with a value that is not a time, is not archived.
const validArchivedAt = (value) => typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));

// errorMessage: Pi's own error for a failed turn (at most 500 characters, see relay/protocol.cjs).
const OPTIONAL_TEXT_FIELDS = ['modelId', 'modelName', 'effort', 'delivery', 'activity', 'startedAt', 'settledAt', 'errorMessage'];
function validTurn(turn) {
  return isObject(turn) && typeof turn.id === 'string' && typeof turn.prompt === 'string'
    && typeof turn.text === 'string' && TURN_STATUSES.has(turn.status)
    && OPTIONAL_TEXT_FIELDS.every((field) => turn[field] === undefined || typeof turn[field] === 'string');
}

function atomicWrite(path, data) {
  const temp = `${path}.tmp-${process.pid}-${atomicWrite.sequence++}`;
  try {
    fs.writeFileSync(temp, data, { mode: 0o600 });
    fs.renameSync(temp, path);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}
atomicWrite.sequence = 0;

class SessionStore {
  constructor({ dir, write = atomicWrite, now = () => new Date(), setTimer = setTimeout, clearTimer = clearTimeout, onError = () => {} }) {
    if (typeof dir !== 'string' || !dir) throw new Error('A session store folder is required.');
    this.dir = dir;
    this.writeFile = write;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onError = onError;
    this.index = { version: VERSION, sessions: [] };
    this.retained = [];
    this.entries = new Map();
    this.transcripts = new Map();
    this.timers = new Map();
    this.lastWrite = new Map();
    this.closed = false;
    this.loaded = false;
  }

  // Reads index.json and converts sessions last seen working into interrupted ones.
  load() {
    this.loaded = true;
    let raw;
    try { raw = fs.readFileSync(join(this.dir, INDEX), 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') this.setAside(INDEX);
      return this.list();
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if (isObject(parsed) && Number.isInteger(parsed.version) && parsed.version > VERSION) {
      // Written by a newer Railyard: leave it untouched and run without saving.
      this.onError(new Error(`The session cache uses version ${parsed.version}; this ${PRODUCT_NAME} reads version ${VERSION}. Sessions will not be saved.`));
      this.closed = true;
      return this.list();
    }
    if (!isObject(parsed) || parsed.version !== VERSION || !Array.isArray(parsed.sessions)) {
      this.setAside(INDEX);
      return this.list();
    }
    const { sessions, ...rest } = parsed;
    this.index = { ...rest, version: VERSION, sessions: [] };
    for (const entry of sessions) {
      if (validEntry(entry) && !this.entries.has(entry.id)) {
        if (entry.archivedAt !== undefined && !validArchivedAt(entry.archivedAt)) delete entry.archivedAt;
        // J: titleSource 'manual' marks a name given by hand; titlePending, one not yet on a remote
        // session's relay. Both are additive: any other value is dropped.
        if (entry.titleSource !== undefined && entry.titleSource !== 'manual') delete entry.titleSource;
        if (entry.titlePending !== undefined && entry.titlePending !== true) delete entry.titlePending;
        this.entries.set(entry.id, entry);
      }
      else this.retained.push(entry); // Kept as-is so a rewrite does not drop it.
    }
    this.removeTempFiles();
    const dropped = this.dropEmpty();
    if (this.interruptWorking() || dropped) this.writeIndex();
    return this.list();
  }

  // D: a local session whose saved transcript has no turns never had a message recorded (an
  // older Railyard, or a first turn that was never written). It is dropped from the index; its
  // transcript file is left where it is, and Pi's own session files are never touched. A missing
  // or unreadable transcript is not known to be empty, and a remote session's turns come back
  // from its relay's log, so those are kept.
  dropEmpty() {
    let dropped = false;
    for (const entry of [...this.entries.values()]) {
      if (entry.host.kind !== 'local' || !this.emptyTranscript(entry.id)) continue;
      this.entries.delete(entry.id);
      dropped = true;
    }
    return dropped;
  }

  emptyTranscript(id) {
    let parsed;
    try {
      // An empty transcript is a few bytes; a larger file is not read in full at launch.
      if (fs.statSync(this.path(id)).size > 4096) return false;
      parsed = JSON.parse(fs.readFileSync(this.path(id), 'utf8'));
    } catch { return false; }
    return isObject(parsed) && parsed.version === VERSION && Array.isArray(parsed.turns) && parsed.turns.length === 0;
  }

  list() {
    return [...this.entries.values()].map((entry) => structuredClone(entry));
  }

  get(id) {
    validateSessionId(id);
    const entry = this.entries.get(id);
    return entry ? structuredClone(entry) : undefined;
  }

  // Returns one session's saved turns. Throws a display-safe error if the file is unreadable.
  readTranscript(id) {
    validateSessionId(id);
    if (!this.entries.has(id)) throw new Error('This session is not saved.');
    return { turns: structuredClone(this.transcript(id).turns) };
  }

  createSession(entry) {
    validateSessionId(entry?.id);
    if (this.closed || this.entries.has(entry.id)) return;
    const time = this.now().toISOString();
    const record = { host: { kind: 'local' }, createdAt: time, updatedAt: time, state: 'idle', ...entry };
    if (!validEntry(record)) throw new Error('Invalid session record.');
    this.entries.set(record.id, record);
    this.transcripts.set(record.id, { version: VERSION, turns: [] });
    this.writeIndex();
    this.writeTranscript(record.id);
  }

  updateSession(id, patch) {
    validateSessionId(id);
    const entry = this.entries.get(id);
    if (this.closed || !entry) return;
    if (patch.state !== undefined && !STATES.has(patch.state)) throw new Error('Invalid session state.');
    Object.assign(entry, patch, { updatedAt: this.now().toISOString() });
    this.writeIndex();
  }

  // Archives (A1) or unarchives one session. Only the index entry changes: the transcript, Pi's
  // session file and a remote session's relay log are left as they are. updatedAt is kept, so an
  // unarchived session goes back to its place by last activity. Returns archivedAt, or null.
  setArchived(id, archived) {
    validateSessionId(id);
    if (typeof archived !== 'boolean') throw new Error('Invalid archive setting.');
    const entry = this.entries.get(id);
    if (!entry) throw new Error('This session is not saved.');
    if (this.closed) throw new Error('The session cache cannot be saved.');
    const previous = entry.archivedAt;
    if (archived) {
      if (!entry.archivedAt) entry.archivedAt = this.now().toISOString();
    } else delete entry.archivedAt;
    try {
      this.writeIndex({ strict: true });
    } catch (error) {
      // Not saved: the window keeps showing the session where it was.
      if (previous === undefined) delete entry.archivedAt;
      else entry.archivedAt = previous;
      this.onError(error);
      throw new Error(`${PRODUCT_NAME} could not save this change to its session list.`);
    }
    return entry.archivedAt ?? null;
  }

  // J: a name given by hand. It replaces the title and is marked manual, so the automatic title
  // from a first message never replaces it. pending: a remote session's relay does not have it
  // yet. updatedAt is kept: a rename is not activity. A failed write keeps the old name.
  renameSession(id, name, { pending = false } = {}) {
    validateSessionId(id);
    const title = cleanSessionName(name);
    if (title === undefined) throw new Error('Enter a session name.');
    const entry = this.entries.get(id);
    if (!entry) throw new Error('This session is not saved.');
    if (this.closed) throw new Error('The session cache cannot be saved.');
    const previous = { title: entry.title, titleSource: entry.titleSource, titlePending: entry.titlePending };
    entry.title = title;
    entry.titleSource = 'manual';
    if (pending) entry.titlePending = true;
    else delete entry.titlePending;
    try {
      this.writeIndex({ strict: true });
    } catch (error) {
      for (const [field, value] of Object.entries(previous)) {
        if (value === undefined) delete entry[field];
        else entry[field] = value;
      }
      this.onError(error);
      throw new Error(`${PRODUCT_NAME} could not save this change to its session list.`);
    }
    return { title };
  }

  isArchived(id) {
    validateSessionId(id);
    return Boolean(this.entries.get(id)?.archivedAt);
  }

  addTurn(id, turn) {
    validateSessionId(id);
    if (this.closed || !this.entries.has(id)) return;
    if (!validTurn(turn)) throw new Error('Invalid turn record.');
    const transcript = this.transcriptForWrite(id);
    transcript.turns.push({ ...turn });
    transcript.dirty = true;
    this.flush(id);
  }

  // Streaming text is batched: at most one transcript write per second per session.
  appendText(id, turnId, text) {
    const turn = this.findTurn(id, turnId);
    if (!turn) return;
    turn.text += text;
    this.scheduleFlush(id);
  }

  updateTurn(id, turnId, patch, { flush = true } = {}) {
    const turn = this.findTurn(id, turnId);
    if (!turn) return;
    if (patch.status !== undefined && !TURN_STATUSES.has(patch.status)) throw new Error('Invalid turn status.');
    Object.assign(turn, patch);
    this.transcripts.get(id).dirty = true;
    if (flush) this.flush(id);
    else this.scheduleFlush(id);
  }

  // A remote session's relay cursor: the last relay event applied to this transcript. It is
  // saved in the transcript file itself, so the turns and the cursor never disagree on disk.
  remoteCursor(id) {
    validateSessionId(id);
    if (!this.entries.has(id)) return 0;
    try { return Number.isSafeInteger(this.transcript(id).lastSeq) ? this.transcript(id).lastSeq : 0; } catch { return 0; }
  }

  setCursor(id, seq, { flush = false } = {}) {
    validateSessionId(id);
    const entry = this.entries.get(id);
    if (this.closed || !entry) return;
    const transcript = this.transcriptForWrite(id);
    transcript.lastSeq = seq;
    entry.lastSeq = seq;
    if (flush) {
      transcript.dirty = true;
      this.flush(id);
    } else this.scheduleFlush(id);
  }

  // A remote session whose relay log went back in time: drop the cached turns and cursor so
  // they are rebuilt from the relay's log.
  resetRemote(id) {
    validateSessionId(id);
    const entry = this.entries.get(id);
    if (this.closed || !entry) return;
    const transcript = this.transcriptForWrite(id);
    transcript.turns = [];
    transcript.lastSeq = 0;
    entry.lastSeq = 0;
    transcript.dirty = true;
    this.flush(id);
  }

  // Marks one session's current work as stopped by Railyard, for example when its window closes.
  interruptSession(id) {
    validateSessionId(id);
    const entry = this.entries.get(id);
    if (this.closed || !entry) return;
    const transcript = this.transcriptForWrite(id);
    for (const turn of transcript.turns) if (turn.status === 'active') turn.status = 'stopped';
    transcript.dirty = true;
    this.flush(id);
    this.updateSession(id, { state: 'interrupted' });
  }

  flush(id) {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      this.clearTimer(timer);
      this.timers.delete(id);
    }
    if (this.transcripts.get(id)?.dirty) this.writeTranscript(id);
  }

  // On a clean quit, record what a crash would otherwise be recovered to on the next load.
  close() {
    if (this.closed) return;
    if (this.loaded && this.interruptWorking()) this.writeIndex();
    for (const id of [...this.timers.keys()]) this.flush(id);
    this.closed = true;
  }

  findTurn(id, turnId) {
    validateSessionId(id);
    if (this.closed || !this.entries.has(id)) return undefined;
    const transcript = this.transcriptForWrite(id);
    return transcript.turns.find((turn) => turn.id === turnId);
  }

  scheduleFlush(id) {
    const transcript = this.transcripts.get(id);
    if (transcript) transcript.dirty = true;
    if (this.timers.has(id)) return;
    const elapsed = this.now().getTime() - (this.lastWrite.get(id) ?? -Infinity);
    const delay = Math.max(0, TEXT_FLUSH_MS - elapsed);
    const timer = this.setTimer(() => {
      this.timers.delete(id);
      this.flush(id);
    }, delay);
    timer?.unref?.();
    this.timers.set(id, timer);
  }

  interruptWorking() {
    let changed = false;
    for (const entry of this.entries.values()) {
      if (entry.host?.kind !== 'local' || entry.state !== 'working') continue;
      entry.state = 'interrupted';
      changed = true;
      let transcript;
      try { transcript = this.transcript(entry.id); } catch { continue; }
      let stopped = false;
      for (const turn of transcript.turns) {
        if (turn.status === 'active') { turn.status = 'stopped'; stopped = true; }
      }
      if (stopped) this.writeTranscript(entry.id);
    }
    return changed;
  }

  transcript(id) {
    const cached = this.transcripts.get(id);
    if (cached) return cached;
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(this.path(id), 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') {
        const empty = { version: VERSION, turns: [] };
        this.transcripts.set(id, empty);
        return empty;
      }
      throw new Error('This session’s saved transcript could not be read.');
    }
    if (!isObject(parsed) || parsed.version !== VERSION || !Array.isArray(parsed.turns) || !parsed.turns.every(validTurn)) {
      throw new Error('This session’s saved transcript could not be read.');
    }
    this.transcripts.set(id, parsed);
    return parsed;
  }

  // A session continued after its transcript became unreadable keeps the old file beside the new one.
  transcriptForWrite(id) {
    try { return this.transcript(id); } catch {
      this.setAside(`${id}.json`);
      const fresh = { version: VERSION, turns: [] };
      this.transcripts.set(id, fresh);
      return fresh;
    }
  }

  path(id) {
    return join(this.dir, `${validateSessionId(id)}.json`);
  }

  setAside(name) {
    try { fs.renameSync(join(this.dir, name), join(this.dir, `${name}.corrupt-${this.now().getTime()}`)); }
    catch (error) { this.onError(error); }
  }

  removeTempFiles() {
    try {
      for (const name of fs.readdirSync(this.dir)) if (TEMP_PATTERN.test(name)) fs.rmSync(join(this.dir, name), { force: true });
    } catch {}
  }

  writeIndex({ strict = false } = {}) {
    const sessions = [...this.entries.values(), ...this.retained];
    this.write(join(this.dir, INDEX), { ...this.index, version: VERSION, sessions }, { strict });
  }

  writeTranscript(id) {
    const transcript = this.transcripts.get(id);
    if (!transcript) return;
    const { dirty, ...data } = transcript;
    this.write(this.path(id), data);
    transcript.dirty = false;
    this.lastWrite.set(id, this.now().getTime());
  }

  write(path, data, { strict = false } = {}) {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
    } catch (error) {
      if (strict) throw error;
      this.onError(error);
    }
  }
}

module.exports = { SessionStore, atomicWrite, validateSessionId, TEXT_FLUSH_MS };
