const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { createLocalHandlers } = require('./ipc-handlers.cjs');
const { turnsFromEvents } = require('../relay/protocol.cjs');
const { makeSshFixture } = require('../tests/ssh-helpers.cjs');

const MODEL = 'test/test-model';
const HOST_A = '11111111-1111-4111-8111-111111111111';
const HOST_B = '22222222-2222-4222-8222-222222222222';
const hash = (turns) => createHash('sha256').update(JSON.stringify(turns)).digest('hex');

async function waitFor(check, timeout = 10_000, message = 'Timed out.') {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function setup(t, { env = {}, hosts = [], sessions = [], idleMs = 60_000 } = {}) {
  const fixture = await makeSshFixture(env);
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  if (hosts.length) fs.writeFileSync(join(userData, 'hosts.json'), JSON.stringify({ version: 1, hosts }));
  if (sessions.length) fs.writeFileSync(join(userData, 'sessions', 'index.json'), JSON.stringify({ version: 1, sessions }));
  const events = [];
  const open = () => {
    const store = new SessionStore({ dir: join(userData, 'sessions') });
    store.load();
    const localServer = new LocalServer({ env: fixture.env, executablePath: join(fixture.root, 'no-local-pi'), store, emit: (event) => events.push(event) });
    const registry = new HostRegistry({
      dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, emit: (event) => events.push(event),
      retryBaseMs: 50, retryMaxMs: 400, idleMs,
    });
    registry.load();
    return { store, registry };
  };
  const state = { fixture, userData, events, ...open() };
  state.reopen = () => Object.assign(state, open());
  t.after(async () => { await state.registry.close(); await fixture.cleanup(); });
  return state;
}

const sshChildren = () => {
  try { return execFileSync('pgrep', ['-a', '-P', String(process.pid)], { encoding: 'utf8' }).split('\n').filter((line) => /\bssh\b/u.test(line)); } catch { return []; }
};
const remoteEntry = (id, hostId, state) => ({
  id, host: { kind: 'ssh', id: hostId }, title: `Remote ${id}`, cwd: '/remote/project', modelId: MODEL, effort: 'low',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', state,
});

test('R5.1: launching with saved remote hosts opens no SSH connection', async (t) => {
  const hosts = [
    { id: HOST_A, kind: 'ssh', label: 'Build box', alias: 'dev@alpha', autoReconnect: false },
    { id: HOST_B, kind: 'ssh', label: 'Beta', alias: 'beta', autoReconnect: false },
  ];
  const ctx = await setup(t, { hosts, sessions: [remoteEntry('remote-working', HOST_A, 'working'), remoteEntry('remote-idle', HOST_B, 'idle')] });
  assert.deepEqual(ctx.registry.list().map(({ id, label, status }) => [id, label, status]), [[HOST_A, 'Build box', 'disconnected'], [HOST_B, 'Beta', 'disconnected']]);
  assert.deepEqual(ctx.registry.start(), [], 'auto-reconnect is off for every host');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(ctx.fixture.sshCalls(), [], 'ssh was never run');
  assert.deepEqual(sshChildren(), [], 'no ssh child process');
  // A remote session last seen working stays "working" in the cache: never converted to interrupted.
  assert.equal(ctx.store.get('remote-working').state, 'working');
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  const listed = await handlers['local:list-sessions']();
  const { host: _host, ...expected } = remoteEntry('remote-working', HOST_A, 'working');
  assert.deepEqual(listed.find((entry) => entry.id === 'remote-working'), { ...expected, hostId: HOST_A });
});

test('R5.2: opening a remote session connects only that session’s host', async (t) => {
  const hosts = [
    { id: HOST_A, kind: 'ssh', label: 'Alpha', alias: 'alpha', autoReconnect: false },
    { id: HOST_B, kind: 'ssh', label: 'Beta', alias: 'beta', autoReconnect: false },
  ];
  const ctx = await setup(t, { hosts, sessions: [remoteEntry('on-alpha', HOST_A, 'idle'), remoteEntry('on-beta', HOST_B, 'idle')] });
  ctx.registry.openSession('on-alpha');
  await waitFor(() => ctx.registry.hosts.get(HOST_A).connected);
  const aliases = new Set(ctx.fixture.sshCalls().map((args) => args[args.indexOf('--') + 1]));
  assert.deepEqual([...aliases], ['alpha']);
  assert.equal(ctx.registry.hosts.get(HOST_B).status, 'disconnected');
  assert.ok(ctx.events.some((event) => event.type === 'host' && event.host.id === HOST_A && event.host.status === 'connected'));
});

test('R5.3: after a drop mid-turn and a reconnect, the cached transcript matches the relay log exactly', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '1500', RAILYARD_FAKE_CHUNKS: '10' } });
  const host = await ctx.registry.add('dev@gamma', 'Gamma');
  assert.equal(host.status, 'connected');
  const sessionId = 'remote-drop';
  fs.mkdirSync(join(ctx.fixture.home('gamma'), 'work'));
  ctx.registry.openSession(sessionId, host.id);
  const started = await ctx.registry.startSession({ sessionId, hostId: host.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  assert.equal(started.cwd, fs.realpathSync(join(ctx.fixture.home('gamma'), 'work')));
  assert.deepEqual(await ctx.registry.prompt({ sessionId, turnId: 'turn-1', message: 'First remote turn', modelId: MODEL, thinkingLevel: 'low' }), { accepted: true });
  await waitFor(() => ctx.events.filter((event) => event.type === 'text' && event.sessionId === sessionId).length >= 2);
  assert.equal(ctx.store.get(sessionId).host.id, host.id);
  assert.equal(ctx.store.get(sessionId).state, 'working');

  // Force a drop mid-turn: the ssh process goes away.
  const ssh = ctx.registry.hosts.get(host.id).ssh;
  process.kill(ssh.child.pid, 'SIGTERM');
  await waitFor(() => ctx.events.some((event) => event.type === 'host' && event.host.status === 'disconnected'));
  // The open session's host reconnects with backoff and catches up.
  await waitFor(() => ctx.events.some((event) => event.type === 'synced' && event.sessionId === sessionId && event.replayed > 0), 15_000);
  const readRelayLog = () => fs.readFileSync(join(ctx.fixture.relayDir('gamma'), 'sessions', sessionId, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  await waitFor(() => readRelayLog().at(-1).event.type === 'state' && ctx.store.remoteCursor(sessionId) === readRelayLog().at(-1).seq, 10_000);
  assert.equal(ctx.store.get(sessionId).state, 'idle');
  const log = readRelayLog();
  ctx.store.flush(sessionId);
  const cached = ctx.store.readTranscript(sessionId).turns;
  assert.equal(hash(cached), hash(turnsFromEvents(log.map((record) => record.event))));
  assert.equal(cached[0].text, 'Fake Pi completed: First remote turn (turn 1)');
  assert.equal(ctx.store.remoteCursor(sessionId), log.at(-1).seq);

  // The cursor is saved: a new registry resumes from it and nothing is replayed twice.
  await ctx.registry.close();
  ctx.reopen();
  assert.equal(ctx.store.remoteCursor(sessionId), log.at(-1).seq);
  assert.equal(ctx.store.get(sessionId).state, 'idle');
  ctx.events.length = 0;
  ctx.registry.openSession(sessionId);
  const synced = await waitFor(() => ctx.events.find((event) => event.type === 'synced' && event.sessionId === sessionId));
  assert.equal(synced.replayed, 0);
  assert.equal(hash(ctx.store.readTranscript(sessionId).turns), hash(cached));
});

test('hosts.json, remove confirmation, and input validation', async (t) => {
  const ctx = await setup(t, { hosts: [{ id: HOST_A, kind: 'ssh', label: 'Alpha', alias: 'alpha', autoReconnect: false }], sessions: [remoteEntry('busy-remote', HOST_A, 'working')] });
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  assert.deepEqual(Object.keys(handlers).filter((name) => name.startsWith('hosts:')).sort(), [
    'hosts:accept-host-key', 'hosts:add', 'hosts:apply-pi-setup-copy', 'hosts:cancel-host-key', 'hosts:cancel-pi-setup-copy', 'hosts:close-terminal', 'hosts:connect', 'hosts:disconnect', 'hosts:enable-linger', 'hosts:list', 'hosts:list-directories',
    'hosts:plan-pi-setup-copy', 'hosts:reload-environment', 'hosts:remove', 'hosts:remove-railyard', 'hosts:scan-host-key', 'hosts:set-auto-reconnect', 'hosts:set-extensions', 'hosts:terminals', 'hosts:test-pi',
  ]);
  // H6: the host panel's actions take a host ID only, and removal an explicit true.
  for (const channel of ['hosts:reload-environment', 'hosts:test-pi', 'hosts:remove-railyard']) {
    await assert.rejects(handlers[channel]('../etc'), /Invalid host identifier/u, channel);
    await assert.rejects(handlers[channel]({ id: 'x' }), /Invalid host identifier/u, channel);
  }
  await assert.rejects(handlers['hosts:remove-railyard']('11111111-1111-4111-8111-111111111111'), /Confirm removing Railyard/u);
  await assert.rejects(handlers['hosts:remove-railyard']('11111111-1111-4111-8111-111111111111', 'yes'), /Confirm removing Railyard/u);
  await assert.rejects(handlers['hosts:add']('a;rm -rf ~'), (error) => error.code === 'invalid_alias');
  await assert.rejects(handlers['hosts:add']('ok-host', 'x'.repeat(61)), /label/u);
  await assert.rejects(handlers['hosts:connect']('../../etc'), /Invalid host identifier/u);
  await assert.rejects(handlers['hosts:list-directories'](HOST_A, 'a\0b'), /folder path/u);
  await assert.rejects(handlers['hosts:set-auto-reconnect'](HOST_A, 'yes'), /Invalid setting/u);
  await assert.rejects(handlers['hosts:remove'](HOST_A, 'yes'), /Invalid confirmation/u);
  await assert.rejects(handlers['local:inspect'](42), /Invalid host identifier/u);
  await assert.rejects(handlers['local:start-session']({ sessionId: 'new-remote', hostId: HOST_A, cwd: 'x'.repeat(5000), modelId: MODEL, thinkingLevel: 'low' }), /folder path/u);
  assert.deepEqual(ctx.fixture.sshCalls(), [], 'nothing invalid reached ssh');

  await handlers['hosts:set-auto-reconnect'](HOST_A, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(ctx.userData, 'hosts.json'), 'utf8')), { version: 1, hosts: [{ id: HOST_A, kind: 'ssh', label: 'Alpha', alias: 'alpha', autoReconnect: true }] });
  await assert.rejects(handlers['hosts:remove'](HOST_A), (error) => error.code === 'confirm' && /Pi was working/u.test(error.message));
  assert.deepEqual(await handlers['hosts:remove'](HOST_A, true), { removed: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(join(ctx.userData, 'hosts.json'), 'utf8')).hosts, []);
  assert.deepEqual(ctx.fixture.sshCalls(), [], 'removing a host does not contact it');
});

test('R7: launch reconnects only hosts with the setting on and a session last seen working, then lets go', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '1200', RAILYARD_FAKE_CHUNKS: '6' }, idleMs: 300 });
  const host = await ctx.registry.add('dev@delta', 'Delta');
  assert.equal(ctx.registry.setAutoReconnect(host.id, true).autoReconnect, true);
  const sessionId = 'remote-auto';
  fs.mkdirSync(join(ctx.fixture.home('delta'), 'work'));
  ctx.registry.openSession(sessionId, host.id);
  await ctx.registry.startSession({ sessionId, hostId: host.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  await ctx.registry.prompt({ sessionId, turnId: 'turn-1', message: 'Finish after quit', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => ctx.events.some((event) => event.type === 'text' && event.sessionId === sessionId));
  await ctx.registry.close(); // quit mid-turn
  assert.equal(ctx.store.get(sessionId).state, 'working');
  const relayLog = () => fs.readFileSync(join(ctx.fixture.relayDir('delta'), 'sessions', sessionId, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  await waitFor(() => relayLog().some((record) => record.event.type === 'settled'), 15_000);

  // Two more hosts: Echo has the setting on but nothing working; Foxtrot has a session last seen
  // working but the setting off.
  const file = join(ctx.userData, 'hosts.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.hosts.push({ id: HOST_A, kind: 'ssh', label: 'Echo', alias: 'echo', autoReconnect: true });
  saved.hosts.push({ id: HOST_B, kind: 'ssh', label: 'Foxtrot', alias: 'foxtrot', autoReconnect: false });
  fs.writeFileSync(file, JSON.stringify(saved));
  ctx.store.createSession({ ...remoteEntry('on-echo', HOST_A, 'idle') });
  ctx.store.createSession({ ...remoteEntry('on-foxtrot', HOST_B, 'working') });
  ctx.store.flush?.();
  const before = ctx.fixture.sshCalls().length;
  ctx.reopen();
  assert.deepEqual(ctx.registry.start(), [host.id]);
  // Catch-up without opening the session: the cache ends idle with the full reply.
  await waitFor(() => ctx.store.get(sessionId).state === 'idle', 15_000);
  const turns = ctx.store.readTranscript(sessionId).turns;
  assert.equal(turns.at(-1).status, 'done');
  assert.match(turns.at(-1).text, /^Fake Pi completed: Finish after quit/u);
  // Nothing is open, so the host lets go after the grace period.
  await waitFor(() => ctx.registry.hosts.get(host.id).status === 'disconnected', 5_000, 'the host disconnects once nothing needs it');
  const aliases = new Set(ctx.fixture.sshCalls().slice(before).map((args) => args[args.indexOf('--') + 1]));
  assert.deepEqual([...aliases], ['dev@delta']);
  assert.deepEqual(sshChildren(), []);
});

test('disconnecting or removing a host while it connects leaves no connection behind', async (t) => {
  const ctx = await setup(t);
  const host = await ctx.registry.add('dev@hotel', 'Hotel');
  ctx.registry.disconnect(host.id);
  await waitFor(() => sshChildren().length === 0);

  const connecting = ctx.registry.connect(host.id);
  ctx.registry.disconnect(host.id);
  await assert.rejects(connecting, (error) => error.code === 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(ctx.registry.hosts.get(host.id).connected, false);
  assert.equal(ctx.registry.hosts.get(host.id).status, 'disconnected');
  await waitFor(() => sshChildren().length === 0, 5_000, 'no ssh is left running after a cancelled connect');

  const again = ctx.registry.connect(host.id);
  const remote = ctx.registry.hosts.get(host.id);
  ctx.registry.remove(host.id);
  await assert.rejects(again, (error) => error.code === 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(remote.connected, false);
  await waitFor(() => sshChildren().length === 0, 5_000, 'no ssh is left running after removing a connecting host');
});

test('relay events and responses from a host are checked before use', async (t) => {
  const { RelayClient } = require('../relay/client.cjs');
  const { PassThrough } = require('node:stream');
  const input = new PassThrough();
  const client = new RelayClient(input, new PassThrough());
  const seen = [];
  client.on('event', (event) => seen.push(event.sessionId));
  for (const sessionId of ['../escape', '__proto__', '', 'x'.repeat(81), 'ok-session']) {
    input.write(`${JSON.stringify({ type: 'event', sessionId, seq: 1, event: { type: 'text', turnId: 't1', text: 'hi' } })}\n`);
  }
  input.write(`${JSON.stringify({ type: 'event', sessionId: 'ok-session', seq: 0, event: { type: 'text' } })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['ok-session'], 'only events for valid session IDs with seq ≥ 1 are passed on');

  const ctx = await setup(t);
  const added = await ctx.registry.add('dev@india', 'India');
  const host = ctx.registry.hosts.get(added.id);
  // A malformed event never throws out of the event handler, and is skipped without a gap.
  for (const event of [null, { type: 'text', turnId: 5, text: 'x' }, { type: 'settled' }, 'text']) {
    assert.doesNotThrow(() => host.emit('relay-event', { sessionId: 'never-seen', seq: 1, event }));
  }
  const reply = (data) => { host.request = async () => data; };
  reply({ status: 'ready', models: 'all of them' });
  await assert.rejects(ctx.registry.inspect(added.id), (error) => error.code === 'invalid_response');
  reply({ status: 'ready', models: [{ id: 'a/b', name: 'B', provider: 'a', extra: '<img>' }], version: '1.9.1' });
  assert.deepEqual(await ctx.registry.inspect(added.id), { status: 'ready', models: [{ id: 'a/b', name: 'B', provider: 'a' }], version: '1.9.1' });
  reply({ levels: ['low', 'rm -rf'] });
  await assert.rejects(ctx.registry.thinkingLevels(added.id, 'a/b'), (error) => error.code === 'invalid_response');
  reply({ levels: ['low', 'high'] });
  assert.deepEqual(await ctx.registry.thinkingLevels(added.id, 'a/b'), ['low', 'high']);
  reply({ path: '/home/dev', parent: '/home', home: '/home/dev', entries: ['ok', '../up'] });
  await assert.rejects(ctx.registry.listDirectories(added.id), (error) => error.code === 'invalid_response');
  reply({ path: '/home/dev', parent: '/home', home: '/home/dev', entries: ['ok', 'src'] });
  assert.deepEqual(await ctx.registry.listDirectories(added.id), { path: '/home/dev', parent: '/home', home: '/home/dev', entries: ['ok', 'src'] });
  reply({ status: 'ready', provider: 42 });
  await assert.rejects(ctx.registry.checkAuth(added.id, 'a/b'), (error) => error.code === 'invalid_response');
});

test('a relay log shorter than the saved cursor is rebuilt from the start', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '100' } });
  const host = await ctx.registry.add('dev@juliet', 'Juliet');
  const sessionId = 'remote-reset';
  fs.mkdirSync(join(ctx.fixture.home('juliet'), 'work'));
  ctx.registry.openSession(sessionId, host.id);
  await ctx.registry.startSession({ sessionId, hostId: host.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  const logFile = join(ctx.fixture.relayDir('juliet'), 'sessions', sessionId, 'events.jsonl');
  const readRelayLog = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const settledTurns = () => readRelayLog().filter((record) => record.event.type === 'settled').length;
  for (const [index, message] of ['First turn', 'Second turn'].entries()) {
    await ctx.registry.prompt({ sessionId, turnId: `turn-${index + 1}`, message, modelId: MODEL, thinkingLevel: 'low' });
    // Wait for the turn's last event (its state change), not just its settlement.
    await waitFor(() => settledTurns() === index + 1 && readRelayLog().at(-1).event.type === 'state' && ctx.store.remoteCursor(sessionId) === readRelayLog().at(-1).seq);
  }
  const cursor = ctx.store.remoteCursor(sessionId);
  assert.equal(cursor, readRelayLog().at(-1).seq);

  // The host's relay log goes back in time: only the first turn is left (a restored backup,
  // or the relay folder replaced). The daemon is stopped while the log is rewritten.
  ctx.registry.disconnect(host.id);
  const pidFile = join(ctx.fixture.relayDir('juliet'), 'relay.pid');
  const daemon = Number(fs.readFileSync(pidFile, 'utf8'));
  process.kill(daemon, 'SIGKILL');
  await waitFor(() => { try { process.kill(daemon, 0); return false; } catch { return true; } });
  const records = readRelayLog();
  const firstEnd = records.findIndex((record) => record.event.type === 'settled');
  const kept = records.slice(0, records.findIndex((record, index) => index > firstEnd && record.event.type === 'state') + 1);
  fs.writeFileSync(logFile, `${kept.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const metaFile = join(ctx.fixture.relayDir('juliet'), 'sessions', sessionId, 'meta.json');
  fs.writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile, 'utf8')), lastSeq: kept.at(-1).seq, state: 'idle' }));
  assert.ok(kept.at(-1).seq < cursor);

  // Reconnecting rebuilds the transcript from seq 0, and a new turn is applied, not skipped.
  await ctx.registry.connect(host.id);
  await waitFor(() => ctx.store.remoteCursor(sessionId) === kept.at(-1).seq, 10_000, 'the cursor follows the shorter log');
  await ctx.registry.prompt({ sessionId, turnId: 'turn-3', message: 'Third turn', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledTurns() === 2 && ctx.store.get(sessionId).state === 'idle' && ctx.store.remoteCursor(sessionId) === readRelayLog().at(-1).seq, 10_000);
  ctx.store.flush(sessionId);
  const cached = ctx.store.readTranscript(sessionId).turns;
  assert.deepEqual(cached.map((turn) => turn.prompt), ['First turn', 'Third turn']);
  assert.equal(hash(cached), hash(turnsFromEvents(readRelayLog().map((record) => record.event))));
});

test('a malformed event for a known session is skipped and the cursor keeps moving', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '50' } });
  const added = await ctx.registry.add('dev@kilo', 'Kilo');
  const host = ctx.registry.hosts.get(added.id);
  const sessionId = 'remote-malformed';
  fs.mkdirSync(join(ctx.fixture.home('kilo'), 'work'));
  ctx.registry.openSession(sessionId, added.id);
  await ctx.registry.startSession({ sessionId, hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  await ctx.registry.prompt({ sessionId, turnId: 'turn-1', message: 'Known session', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => ctx.store.get(sessionId)?.state === 'idle');
  const cursor = ctx.store.remoteCursor(sessionId);
  const before = JSON.stringify(ctx.store.readTranscript(sessionId).turns);
  const subscribes = () => ctx.events.filter((event) => event.type === 'synced' && event.sessionId === sessionId).length;
  const syncedBefore = subscribes();
  for (const [offset, event] of [[1, null], [2, { type: 'text', turnId: 5, text: 'x' }], [3, { type: 'settled' }], [4, { type: 'activity', turnId: 'turn-1', label: { html: true } }]].entries()) {
    assert.doesNotThrow(() => host.emit('relay-event', { sessionId, seq: cursor + offset + 1, event: event[1] }));
  }
  assert.equal(ctx.store.remoteCursor(sessionId), cursor + 4, 'each skipped event still moves the cursor');
  host.emit('relay-event', { sessionId, seq: cursor + 5, event: { type: 'state', state: 'idle' } });
  assert.equal(ctx.store.remoteCursor(sessionId), cursor + 5, 'the next good event is applied, not taken for a gap');
  assert.equal(JSON.stringify(ctx.store.readTranscript(sessionId).turns), before);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(subscribes(), syncedBefore, 'no resubscribe was needed');
});

test('H0: a remote failed turn shows Pi\'s error live and from the cache after a relaunch, and a host\'s error text is checked', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '50' } });
  const added = await ctx.registry.add('dev@mike', 'Mike');
  const sessionId = 'remote-error';
  const azure = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';
  fs.mkdirSync(join(ctx.fixture.home('mike'), 'work'));
  ctx.registry.openSession(sessionId, added.id);
  await ctx.registry.startSession({ sessionId, hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  await ctx.registry.prompt({ sessionId, turnId: 'turn-1', message: 'simulate provider error', modelId: MODEL, thinkingLevel: 'low' });
  const settled = await waitFor(() => ctx.events.find((event) => event.type === 'settled' && event.turnId === 'turn-1'));
  assert.deepEqual(settled, { type: 'settled', sessionId, turnId: 'turn-1', aborted: false, failed: true, errorMessage: azure });
  await waitFor(() => ctx.store.get(sessionId)?.state === 'failed');
  ctx.store.flush(sessionId);
  const logFile = join(ctx.fixture.relayDir('mike'), 'sessions', sessionId, 'events.jsonl');
  const relayEvents = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line).event);
  assert.equal(hash(ctx.store.readTranscript(sessionId).turns), hash(turnsFromEvents(relayEvents)), 'the cache matches the relay log, error included');
  assert.doesNotMatch(fs.readFileSync(join(ctx.fixture.relayDir('mike'), 'relay.log'), 'utf8'), /Azure/u);

  // A relaunch shows the error from the cache, before any connection.
  await ctx.registry.close();
  ctx.reopen();
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  const { turns } = await handlers['local:load-session'](sessionId);
  assert.equal(turns[0].status, 'error');
  assert.equal(turns[0].errorMessage, azure);

  // A host is not trusted: its error text is cleaned again, and a non-text one is skipped.
  const hostile = ctx.registry.hosts.get(added.id);
  let seq = ctx.store.remoteCursor(sessionId);
  ctx.registry.openSession(sessionId, added.id);
  const turnStarted = { type: 'turn_started', turnId: 'turn-2', prompt: 'Again', modelId: MODEL, modelName: 'Test', effort: 'low', at: '2026-01-01T00:00:00.000Z' };
  hostile.emit('relay-event', { sessionId, seq: ++seq, event: turnStarted });
  hostile.emit('relay-event', { sessionId, seq: ++seq, event: { type: 'settled', turnId: 'turn-2', aborted: false, failed: true, errorMessage: { html: '<b>' } } });
  assert.equal(ctx.store.readTranscript(sessionId).turns[1].status, 'active', 'a settled event with a non-text error is skipped');
  hostile.emit('relay-event', { sessionId, seq: ++seq, event: { type: 'settled', turnId: 'turn-2', aborted: false, failed: true, errorMessage: `\u001b[2Jbad\r\nnews ${'y'.repeat(900)}` } });
  const cached = ctx.store.readTranscript(sessionId).turns[1];
  assert.equal(cached.status, 'error');
  assert.equal(cached.errorMessage.length, 500);
  assert.ok(cached.errorMessage.startsWith('bad news yyy'));
  // An error on a turn that did not fail is ignored.
  hostile.emit('relay-event', { sessionId, seq: ++seq, event: { ...turnStarted, turnId: 'turn-3' } });
  hostile.emit('relay-event', { sessionId, seq: ++seq, event: { type: 'settled', turnId: 'turn-3', aborted: false, failed: false, errorMessage: 'not an error' } });
  assert.equal('errorMessage' in ctx.store.readTranscript(sessionId).turns[2], false);
});

test('turn fields from a host must be plain values before they reach the cache or the renderer', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '50' } });
  const added = await ctx.registry.add('dev@lima', 'Lima');
  const host = ctx.registry.hosts.get(added.id);
  const sessionId = 'remote-fields';
  fs.mkdirSync(join(ctx.fixture.home('lima'), 'work'));
  ctx.registry.openSession(sessionId, added.id);
  await ctx.registry.startSession({ sessionId, hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  await ctx.registry.prompt({ sessionId, turnId: 'turn-1', message: 'Plain turn', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => ctx.store.get(sessionId)?.state === 'idle');
  let seq = ctx.store.remoteCursor(sessionId);
  const base = { type: 'turn_started', turnId: 'turn-2', prompt: 'Hostile', modelId: MODEL, modelName: 'Test', effort: 'low', at: '2026-01-01T00:00:00.000Z' };
  for (const event of [
    { ...base, modelName: { evil: 1 } }, { ...base, delivery: { x: 1 } }, { ...base, delivery: 'later' }, { ...base, at: { y: 2 } },
    { type: 'settled', turnId: 'turn-1', aborted: false, failed: false, at: [1, 2] }, { type: 'settled', turnId: 'turn-1', aborted: 'yes' },
  ]) host.emit('relay-event', { sessionId, seq: ++seq, event });
  assert.equal(ctx.store.remoteCursor(sessionId), seq);
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  const { turns } = await handlers['local:load-session'](sessionId);
  assert.equal(turns.length, 1);
  for (const turn of turns) for (const [field, value] of Object.entries(turn)) assert.notEqual(typeof value, 'object', `${field} is a plain value`);

  // Responses that reach the renderer are checked too.
  const real = host.request.bind(host);
  host.request = async (type, params, timeout) => {
    const result = await real(type, params, timeout);
    if (type === 'start_session') return { ...result, cwd: { path: '/x' } };
    if (type === 'subscribe') return { ...result, state: { s: 1 }, activeTurnId: ['t'], replayed: 'many' };
    return result;
  };
  await assert.rejects(ctx.registry.startSession({ sessionId: 'remote-fields-2', hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' }), (error) => error.code === 'invalid_response');
  ctx.events.length = 0;
  await ctx.registry.subscribe(host, sessionId).catch(() => {});
  for (const event of ctx.events.filter((entry) => entry.type === 'synced')) {
    assert.equal(typeof event.state, 'string');
    assert.ok(event.activeTurnId === null || typeof event.activeTurnId === 'string');
    assert.equal(typeof event.replayed, 'number');
  }
});

test('A1: an archived session last seen working does not reconnect its host at launch; unarchiving does when the setting is on', async (t) => {
  const hosts = [
    { id: HOST_A, kind: 'ssh', label: 'Echo', alias: 'echo', autoReconnect: true },
    { id: HOST_B, kind: 'ssh', label: 'Foxtrot', alias: 'foxtrot', autoReconnect: false },
  ];
  const archivedAt = '2026-12-13T00:00:00.000Z';
  const ctx = await setup(t, { hosts, idleMs: 300, sessions: [
    { ...remoteEntry('archived-echo', HOST_A, 'working'), archivedAt },
    { ...remoteEntry('archived-foxtrot', HOST_B, 'working'), archivedAt },
  ] });
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  assert.deepEqual(ctx.registry.start(), [], 'archived sessions do not count');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(ctx.fixture.sshCalls(), []);
  assert.equal((await handlers['local:list-sessions']()).find((entry) => entry.id === 'archived-echo').archivedAt, archivedAt);

  // Unarchiving on a host with the setting off connects nothing.
  assert.deepEqual(await handlers['local:unarchive-session']('archived-foxtrot'), { archivedAt: null, reconnecting: false });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(ctx.fixture.sshCalls(), []);
  // With the setting on, the host connects as it would have at launch.
  assert.deepEqual(await handlers['local:unarchive-session']('archived-echo'), { archivedAt: null, reconnecting: true });
  await waitFor(() => ctx.fixture.sshCalls().length > 0);
  assert.deepEqual([...new Set(ctx.fixture.sshCalls().map((args) => args[args.indexOf('--') + 1]))], ['echo']);
  // And it counts again at the next launch.
  await ctx.registry.close();
  ctx.reopen();
  assert.deepEqual(ctx.registry.start(), [HOST_A]);
});

test('J: a remote session is renamed on its relay, a second registry sees it, and an older or unreachable relay keeps the name here until it can be sent', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_SESSION_FILES: '1' } });
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  const added = await ctx.registry.add('dev@juliet', 'Juliet');
  const host = ctx.registry.hosts.get(added.id);
  const sessionId = 'remote-named';
  fs.mkdirSync(join(ctx.fixture.home('juliet'), 'work'));
  ctx.registry.openSession(sessionId, added.id);
  await ctx.registry.startSession({ sessionId, hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  // A draft named before its first message: the relay has the session, the cache doesn't yet.
  assert.deepEqual(await handlers['local:rename-session'](sessionId, ' Draft\nname '), { title: 'Draft name', synced: true });
  await ctx.registry.prompt({ sessionId, turnId: 'turn-1', message: 'First remote message', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => ctx.store.get(sessionId)?.state === 'idle');
  assert.equal(ctx.store.get(sessionId).title, 'Draft name');
  assert.equal(ctx.store.get(sessionId).titleSource, 'manual');
  const meta = () => JSON.parse(fs.readFileSync(join(ctx.fixture.relayDir('juliet'), 'sessions', sessionId, 'meta.json'), 'utf8'));
  assert.equal(meta().title, 'Draft name');
  const piNames = () => fs.readFileSync(join(ctx.fixture.home('juliet'), '.pi', 'agent', 'sessions', 'railyard-fake', `${sessionId}.jsonl`), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.type === 'session_info').map((entry) => entry.name);
  assert.deepEqual(piNames(), ['Draft name']);

  // A second registry (another Railyard, its own cache) that knows the session catches up on the name.
  const otherData = join(ctx.fixture.root, 'userData-2');
  fs.mkdirSync(join(otherData, 'sessions'), { recursive: true });
  fs.writeFileSync(join(otherData, 'hosts.json'), JSON.stringify({ version: 1, hosts: [{ id: added.id, kind: 'ssh', label: 'Juliet', alias: 'dev@juliet', autoReconnect: false }] }));
  fs.writeFileSync(join(otherData, 'sessions', 'index.json'), JSON.stringify({ version: 1, sessions: [{ ...remoteEntry(sessionId, added.id, 'idle'), cwd: meta().cwd }] }));
  const otherStore = new SessionStore({ dir: join(otherData, 'sessions') });
  otherStore.load();
  const otherEvents = [];
  const other = new HostRegistry({ dir: otherData, localServer: new LocalServer({ env: ctx.fixture.env, executablePath: join(ctx.fixture.root, 'no-local-pi'), store: otherStore }),
    store: otherStore, relay: ctx.fixture.relay, env: ctx.fixture.env, emit: (event) => otherEvents.push(event), retryBaseMs: 50, retryMaxMs: 400, idleMs: 60_000 });
  other.load();
  t.after(() => other.close());
  other.openSession(sessionId);
  await waitFor(() => otherEvents.some((event) => event.type === 'synced' && event.sessionId === sessionId));
  assert.equal(otherStore.get(sessionId).title, 'Draft name');
  assert.equal(otherStore.get(sessionId).titleSource, 'manual');
  assert.ok(otherEvents.some((event) => event.type === 'renamed' && event.sessionId === sessionId && event.title === 'Draft name'));
  // A rename here reaches it live.
  assert.deepEqual(await ctx.registry.renameSession(sessionId, 'Renamed here'), { title: 'Renamed here', synced: true });
  await waitFor(() => otherEvents.some((event) => event.type === 'renamed' && event.title === 'Renamed here'));
  assert.equal(otherStore.get(sessionId).title, 'Renamed here');
  assert.deepEqual(piNames(), ['Draft name', 'Renamed here']);

  // An older relay without rename_session: the name is kept in this cache only, and said so.
  const features = host.ssh.hello.features;
  host.ssh.hello.features = features.filter((feature) => feature !== 'rename_session');
  assert.deepEqual(await ctx.registry.renameSession(sessionId, 'Kept on this computer'), { title: 'Kept on this computer', synced: false, reason: 'relay_outdated' });
  assert.equal(ctx.store.get(sessionId).title, 'Kept on this computer');
  assert.equal(ctx.store.get(sessionId).titlePending, true);
  assert.equal((await handlers['local:list-sessions']()).find((entry) => entry.id === sessionId).titlePending, true);
  assert.equal(meta().title, 'Renamed here');
  // Another client's rename meanwhile does not replace the name waiting here.
  await other.renameSession(sessionId, 'From the other one');
  await waitFor(() => meta().title === 'From the other one');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(ctx.store.get(sessionId).title, 'Kept on this computer');

  // Disconnected: kept here too. After reconnecting to a relay that has the feature, it is sent.
  ctx.registry.disconnect(added.id);
  await waitFor(() => !host.connected);
  assert.deepEqual(await ctx.registry.renameSession(sessionId, 'Sent on reconnect'), { title: 'Sent on reconnect', synced: false, reason: 'disconnected' });
  await ctx.registry.connect(added.id);
  await waitFor(() => meta().title === 'Sent on reconnect');
  await waitFor(() => ctx.store.get(sessionId).titlePending === undefined);
  assert.equal(ctx.store.get(sessionId).title, 'Sent on reconnect');
  await waitFor(() => otherStore.get(sessionId).title === 'Sent on reconnect');

  // Input is checked before anything is sent.
  for (const [id, name] of [['../x', 'n'], [sessionId, ''], [sessionId, '\u0000\u0001'], [sessionId, 12]]) {
    await assert.rejects(() => handlers['local:rename-session'](id, name), /identifier|session name/u);
  }
  assert.equal(meta().title, 'Sent on reconnect');
});

test('K3: "Load Pi extensions" is validated by host ID, saved per host, and reaches the relay now and on each connect', async (t) => {
  const argsLog = join(require('node:os').tmpdir(), `railyard-k3-hosts-${process.pid}-${Date.now()}.log`);
  t.after(() => fs.rmSync(argsLog, { force: true }));
  const ctx = await setup(t, { env: { RAILYARD_FAKE_ARGS_LOG: argsLog } });
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  for (const [hostId, enabled, pattern] of [['../x', true, /Invalid host identifier/u], [42, true, /Invalid host identifier/u], [null, true, /Invalid host identifier/u],
    ['local', 'yes', /Invalid setting/u], [HOST_A, 1, /Invalid setting/u], [HOST_A, true, /not in/u]]) {
    await assert.rejects(handlers['hosts:set-extensions'](hostId, enabled), pattern, JSON.stringify([hostId, enabled]));
  }
  assert.equal(fs.existsSync(join(ctx.userData, 'settings.json')), false);

  // This computer: app settings, and the local Pi's setting.
  assert.equal((await handlers['local:inspect']()).extensions, false);
  assert.deepEqual(await handlers['hosts:set-extensions']('local', true), { extensions: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(join(ctx.userData, 'settings.json'), 'utf8')), { localExtensions: true, version: 1 });
  assert.equal(ctx.registry.local.server.extensions, true);
  assert.equal((await handlers['local:inspect']()).extensions, true);

  // A saved host: hosts.json. Set while disconnected, it is sent when Railyard connects.
  const host = await ctx.registry.add('dev@kilo', 'Kilo');
  await ctx.registry.disconnect(host.id);
  assert.equal(ctx.registry.list()[0].extensions, false);
  assert.deepEqual(await handlers['hosts:set-extensions'](host.id, true), { extensions: true });
  assert.equal(JSON.parse(fs.readFileSync(join(ctx.userData, 'hosts.json'), 'utf8')).hosts[0].extensions, true);
  assert.equal(ctx.registry.list()[0].extensions, true);
  assert.ok(ctx.events.some((event) => event.type === 'host' && event.host.extensions === true));
  const agent = join(ctx.fixture.home('kilo'), '.pi', 'agent');
  fs.mkdirSync(join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(join(agent, 'extensions', 'fixture-hello.js'), 'export default function () {}\n');
  fs.mkdirSync(join(ctx.fixture.home('kilo'), 'work'), { recursive: true });
  await ctx.registry.connect(host.id);
  ctx.registry.openSession('k3-remote', host.id);
  await ctx.registry.startSession({ sessionId: 'k3-remote', hostId: host.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  const workers = () => fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.args?.includes('--session-id'));
  assert.equal(workers().at(-1).args.includes('--no-extensions'), false);
  assert.deepEqual((await handlers['local:list-commands']('k3-remote')).commands, [{ name: 'fixture-hello', description: 'Extension command fixture-hello', source: 'extension' }]);
  await assert.rejects(handlers['local:list-commands']('../x'), /identifier/u);

  // Turned off while connected: the relay hears it at once and stops the idle Pi.
  await handlers['hosts:set-extensions'](host.id, false);
  assert.equal('extensions' in JSON.parse(fs.readFileSync(join(ctx.userData, 'hosts.json'), 'utf8')).hosts[0], false);
  assert.deepEqual(await handlers['local:list-commands']('k3-remote'), { commands: [] });
  await ctx.registry.startSession({ sessionId: 'k3-remote', hostId: host.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  assert.ok(workers().at(-1).args.includes('--no-extensions'));
  assert.deepEqual(await handlers['local:list-commands']('k3-remote'), { commands: [] });

  // Both settings survive a relaunch.
  await handlers['hosts:set-extensions'](host.id, true);
  await ctx.registry.close();
  ctx.reopen();
  assert.equal(ctx.registry.local.server.extensions, true);
  assert.equal(ctx.registry.list()[0].extensions, true);
});

test('K3: "Load Pi extensions" changed while a host is connecting is the one the relay keeps', async (t) => {
  const argsLog = join(require('node:os').tmpdir(), `railyard-k3-connecting-${process.pid}-${Date.now()}.log`);
  t.after(() => fs.rmSync(argsLog, { force: true }));
  const ctx = await setup(t, { env: { RAILYARD_FAKE_ARGS_LOG: argsLog }, hosts: [{ id: HOST_A, kind: 'ssh', label: 'Kilo', alias: 'dev@kilo', autoReconnect: false }] });
  const handlers = createLocalHandlers({ hosts: ctx.registry, store: ctx.store, chooseFolder: async () => null });
  fs.mkdirSync(join(ctx.fixture.home('kilo'), 'work'), { recursive: true });
  const workers = () => fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.args?.includes('--session-id'));
  const startPi = async () => {
    ctx.registry.openSession('k3-connecting', HOST_A);
    await ctx.registry.startSession({ sessionId: 'k3-connecting', hostId: HOST_A, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
    return workers().at(-1).args.includes('--no-extensions') ? 'off' : 'on';
  };

  // Turned on while the first connect is on its way: the relay ends up with it on.
  const connecting = ctx.registry.connect(HOST_A);
  assert.equal(ctx.registry.list()[0].status, 'connecting');
  await handlers['hosts:set-extensions'](HOST_A, true);
  await connecting;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await startPi(), 'on');
  await ctx.registry.disconnect(HOST_A);

  // Turned off again while connecting, after the relay was already told "on": it ends up off.
  const host = ctx.registry.hosts.get(HOST_A);
  const again = ctx.registry.connect(HOST_A);
  await waitFor(() => host.pending && host.pending.extensions === true);
  const sent = [];
  const pendingRequest = host.pending.request.bind(host.pending);
  host.pending.request = (type, params, timeout) => {
    const result = pendingRequest(type, params, timeout);
    if (type === 'set_extensions') {
      sent.push(params.enabled);
      // The setting changes just after the relay heard the old one.
      return result.then(async (value) => { await handlers['hosts:set-extensions'](HOST_A, false); return value; });
    }
    return result;
  };
  await again;
  await waitFor(() => sent.length >= 2, 5_000, 'The new setting was never sent.');
  assert.deepEqual(sent, [true, false]);
  assert.equal(await startPi(), 'off');
});

test('a live event during a relay-log reset does not start a second catch-up: synced is sent once', async (t) => {
  const ctx = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '50' } });
  const added = await ctx.registry.add('dev@lima', 'Lima');
  const host = ctx.registry.hosts.get(added.id);
  const sessionId = 'remote-reset-gap';
  fs.mkdirSync(join(ctx.fixture.home('lima'), 'work'));
  ctx.registry.openSession(sessionId, added.id);
  await ctx.registry.startSession({ sessionId, hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  await ctx.registry.prompt({ sessionId, turnId: 'turn-1', message: 'First', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => ctx.store.get(sessionId)?.state === 'idle');
  // The cache has seen seq 20; the host's log (restored) ends at 2. Between the first reply and
  // the replay from 0, a live event (seq 3) arrives.
  ctx.store.setCursor(sessionId, 20);
  ctx.registry.cursors.set(sessionId, 20);
  const calls = [];
  const replays = [];
  const finishReplay = () => { for (const resolve of replays.splice(0)) resolve({ lastSeq: 3, state: 'idle', replayed: 3 }); };
  const request = host.request;
  t.after(() => { finishReplay(); host.request = request; });
  host.request = async (type, params) => {
    if (type !== 'subscribe') return request.call(host, type, params);
    calls.push([type, params?.afterSeq]);
    if (params.afterSeq === 20) return { lastSeq: 2, state: 'idle', replayed: 0 };
    return new Promise((resolve) => {
      replays.push(resolve);
      if (replays.length === 1) setImmediate(() => host.emit('relay-event', { sessionId, seq: 3, event: { type: 'state', state: 'idle' } }));
    });
  };
  const synced = () => ctx.events.filter((event) => event.type === 'synced' && event.sessionId === sessionId).length;
  const before = synced();
  ctx.registry.syncing.delete(sessionId);
  const catchUp = ctx.registry.subscribe(host, sessionId);
  await waitFor(() => replays.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  finishReplay();
  await catchUp;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(calls.filter(([type]) => type === 'subscribe'), [['subscribe', 20], ['subscribe', 0]], 'one reset, no second catch-up');
  assert.equal(synced() - before, 1);
});
