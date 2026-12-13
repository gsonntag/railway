// The relay's record of each session: sessions/<id>/meta.json and events.jsonl.
// Every logged event gets the next sequence number for its session.
const fs = require('node:fs');
const { join } = require('node:path');
const { ID_PATTERN } = require('./protocol.cjs');

const STATES = new Set(['idle', 'working', 'stopped', 'failed', 'interrupted']);

function writeAtomic(path, data) {
  const temp = `${path}.tmp-${process.pid}`;
  fs.writeFileSync(temp, data, { mode: 0o600 });
  fs.renameSync(temp, path);
}

class SessionLog {
  constructor(dir, now = () => new Date()) {
    this.dir = dir;
    this.now = now;
    this.sessions = new Map();
  }

  // Loads every session folder and repairs a log whose last line was cut off by a crash.
  load() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(this.dir)) {
      if (!ID_PATTERN.test(name)) continue;
      let meta;
      try { meta = JSON.parse(fs.readFileSync(join(this.dir, name, 'meta.json'), 'utf8')); } catch { continue; }
      if (meta?.id !== name || typeof meta.cwd !== 'string' || !STATES.has(meta.state)) continue;
      const { lastSeq, activeTurnId } = this.scan(name);
      meta.lastSeq = lastSeq;
      this.sessions.set(name, { meta, activeTurnId });
    }
    return [...this.sessions.keys()];
  }

  scan(id) {
    const path = this.eventsPath(id);
    let raw;
    try { raw = fs.readFileSync(path, 'utf8'); } catch { return { lastSeq: 0, activeTurnId: null }; }
    let lastSeq = 0;
    let activeTurnId = null;
    let validLength = 0;
    let offset = 0;
    for (const line of raw.split('\n')) {
      const end = offset + Buffer.byteLength(line) + 1;
      if (end > Buffer.byteLength(raw)) break; // No newline: a partial write.
      try {
        const record = JSON.parse(line);
        if (record.seq !== lastSeq + 1) break;
        lastSeq = record.seq;
        if (record.event?.type === 'turn_started') activeTurnId = record.event.turnId;
        if (record.event?.type === 'settled' && record.event.turnId === activeTurnId) activeTurnId = null;
      } catch { break; }
      validLength = end;
      offset = end;
    }
    if (validLength < Buffer.byteLength(raw)) fs.truncateSync(path, validLength);
    return { lastSeq, activeTurnId };
  }

  has(id) {
    return this.sessions.has(id);
  }

  meta(id) {
    return this.sessions.get(id)?.meta;
  }

  activeTurnId(id) {
    return this.sessions.get(id)?.activeTurnId ?? null;
  }

  list() {
    return [...this.sessions.values()].map(({ meta }) => ({ ...meta }));
  }

  create({ id, cwd, modelId, effort }) {
    const time = this.now().toISOString();
    const meta = { id, title: 'New session', cwd, modelId, effort, state: 'idle', createdAt: time, updatedAt: time, lastSeq: 0 };
    fs.mkdirSync(join(this.dir, id), { recursive: true, mode: 0o700 });
    this.sessions.set(id, { meta, activeTurnId: null });
    this.writeMeta(id);
    return meta;
  }

  update(id, patch) {
    const entry = this.sessions.get(id);
    if (!entry) return;
    Object.assign(entry.meta, patch, { updatedAt: this.now().toISOString() });
    this.writeMeta(id);
  }

  // Appends one event and returns the logged record. meta.json is rewritten for every
  // event except streamed text, so its lastSeq may trail the log; load() rescans the log.
  append(id, event) {
    const entry = this.sessions.get(id);
    if (!entry) throw new Error('Unknown session.');
    const seq = entry.meta.lastSeq + 1;
    const record = { seq, event };
    fs.appendFileSync(this.eventsPath(id), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    entry.meta.lastSeq = seq;
    if (event.type === 'turn_started') entry.activeTurnId = event.turnId;
    if (event.type === 'settled' && event.turnId === entry.activeTurnId) entry.activeTurnId = null;
    if (event.type !== 'text') this.writeMeta(id);
    return record;
  }

  // Logged records with seq greater than afterSeq, in order.
  readAfter(id, afterSeq) {
    let raw;
    try { raw = fs.readFileSync(this.eventsPath(id), 'utf8'); } catch { return []; }
    const records = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let record;
      try { record = JSON.parse(line); } catch { break; }
      if (record.seq > afterSeq) records.push(record);
    }
    return records;
  }

  eventsPath(id) {
    return join(this.dir, id, 'events.jsonl');
  }

  writeMeta(id) {
    writeAtomic(join(this.dir, id, 'meta.json'), `${JSON.stringify(this.sessions.get(id).meta, null, 2)}\n`);
  }
}

module.exports = { SessionLog };
