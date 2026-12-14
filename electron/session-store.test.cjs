const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { SessionStore, atomicWrite } = require('./session-store.cjs');

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'railyard-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'sessions');
}

const entry = (id, extra = {}) => ({ id, title: 'Fix the greeting', cwd: '/tmp/project', modelId: 'test/test-model', effort: 'low', ...extra });
const turn = (id, extra = {}) => ({
  id, prompt: 'Fix the greeting', modelId: 'test/test-model', modelName: 'Test Model', effort: 'low', text: '',
  activity: 'Working…', status: 'active', startedAt: '2026-12-13T08:00:00.000Z', ...extra,
});
const readJson = (path) => JSON.parse(fs.readFileSync(path, 'utf8'));

test('a record and transcript survive a new store instance unchanged', async (t) => {
  const dir = await folder(t);
  const first = new SessionStore({ dir });
  assert.deepEqual(first.load(), []);
  assert.equal(fs.existsSync(dir), false, 'loading creates nothing');
  first.createSession(entry('session-1'));
  first.addTurn('session-1', turn('turn-1', { delivery: 'next' }));
  first.appendText('session-1', 'turn-1', 'Hello, ');
  first.appendText('session-1', 'turn-1', 'world.');
  first.updateTurn('session-1', 'turn-1', { status: 'done', activity: 'Using edit', settledAt: '2026-12-13T08:01:30.000Z' });
  first.updateSession('session-1', { state: 'idle' });
  const record = first.get('session-1');
  const turns = first.readTranscript('session-1').turns;
  first.close();

  const second = new SessionStore({ dir });
  assert.deepEqual(second.load(), [record]);
  assert.deepEqual(second.readTranscript('session-1').turns, turns);
  assert.equal(turns[0].text, 'Hello, world.');
  assert.equal(record.host.kind, 'local');
  const index = readJson(join(dir, 'index.json'));
  assert.equal(index.version, 1);
  assert.equal(readJson(join(dir, 'session-1.json')).version, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['index.json', 'session-1.json'], 'no temporary files are left behind');
});

test('keeps unknown fields when rewriting records', async (t) => {
  const dir = await folder(t);
  fs.mkdirSync(dir, { recursive: true });
  const saved = { ...entry('future'), host: { kind: 'local', label: 'Laptop' }, createdAt: 'a', updatedAt: 'b', state: 'idle', pinned: true };
  fs.writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, sessions: [saved, { id: 'remote-1', host: { kind: 'relay' } }], extra: 'x' }));
  fs.writeFileSync(join(dir, 'future.json'), JSON.stringify({ version: 1, turns: [turn('t1', { status: 'done', tokens: 12 })], note: 'y' }));
  const store = new SessionStore({ dir });
  store.load();
  store.updateSession('future', { state: 'idle' });
  store.addTurn('future', turn('t2'));
  const index = readJson(join(dir, 'index.json'));
  assert.equal(index.extra, 'x');
  assert.equal(index.sessions[0].pinned, true);
  assert.equal(index.sessions[0].host.label, 'Laptop');
  assert.deepEqual(index.sessions[1], { id: 'remote-1', host: { kind: 'relay' } });
  const transcript = readJson(join(dir, 'future.json'));
  assert.equal(transcript.note, 'y');
  assert.equal(transcript.turns[0].tokens, 12);
});

test('a session abandoned mid-turn loads as interrupted with its turn stopped', async (t) => {
  const dir = await folder(t);
  const crashed = new SessionStore({ dir });
  crashed.load();
  crashed.createSession(entry('session-1'));
  crashed.addTurn('session-1', turn('turn-1'));
  crashed.updateSession('session-1', { state: 'working' });
  crashed.appendText('session-1', 'turn-1', 'Partial reply');
  crashed.flush('session-1');
  // No close(): the process is gone.

  const next = new SessionStore({ dir });
  const [record] = next.load();
  assert.equal(record.state, 'interrupted');
  const [saved] = next.readTranscript('session-1').turns;
  assert.equal(saved.status, 'stopped');
  assert.equal(saved.text, 'Partial reply');
  assert.equal(readJson(join(dir, 'index.json')).sessions[0].state, 'interrupted');
  assert.equal(readJson(join(dir, 'session-1.json')).turns[0].status, 'stopped');
});

test('a clean close writes working sessions as interrupted', async (t) => {
  const dir = await folder(t);
  const store = new SessionStore({ dir });
  store.load();
  store.createSession(entry('session-1'));
  store.addTurn('session-1', turn('turn-1'));
  store.updateSession('session-1', { state: 'working' });
  store.close();
  assert.equal(readJson(join(dir, 'index.json')).sessions[0].state, 'interrupted');
  assert.equal(readJson(join(dir, 'session-1.json')).turns[0].status, 'stopped');
  store.updateSession('session-1', { state: 'failed' });
  assert.equal(readJson(join(dir, 'index.json')).sessions[0].state, 'interrupted', 'a closed store writes nothing');
});

test('a corrupt index is set aside and the store starts empty', async (t) => {
  const dir = await folder(t);
  fs.mkdirSync(dir, { recursive: true });
  for (const content of ['{not json', JSON.stringify({ version: 1, sessions: 'nope' })]) {
    fs.writeFileSync(join(dir, 'index.json'), content);
    let now = 1_765_000_000_000 + content.length;
    const store = new SessionStore({ dir, now: () => new Date(now) });
    assert.deepEqual(store.load(), []);
    assert.equal(fs.existsSync(join(dir, 'index.json')), false);
    assert.equal(fs.readFileSync(join(dir, `index.json.corrupt-${now}`), 'utf8'), content);
  }
});

test('an unreadable transcript affects only that session', async (t) => {
  const dir = await folder(t);
  const store = new SessionStore({ dir });
  store.load();
  store.createSession(entry('good'));
  store.addTurn('good', turn('turn-1', { status: 'done' }));
  store.createSession(entry('bad'));
  store.close();
  fs.writeFileSync(join(dir, 'bad.json'), '{broken');
  const next = new SessionStore({ dir });
  assert.equal(next.load().length, 2);
  assert.deepEqual(next.readTranscript('good').turns.map(({ id }) => id), ['turn-1']);
  assert.throws(() => next.readTranscript('bad'), /could not be read/u);
});

test('streaming text is written at most once per second and immediately on settle', async (t) => {
  const dir = await folder(t);
  const writes = [];
  const store = new SessionStore({ dir, write: (path, data) => { writes.push(path); atomicWrite(path, data); } });
  store.load();
  store.createSession(entry('session-1'));
  store.addTurn('session-1', turn('turn-1'));
  const transcriptWrites = () => writes.filter((path) => path.endsWith('session-1.json')).length;
  const before = transcriptWrites();
  const start = Date.now();
  while (Date.now() - start < 1_000) {
    store.appendText('session-1', 'turn-1', 'x');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(transcriptWrites() - before <= 2, `wrote ${transcriptWrites() - before} times`);
  const beforeSettle = transcriptWrites();
  store.updateTurn('session-1', 'turn-1', { status: 'done' });
  assert.equal(transcriptWrites(), beforeSettle + 1, 'a settle writes in the same tick');
  assert.equal(readJson(join(dir, 'session-1.json')).turns[0].status, 'done');
  assert.ok(readJson(join(dir, 'session-1.json')).turns[0].text.length > 50);
  store.close();
});

test('rejects invalid session identifiers before touching the disk', async (t) => {
  const dir = await folder(t);
  const touched = [];
  const store = new SessionStore({ dir, write: (path) => touched.push(path) });
  store.load();
  // Pi's --session-id rule also requires a letter or digit at both ends.
  for (const id of ['../x', '..', 'a/b', '', 'x'.repeat(81), 'a.json', null, '_x', 'x-', '-x', 'x_']) {
    assert.throws(() => store.createSession(entry(id)), /identifier/u);
    assert.throws(() => store.readTranscript(id), /identifier/u);
    assert.throws(() => store.addTurn(id, turn('t')), /identifier/u);
    assert.throws(() => store.updateSession(id, { state: 'idle' }), /identifier/u);
    assert.throws(() => store.appendText(id, 't', 'x'), /identifier/u);
  }
  assert.deepEqual(touched, []);
  assert.equal(fs.existsSync(dir), false);
});

test('an index written by a newer Railyard is left untouched and nothing is saved', async (t) => {
  const dir = await folder(t);
  fs.mkdirSync(dir, { recursive: true });
  const content = JSON.stringify({ version: 2, sessions: [{ id: 'future-1', shape: 'unknown' }] });
  fs.writeFileSync(join(dir, 'index.json'), content);
  const errors = [];
  const touched = [];
  const store = new SessionStore({ dir, write: (path) => touched.push(path), onError: (error) => errors.push(error.message) });
  assert.deepEqual(store.load(), []);
  store.createSession(entry('new-1'));
  store.close();
  assert.equal(fs.readFileSync(join(dir, 'index.json'), 'utf8'), content);
  assert.deepEqual(fs.readdirSync(dir), ['index.json'], 'no corrupt copy or new file');
  assert.deepEqual(touched, []);
  assert.match(errors[0], /version 2/u);
});

test('H0: a failed turn keeps Pi\'s error across a new store instance; a non-text error makes the transcript unreadable', async (t) => {
  const dir = await folder(t);
  const first = new SessionStore({ dir });
  first.load();
  first.createSession(entry('failed-1'));
  first.addTurn('failed-1', turn('turn-1'));
  first.updateTurn('failed-1', 'turn-1', { status: 'error', settledAt: '2026-12-13T08:01:30.000Z', errorMessage: 'Azure OpenAI base URL is required.' });
  first.updateSession('failed-1', { state: 'failed' });
  first.close();
  const second = new SessionStore({ dir });
  second.load();
  assert.equal(second.get('failed-1').state, 'failed');
  assert.equal(second.readTranscript('failed-1').turns[0].errorMessage, 'Azure OpenAI base URL is required.');

  assert.throws(() => second.addTurn('failed-1', turn('turn-2', { errorMessage: { html: '<b>' } })), /Invalid turn/u);
  fs.writeFileSync(join(dir, 'failed-1.json'), JSON.stringify({ version: 1, turns: [turn('turn-1', { status: 'error', errorMessage: ['x'] })] }));
  const third = new SessionStore({ dir });
  third.load();
  assert.throws(() => third.readTranscript('failed-1'), /could not be read/u);
});

const { createHash } = require('node:crypto');
const sha = (path) => createHash('sha256').update(fs.readFileSync(path)).digest('hex');

test('A1: archivedAt is set and cleared in the index only, keeps updatedAt, and survives a reload', async (t) => {
  const dir = await folder(t);
  let clock = new Date('2026-12-13T08:00:00.000Z');
  const store = new SessionStore({ dir, now: () => clock });
  store.load();
  store.createSession(entry('session-1'));
  store.addTurn('session-1', turn('turn-1', { status: 'done', text: 'Done.' }));
  const transcript = join(dir, 'session-1.json');
  const before = sha(transcript);
  const { updatedAt } = store.get('session-1');

  clock = new Date('2026-12-13T09:30:00.000Z');
  assert.equal(store.setArchived('session-1', true), '2026-12-13T09:30:00.000Z');
  assert.equal(store.isArchived('session-1'), true);
  assert.equal(store.get('session-1').updatedAt, updatedAt, 'archiving is not activity');
  assert.equal(sha(transcript), before, 'the transcript file is untouched');
  // Archiving again keeps the first time.
  clock = new Date('2026-12-13T10:00:00.000Z');
  assert.equal(store.setArchived('session-1', true), '2026-12-13T09:30:00.000Z');
  store.close();

  const reopened = new SessionStore({ dir, now: () => clock });
  assert.equal(reopened.load()[0].archivedAt, '2026-12-13T09:30:00.000Z');
  assert.equal(readJson(join(dir, 'index.json')).version, 1, 'no version bump');
  assert.equal(reopened.setArchived('session-1', false), null);
  assert.equal('archivedAt' in reopened.get('session-1'), false);
  assert.equal(reopened.get('session-1').updatedAt, updatedAt);
  assert.equal(sha(transcript), before);
  reopened.close();
  assert.equal('archivedAt' in new SessionStore({ dir }).load()[0], false);
});

test('A1: older entries and malformed archivedAt values are not archived; other fields are kept', async (t) => {
  const dir = await folder(t);
  fs.mkdirSync(dir, { recursive: true });
  const base = { ...entry('x'), host: { kind: 'local' }, createdAt: 'a', updatedAt: 'b', state: 'idle' };
  fs.writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, sessions: [
    { ...base, id: 'old' }, { ...base, id: 'bad', archivedAt: 12 }, { ...base, id: 'junk', archivedAt: 'yesterday-ish' },
    { ...base, id: 'kept', archivedAt: '2026-12-01T00:00:00.000Z', pinned: true },
  ] }));
  const store = new SessionStore({ dir });
  const listed = Object.fromEntries(store.load().map((record) => [record.id, record]));
  assert.equal(listed.old.archivedAt, undefined);
  assert.equal(listed.bad.archivedAt, undefined);
  assert.equal(listed.junk.archivedAt, undefined);
  assert.equal(listed.kept.archivedAt, '2026-12-01T00:00:00.000Z');
  store.updateSession('kept', { state: 'idle' });
  const saved = readJson(join(dir, 'index.json')).sessions.find((record) => record.id === 'kept');
  assert.equal(saved.archivedAt, '2026-12-01T00:00:00.000Z', 'a state change keeps archivedAt');
  assert.equal(saved.pinned, true);
});

test('A1: setArchived checks its input, and a failed write leaves the session where it was', async (t) => {
  const dir = await folder(t);
  let fail = false;
  const errors = [];
  const store = new SessionStore({ dir, onError: (error) => errors.push(error), write: (path, data) => {
    if (fail) throw new Error('disk full');
    atomicWrite(path, data);
  } });
  store.load();
  store.createSession(entry('session-1'));
  assert.throws(() => store.setArchived('../x', true), /identifier/u);
  assert.throws(() => store.setArchived('missing', true), /not saved/u);
  assert.throws(() => store.setArchived('session-1', 'yes'), /Invalid archive setting/u);
  fail = true;
  assert.throws(() => store.setArchived('session-1', true), /could not save/u);
  assert.equal(store.isArchived('session-1'), false);
  assert.equal(errors.length, 1);
  fail = false;
  store.setArchived('session-1', true);
  fail = true;
  assert.throws(() => store.setArchived('session-1', false), /could not save/u);
  assert.equal(store.isArchived('session-1'), true);
});

test('D: on load, local entries whose saved transcript has no turns are dropped from the index; their files are left alone', async (t) => {
  const dir = await folder(t);
  fs.mkdirSync(dir, { recursive: true });
  const base = { ...entry('x'), host: { kind: 'local' }, createdAt: 'a', updatedAt: 'b', state: 'idle' };
  const remote = { ...base, id: 'remote-empty', host: { kind: 'ssh', id: 'host-1' }, lastSeq: 0 };
  fs.writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, sessions: [
    { ...base, id: 'real' }, { ...base, id: 'empty' }, { ...base, id: 'empty-archived', archivedAt: '2026-12-01T00:00:00.000Z' },
    { ...base, id: 'no-file' }, { ...base, id: 'unreadable' }, remote, { id: 'invalid', host: { kind: 'relay' } },
  ], extra: 'x' }));
  const empty = JSON.stringify({ version: 1, turns: [] });
  fs.writeFileSync(join(dir, 'real.json'), JSON.stringify({ version: 1, turns: [turn('t1', { status: 'done' })] }));
  fs.writeFileSync(join(dir, 'empty.json'), empty);
  fs.writeFileSync(join(dir, 'empty-archived.json'), empty);
  fs.writeFileSync(join(dir, 'unreadable.json'), '{broken');
  fs.writeFileSync(join(dir, 'remote-empty.json'), empty);

  const store = new SessionStore({ dir });
  const ids = store.load().map(({ id }) => id).sort();
  // A missing or unreadable transcript is not known to be empty, and a remote session's turns
  // come back from its relay's log: those are kept.
  assert.deepEqual(ids, ['no-file', 'real', 'remote-empty', 'unreadable']);
  assert.equal(store.get('empty'), undefined);
  const index = readJson(join(dir, 'index.json'));
  assert.deepEqual(index.sessions.map(({ id }) => id).sort(), ['invalid', 'no-file', 'real', 'remote-empty', 'unreadable']);
  assert.equal(index.extra, 'x');
  assert.equal(fs.readFileSync(join(dir, 'empty.json'), 'utf8'), empty, 'the transcript file is not deleted');
  assert.equal(fs.readFileSync(join(dir, 'empty-archived.json'), 'utf8'), empty);
  assert.equal(fs.readFileSync(join(dir, 'unreadable.json'), 'utf8'), '{broken');
  assert.deepEqual(store.readTranscript('real').turns.map(({ id }) => id), ['t1']);

  // Nothing to drop: the index is not rewritten.
  const before = fs.statSync(join(dir, 'index.json')).mtimeMs;
  const writes = [];
  new SessionStore({ dir, write: (path, data) => { writes.push(path); atomicWrite(path, data); } }).load();
  assert.deepEqual(writes, []);
  assert.equal(fs.statSync(join(dir, 'index.json')).mtimeMs, before);
});

test('D: a session whose first turn was never written is gone after a relaunch', async (t) => {
  const dir = await folder(t);
  const store = new SessionStore({ dir });
  store.load();
  store.createSession(entry('abandoned'));
  store.createSession(entry('kept'));
  store.addTurn('kept', turn('t1'));
  store.close();
  assert.deepEqual(new SessionStore({ dir }).load().map(({ id }) => id), ['kept']);
});

test('J: a name given by hand is saved as manual, survives a reload, and keeps updatedAt', async (t) => {
  const dir = await folder(t);
  let clock = new Date('2026-12-13T08:00:00.000Z');
  const store = new SessionStore({ dir, now: () => clock });
  store.load();
  store.createSession(entry('session-1'));
  store.addTurn('session-1', turn('turn-1', { status: 'done' }));
  const { updatedAt } = store.get('session-1');
  clock = new Date('2026-12-13T09:00:00.000Z');
  // Trimmed, one line, control characters gone, at most 200 characters.
  assert.deepEqual(store.renameSession('session-1', '  Release\nnotes\u0007 draft\t '), { title: 'Release notes draft' });
  assert.equal(store.get('session-1').title, 'Release notes draft');
  assert.equal(store.get('session-1').titleSource, 'manual');
  assert.equal(store.get('session-1').updatedAt, updatedAt, 'renaming is not activity');
  // A later state change (a new turn) keeps the name.
  store.updateSession('session-1', { state: 'idle' });
  store.close();
  const reopened = new SessionStore({ dir });
  const [loaded] = reopened.load();
  assert.equal(loaded.title, 'Release notes draft');
  assert.equal(loaded.titleSource, 'manual');
  assert.equal(reopened.renameSession('session-1', 'x'.repeat(250)).title, 'x'.repeat(200));
  // A remote name not yet on the host's relay is kept with titlePending until it is sent.
  reopened.renameSession('session-1', 'Waiting for the host', { pending: true });
  assert.equal(reopened.get('session-1').titlePending, true);
  reopened.renameSession('session-1', 'Waiting for the host');
  assert.equal('titlePending' in reopened.get('session-1'), false);
});

test('J: renameSession checks its input, and a failed write keeps the old name', async (t) => {
  const dir = await folder(t);
  let fail = false;
  const store = new SessionStore({ dir, onError: () => {}, write: (path, data) => {
    if (fail) throw new Error('disk full');
    atomicWrite(path, data);
  } });
  store.load();
  store.createSession(entry('session-1'));
  assert.throws(() => store.renameSession('../x', 'Name'), /identifier/u);
  assert.throws(() => store.renameSession('missing', 'Name'), /not saved/u);
  for (const bad of ['', '   ', '\n\t', 42, null, 'x'.repeat(10_001)]) assert.throws(() => store.renameSession('session-1', bad), /session name/u);
  fail = true;
  assert.throws(() => store.renameSession('session-1', 'New name'), /could not save/u);
  assert.equal(store.get('session-1').title, 'Fix the greeting');
  assert.equal('titleSource' in store.get('session-1'), false);
});

test('J: unknown titleSource and titlePending values are dropped on load', async (t) => {
  const dir = await folder(t);
  fs.mkdirSync(dir, { recursive: true });
  const base = { ...entry('x'), host: { kind: 'ssh', id: 'h' }, createdAt: 'a', updatedAt: 'b', state: 'idle' };
  fs.writeFileSync(join(dir, 'index.json'), JSON.stringify({ version: 1, sessions: [
    { ...base, id: 'manual', titleSource: 'manual', titlePending: true }, { ...base, id: 'odd', titleSource: 'robot', titlePending: 'yes' },
  ] }));
  const listed = Object.fromEntries(new SessionStore({ dir }).load().map((record) => [record.id, record]));
  assert.equal(listed.manual.titleSource, 'manual');
  assert.equal(listed.manual.titlePending, true);
  assert.equal('titleSource' in listed.odd, false);
  assert.equal('titlePending' in listed.odd, false);
});
