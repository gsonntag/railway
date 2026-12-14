const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { makeHome, connectLocal, waitFor, daemonPid, alive, readLog } = require('../tests/relay-helpers.cjs');
const { parseRequest, turnsFromEvents, cleanSessionName } = require('./protocol.cjs');

const MODEL = 'test/test-model';
const seqs = (events, sessionId) => events.filter((event) => event.sessionId === sessionId).map((event) => event.seq);
const types = (events) => events.map((event) => event.event.type);
const settledCount = (events, sessionId) => events.filter((event) => event.sessionId === sessionId && event.event.type === 'settled').length;

async function startSession(client, fixture, sessionId, extra = {}) {
  await client.request('inspect');
  return client.request('start_session', { sessionId, cwd: fixture.project, modelId: MODEL, thinkingLevel: 'low', ...extra });
}

function assertGapFree(list) {
  list.forEach((seq, index) => assert.equal(seq, list[0] + index, `sequence numbers have no gaps: ${list.join(',')}`));
}

test('validates every request and rejects unknown types without crashing', () => {
  assert.throws(() => parseRequest('not json'), /not valid JSON/u);
  assert.throws(() => parseRequest(JSON.stringify({ id: '../x', type: 'ping' })), /invalid ID/u);
  assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'shell', command: 'ls' })), (error) => error.code === 'unknown_request' && error.requestId === 'a');
  assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'subscribe', sessionId: '../etc', afterSeq: 0 })), /sessionId/u);
  assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'subscribe', sessionId: 's1', afterSeq: -1 })), /afterSeq/u);
  assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'prompt', sessionId: 's1', turnId: 't', message: 'x'.repeat(100_001), modelId: MODEL, thinkingLevel: 'low' })), /message/u);
  assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'ping', extra: true })), /extra/u);
  assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'list_directories', path: 'a\0b' })), /path/u);
  assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'stop' })), /Missing/u);
  assert.deepEqual(parseRequest(JSON.stringify({ id: 'a', type: 'subscribe', sessionId: 's1', afterSeq: 3 })), { id: 'a', type: 'subscribe', params: { sessionId: 's1', afterSeq: 3 } });
});

test('R2.1: a client starts a session and receives text, activity and settled events with gap-free sequence numbers', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const { client, events, close } = await connectLocal(fixture, { env: { RAILYARD_FAKE_CHUNKS: '4', RAILYARD_FAKE_DELAY_MS: '200' } });
  t.after(close);

  // Unknown requests and requests before hello get error responses, not a crash.
  await assert.rejects(client.request('format_disk'), (error) => error.code === 'unknown_request');
  const started = await startSession(client, fixture, 'session-one');
  assert.equal(started.cwd, fs.realpathSync(fixture.project));
  await client.request('subscribe', { sessionId: 'session-one', afterSeq: 0 });
  assert.deepEqual(await client.request('prompt', { sessionId: 'session-one', turnId: 'turn-1', message: 'Hello relay', modelId: MODEL, thinkingLevel: 'low' }), { accepted: true });
  await waitFor(() => settledCount(events, 'session-one') === 1);
  await waitFor(() => events.at(-1)?.event.type === 'state');

  assert.deepEqual(types(events), ['turn_started', 'state', 'activity', 'text', 'text', 'text', 'text', 'settled', 'state']);
  assertGapFree(seqs(events, 'session-one'));
  assert.equal(events[0].seq, 1);
  assert.equal(events.filter((event) => event.event.type === 'text').map((event) => event.event.text).join(''), 'Fake Pi completed: Hello relay (turn 1)');
  assert.deepEqual(events.at(-1).event, { type: 'state', state: 'idle' });
  // The log on disk holds exactly the events the client saw.
  assert.deepEqual(readLog(fixture.home, 'session-one'), events.map(({ seq, event }) => ({ seq, event })));
  const meta = JSON.parse(fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'sessions', 'session-one', 'meta.json'), 'utf8'));
  assert.equal(meta.title, 'Hello relay');
  assert.equal(meta.state, 'idle');
  assert.equal(meta.lastSeq, events.at(-1).seq);
  // The relay log records lifecycle only, never the prompt or reply.
  const relayLog = fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'relay.log'), 'utf8');
  assert.doesNotMatch(relayLog, /Hello relay|Fake Pi completed/u);
});

test('H0: a failed turn\'s settled event carries Pi\'s error into the session log, never into relay.log or the console', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const secret = 'Azure OpenAI base URL is required (marker-h0-relay)';
  const { client, child, events, close } = await connectLocal(fixture, { env: { RAILYARD_FAKE_ERROR_MESSAGE: `${secret}\n\u001b[1m${'z'.repeat(600)}` } });
  t.after(close);
  let consoleText = '';
  child.stderr.on('data', (chunk) => { consoleText += chunk; });
  child.stdout.on('data', (chunk) => { consoleText += chunk; });
  await startSession(client, fixture, 'session-error');
  await client.request('subscribe', { sessionId: 'session-error', afterSeq: 0 });
  await client.request('prompt', { sessionId: 'session-error', turnId: 'turn-1', message: 'simulate provider error', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => events.at(-1)?.event.type === 'state' && settledCount(events, 'session-error') === 1);
  const settled = events.find((event) => event.event.type === 'settled').event;
  assert.equal(settled.failed, true);
  assert.equal(settled.errorMessage.length, 500);
  assert.ok(settled.errorMessage.startsWith(`${secret} zzz`));
  assert.deepEqual(events.at(-1).event, { type: 'state', state: 'failed' });
  assert.deepEqual(readLog(fixture.home, 'session-error'), events.map(({ seq, event }) => ({ seq, event })));
  const [turn] = turnsFromEvents(events.map(({ event }) => event));
  assert.equal(turn.status, 'error');
  assert.equal(turn.errorMessage, settled.errorMessage);
  // relay.log says the turn failed, and nothing of Pi's error. The connection's own output
  // (the protocol on stdout aside) carries none of it either.
  // The daemon sends the events before it writes this line, so wait for it rather than read once.
  const relayLogPath = join(fixture.home, '.railyard', 'relay', 'relay.log');
  const relayLog = await waitFor(() => { const text = fs.readFileSync(relayLogPath, 'utf8'); return /turn settled \(failed\)/u.test(text) && text; }, { message: 'relay.log never said the turn failed' });
  assert.doesNotMatch(relayLog, /marker-h0-relay|Azure|zzzz/u);
  assert.doesNotMatch(consoleText.split('\n').filter((line) => !line.startsWith('{')).join('\n'), /marker-h0-relay/u);
  // A failure without a message from Pi logs no errorMessage field.
  await client.request('prompt', { sessionId: 'session-error', turnId: 'turn-2', message: 'simulate failure', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(events, 'session-error') === 2);
  assert.equal('errorMessage' in events.filter((event) => event.event.type === 'settled')[1].event, false);
});

test('R2.2: a client that disconnects mid-turn catches up exactly from afterSeq, then receives live events', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const env = { RAILYARD_FAKE_CHUNKS: '10', RAILYARD_FAKE_DELAY_MS: '1000' };
  const first = await connectLocal(fixture, { env });
  await startSession(first.client, fixture, 'away');
  await first.client.request('subscribe', { sessionId: 'away', afterSeq: 0 });
  await first.client.request('prompt', { sessionId: 'away', turnId: 'turn-1', message: 'Long turn', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => first.events.filter((event) => event.event.type === 'text').length >= 2);
  await first.close();
  const lastSeen = first.events.at(-1).seq;

  // The turn finishes while no client is connected.
  await waitFor(() => readLog(fixture.home, 'away').some((record) => record.event.type === 'settled'));
  const second = await connectLocal(fixture, { env });
  t.after(second.close);
  const subscribed = await second.client.request('subscribe', { sessionId: 'away', afterSeq: lastSeen });
  const full = readLog(fixture.home, 'away');
  assert.equal(subscribed.replayed, full.length - lastSeen);
  assert.deepEqual(second.events.map(({ seq, event }) => ({ seq, event })), full.slice(lastSeen), 'exactly the events after N, in order');

  // Then live events, with no duplicates or gaps.
  await second.client.request('prompt', { sessionId: 'away', turnId: 'turn-2', message: 'Live turn', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(second.events, 'away') === 2);
  await waitFor(() => second.events.at(-1).event.type === 'state');
  const all = [...first.events, ...second.events].map((event) => event.seq);
  assert.deepEqual(all, [...new Set(all)], 'no duplicates');
  assertGapFree(all);
  assert.deepEqual(turnsFromEvents(readLog(fixture.home, 'away').map((record) => record.event)).map((turn) => [turn.id, turn.status, turn.text]), [
    ['turn-1', 'done', 'Fake Pi completed: Long turn (turn 1)'],
    ['turn-2', 'done', 'Fake Pi completed: Live turn (turn 2)'],
  ]);
});

test('R2.3: two clients receive the same live events, and a second prompt to a working session is rejected', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const env = { RAILYARD_FAKE_CHUNKS: '3', RAILYARD_FAKE_DELAY_MS: '600' };
  const one = await connectLocal(fixture, { env });
  const two = await connectLocal(fixture, { env });
  t.after(one.close);
  t.after(two.close);
  assert.equal(one.hello.pid, two.hello.pid, 'one daemon serves both clients');
  await startSession(one.client, fixture, 'shared');
  await one.client.request('subscribe', { sessionId: 'shared', afterSeq: 0 });
  await two.client.request('subscribe', { sessionId: 'shared', afterSeq: 0 });
  await one.client.request('prompt', { sessionId: 'shared', turnId: 'turn-a', message: 'From one', modelId: MODEL, thinkingLevel: 'low' });
  await assert.rejects(
    two.client.request('prompt', { sessionId: 'shared', turnId: 'turn-b', message: 'From two', modelId: MODEL, thinkingLevel: 'low' }),
    (error) => error.code === 'busy' && /already working/u.test(error.message),
  );
  await waitFor(() => settledCount(one.events, 'shared') === 1 && settledCount(two.events, 'shared') === 1);
  await waitFor(() => one.events.at(-1).event.type === 'state' && two.events.at(-1).event.type === 'state');
  assert.deepEqual(one.events, two.events);
  assert.equal(readLog(fixture.home, 'shared').filter((record) => record.event.type === 'turn_started').length, 1);
});

test('R2.4: killing the daemon mid-turn and starting it again marks the session interrupted', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const env = { RAILYARD_FAKE_DELAY_MS: '5000' };
  const first = await connectLocal(fixture, { env });
  await startSession(first.client, fixture, 'crashy');
  await first.client.request('prompt', { sessionId: 'crashy', turnId: 'turn-1', message: 'Interrupted work', modelId: MODEL, thinkingLevel: 'low' });
  const pid = daemonPid(fixture.home);
  process.kill(pid, 'SIGKILL');
  await waitFor(() => !alive(pid));
  await first.close();

  const second = await connectLocal(fixture, { env });
  t.after(second.close);
  assert.notEqual(second.hello.pid, pid);
  const { sessions } = await second.client.request('list_sessions');
  assert.equal(sessions.find((session) => session.id === 'crashy').state, 'interrupted');
  const log = readLog(fixture.home, 'crashy');
  assert.deepEqual(log.slice(-2).map((record) => record.event.type), ['settled', 'state']);
  assert.equal(log.at(-2).event.interrupted, true);
  assert.deepEqual(log.at(-1).event, { type: 'state', state: 'interrupted' });
  assert.equal(turnsFromEvents(log.map((record) => record.event))[0].status, 'stopped');
});

test('a stale relay.pid naming a live unrelated process does not block startup', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const relayDir = join(fixture.home, '.railyard', 'relay');
  fs.mkdirSync(relayDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(fixture.home, '.railyard'), 0o700);
  // The pid of a crashed daemon now belongs to some other live process.
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  const lock = join(relayDir, 'relay.pid');
  fs.writeFileSync(lock, `${other.pid}\n`, { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const connection = await connectLocal(fixture, { env: { RAILYARD_RELAY_START_TIMEOUT_MS: '4000' } });
  t.after(connection.close);
  assert.notEqual(connection.hello.pid, other.pid);
  assert.equal(daemonPid(fixture.home), connection.hello.pid);

  // A lock whose socket answers is a running daemon: a second start leaves it alone.
  const second = await connectLocal(fixture);
  t.after(second.close);
  assert.equal(second.hello.pid, connection.hello.pid);
});

test('R2.5: the daemon exits after its idle timeout, but not while a session is working', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const env = { RAILYARD_RELAY_IDLE_EXIT_MS: '300', RAILYARD_FAKE_DELAY_MS: '1500' };
  const idle = await connectLocal(fixture, { env });
  const idlePid = idle.hello.pid;
  await idle.close();
  await waitFor(() => !alive(idlePid), { timeout: 3_000, message: 'the idle daemon exits' });
  assert.equal(fs.existsSync(join(fixture.home, '.railyard', 'relay', 'relay.sock')), false);

  const busy = await connectLocal(fixture, { env });
  const busyPid = busy.hello.pid;
  await startSession(busy.client, fixture, 'busy');
  await busy.client.request('prompt', { sessionId: 'busy', turnId: 'turn-1', message: 'Keep working', modelId: MODEL, thinkingLevel: 'low' });
  await busy.close();
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(alive(busyPid), true, 'still running while the session works with no clients');
  await waitFor(() => readLog(fixture.home, 'busy').some((record) => record.event.type === 'settled'), { timeout: 4_000 });
  await waitFor(() => !alive(busyPid), { timeout: 3_000, message: 'exits once the work is done and the timeout passes' });
});

test('R2.6: the daemon refuses an insecure folder, keeps its socket owner-only and opens no TCP port', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const relayDir = join(fixture.home, '.railyard', 'relay');
  const connection = await connectLocal(fixture);
  assert.equal(fs.statSync(relayDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(join(relayDir, 'relay.sock')).mode & 0o777, 0o600);
  const pid = connection.hello.pid;

  // No listening TCP socket belongs to the daemon (ss on Linux, lsof on macOS).
  if (process.platform === 'linux') {
    const tcp = execFileSync('ss', ['-H', '-ltnp'], { encoding: 'utf8' });
    assert.doesNotMatch(tcp, new RegExp(`pid=${pid},`, 'u'));
    const unix = execFileSync('ss', ['-H', '-lxp'], { encoding: 'utf8' });
    assert.match(unix, new RegExp(`relay\\.sock.*pid=${pid},`, 'u'), 'the check can see the daemon’s own sockets');
  } else {
    const result = spawnSync('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
    assert.equal(result.stdout.trim(), '');
  }
  await connection.close();
  process.kill(pid, 'SIGTERM');
  await waitFor(() => !alive(pid));

  fs.chmodSync(relayDir, 0o755);
  const refused = await new Promise((resolve) => {
    const child = require('node:child_process').spawn(process.execPath, [fixture.script, 'connect'], { env: fixture.env(), stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.on('exit', (code) => resolve({ code, output }));
    child.stdin.end();
  });
  assert.equal(refused.code, 1);
  assert.equal(JSON.parse(refused.output).code, 'insecure_folder');
  const daemon = spawnSync(process.execPath, [fixture.script, 'daemon'], { env: fixture.env(), encoding: 'utf8', timeout: 5_000 });
  assert.notEqual(daemon.status, 0, 'the daemon itself refuses to start');
  assert.match(daemon.stderr, /can be accessed by other users/u);
  assert.equal(fs.existsSync(join(relayDir, 'relay.sock')), false);
});

test('hello with an incompatible protocol is rejected with both versions named', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const env = { RAILYARD_FAKE_DELAY_MS: '2000' };
  const busy = await connectLocal(fixture, { env });
  t.after(busy.close);
  await startSession(busy.client, fixture, 'keep-busy');
  await busy.client.request('prompt', { sessionId: 'keep-busy', turnId: 'turn-1', message: 'Stay busy', modelId: MODEL, thinkingLevel: 'low' });
  const other = await connectLocal(fixture, { env, hello: false });
  t.after(other.close);
  await assert.rejects(other.client.request('inspect'), (error) => error.code === 'hello_required');
  await assert.rejects(other.client.request('hello', { protocol: 99 }), (error) => {
    assert.equal(error.code, 'incompatible_protocol');
    assert.equal(error.restarting, false, 'a busy relay is not stopped');
    assert.match(error.message, /protocol 99/u);
    assert.match(error.message, new RegExp(`relay ${fixture.bundle.version.replace(/\./gu, '\\.')} uses protocol 1`, 'u'));
    return true;
  });
  assert.equal(alive(busy.hello.pid), true);
});

test('lists folder names only, starting at the home folder', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  fs.mkdirSync(join(fixture.home, 'code', 'alpha'), { recursive: true });
  fs.writeFileSync(join(fixture.home, 'notes.txt'), 'secret');
  const { client, close } = await connectLocal(fixture);
  t.after(close);
  const home = await client.request('list_directories', {});
  assert.equal(home.path, fs.realpathSync(fixture.home));
  assert.deepEqual(home.entries.filter((name) => !name.startsWith('.')), ['code', 'project']);
  const code = await client.request('list_directories', { path: '~/code' });
  assert.deepEqual(code.entries, ['alpha']);
  await assert.rejects(client.request('list_directories', { path: join(fixture.home, 'notes.txt') }), /unavailable/u);
  await assert.rejects(client.request('start_session', { sessionId: 'nofolder', cwd: '/definitely/missing', modelId: MODEL, thinkingLevel: 'low' }), /unavailable/u);
});

test('an idle session’s Pi is stopped and resumed with the same --session-id on the next prompt', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const argsLog = join(fixture.root, 'pi-args.log');
  const { client, events, close } = await connectLocal(fixture, { env: { RAILYARD_RELAY_PI_IDLE_MS: '200', RAILYARD_FAKE_ARGS_LOG: argsLog } });
  t.after(close);
  await startSession(client, fixture, 'sleepy');
  await client.request('subscribe', { sessionId: 'sleepy', afterSeq: 0 });
  await client.request('prompt', { sessionId: 'sleepy', turnId: 'turn-1', message: 'First', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(events, 'sleepy') === 1);
  const starts = () => fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.args?.includes('--session-id'));
  const firstWorker = starts()[0].pid;
  await waitFor(() => !alive(firstWorker), { message: 'the idle Pi process is stopped' });
  assert.equal(events.some((event) => event.event.type === 'exit'), false, 'an idle stop is not logged as a failure');
  await client.request('prompt', { sessionId: 'sleepy', turnId: 'turn-2', message: 'Second', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(events, 'sleepy') === 2);
  assert.deepEqual(starts().map((entry) => entry.args[entry.args.indexOf('--session-id') + 1]), ['sleepy', 'sleepy']);
  assert.equal(starts()[1].cwd, fs.realpathSync(fixture.project));
});

test('a crashing daemon kills its Pi processes before it exits', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const trigger = join(fixture.root, 'crash-now');
  const preload = join(fixture.root, 'crash.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
setInterval(() => { if (fs.existsSync(${JSON.stringify(trigger)})) throw new Error('test crash'); }, 50).unref();\n`);
  const piLog = join(fixture.root, 'pi-args.log');
  const env = { RAILYARD_FAKE_DELAY_MS: '20000', RAILYARD_FAKE_ARGS_LOG: piLog };
  fs.mkdirSync(join(fixture.home, '.railyard', 'relay'), { recursive: true, mode: 0o700 });
  fs.chmodSync(join(fixture.home, '.railyard'), 0o700);
  const daemon = spawn(process.execPath, ['--require', preload, fixture.script, 'daemon'], { env: fixture.env(env), stdio: 'ignore', detached: true });
  fixture.track(daemon.pid);
  await waitFor(() => fs.existsSync(join(fixture.home, '.railyard', 'relay', 'relay.sock')));
  const connection = await connectLocal(fixture, { env });
  t.after(connection.close);
  assert.equal(connection.hello.pid, daemon.pid);
  await startSession(connection.client, fixture, 'crash-pi');
  await connection.client.request('prompt', { sessionId: 'crash-pi', turnId: 'turn-1', message: 'Long work', modelId: MODEL, thinkingLevel: 'low' });
  const piPids = () => fs.readFileSync(piLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((record) => Array.isArray(record.args) && record.args[0] !== '--version').map((record) => record.pid);
  const running = piPids().filter(alive);
  assert.ok(running.length >= 1, 'a Pi worker is running');
  for (const pid of running) fixture.track(pid);

  fs.writeFileSync(trigger, '');
  await waitFor(() => !alive(daemon.pid), { message: 'the daemon exits' });
  await waitFor(() => running.every((pid) => !alive(pid)), { timeout: 2_000, message: 'Pi processes are killed with the daemon' });
});

test('a subscribe stays pending while its replay is still arriving', async () => {
  const { RelayClient } = require('./client.cjs');
  const { PassThrough } = require('node:stream');
  const input = new PassThrough();
  const output = new PassThrough();
  const client = new RelayClient(input, output);
  const requests = [];
  output.on('data', (chunk) => requests.push(...chunk.toString().trim().split('\n').map((line) => JSON.parse(line))));
  // A long replay over a slow link: more than the timeout in total, but never silent for that long.
  const subscribed = client.request('subscribe', { sessionId: 'slow', afterSeq: 0 }, 300);
  for (let seq = 1; seq <= 8; seq++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    input.write(`${JSON.stringify({ type: 'event', sessionId: 'slow', seq, event: { type: 'text', turnId: 't1', text: 'x' } })}\n`);
  }
  input.write(`${JSON.stringify({ type: 'response', id: requests[0].id, ok: true, data: { lastSeq: 8, replayed: 8 } })}\n`);
  assert.deepEqual(await subscribed, { lastSeq: 8, replayed: 8 });
  // Silence still times out. (The client's timers do not hold the process open.)
  const keepAlive = setInterval(() => {}, 50);
  try {
    await assert.rejects(client.request('subscribe', { sessionId: 'slow', afterSeq: 8 }, 200), (error) => error.code === 'timeout');
  } finally { clearInterval(keepAlive); }
});

test('daemons starting together against a stale lock leave exactly one running', async () => {
  const main = join(__dirname, 'main.cjs');
  const counts = [];
  for (let trial = 0; trial < 25; trial++) {
    const home = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-lockrace-'));
    try {
      const dir = join(home, '.railyard', 'relay');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(join(home, '.railyard'), 0o700);
      const lock = join(dir, 'relay.pid');
      fs.writeFileSync(lock, '999999\n');
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(lock, old, old);
      const env = { PATH: process.env.PATH, HOME: home, RAILYARD_RELAY_IDLE_EXIT_MS: '10000' };
      const daemons = [0, 1, 2, 3].map(() => spawn(process.execPath, [main, 'daemon'], { env, stdio: 'ignore' }));
      // Losers exit on their own; under load that can take a while, so wait for them (two
      // winners both keep running, so a real double start still shows).
      const running = () => daemons.filter((child) => child.exitCode === null && child.signalCode === null).length;
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      for (let waited = 0; running() > 1 && waited < 5_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
      counts.push(running());
      for (const child of daemons) try { child.kill('SIGKILL'); } catch {}
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  assert.deepEqual(counts, counts.map(() => 1), `daemons alive per trial: ${counts.join(',')}`);
});

test('a takeover never deletes a lock another daemon created after the check', async (t) => {
  const { RelayDaemon } = require('./daemon.cjs');
  const home = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-takeover-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const daemon = new RelayDaemon({ home, onExit: () => {} });
  fs.mkdirSync(daemon.paths.dir, { recursive: true, mode: 0o700 });
  const lock = daemon.paths.lock;
  fs.writeFileSync(lock, '999999\n');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  // Another daemon (a live process) replaces the stale lock while this one waits for the
  // takeover file: the second look at relay.pid finds nothing, then the rival's lock appears.
  const rival = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => rival.kill('SIGKILL'));
  const realStat = fs.statSync;
  let raced = false;
  t.after(() => { fs.statSync = realStat; });
  fs.statSync = function patched(path, ...rest) {
    if (path === lock && !raced && fs.existsSync(daemon.takeoverPath)) {
      raced = true;
      fs.rmSync(lock, { force: true });
      const error = Object.assign(new Error('gone'), { code: 'ENOENT' });
      fs.writeFileSync(lock, `${rival.pid}\n`);
      throw error;
    }
    return realStat.call(fs, path, ...rest);
  };
  await new Promise((resolve) => setImmediate(resolve));
  const won = await daemon.acquireLock();
  fs.statSync = realStat;
  assert.equal(raced, true);
  assert.equal(won, false, 'the rival holds the lock');
  assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(rival.pid));
});

test('J: rename_session is validated: a session ID and a name that is not empty once cleaned', () => {
  const request = (params) => JSON.stringify({ id: 'a', type: 'rename_session', ...params });
  assert.deepEqual(parseRequest(request({ sessionId: 's1', name: 'Release notes' })).params, { sessionId: 's1', name: 'Release notes' });
  assert.throws(() => parseRequest(request({ sessionId: 's1' })), /Missing rename_session parameter: name/u);
  assert.throws(() => parseRequest(request({ sessionId: '../x', name: 'n' })), /sessionId/u);
  for (const name of ['', '  ', '\n\u0007', 7, 'x'.repeat(10_001)]) assert.throws(() => parseRequest(request({ sessionId: 's1', name })), /name/u);
  assert.throws(() => parseRequest(request({ sessionId: 's1', name: 'n', title: 'x' })), /title/u);
  assert.equal(cleanSessionName(' A\r\nB‮\tC '), 'A B C');
  assert.equal(cleanSessionName(`${'x'.repeat(199)}😀`), 'x'.repeat(199), 'never half an emoji');
});

// Fake Pi's stand-in for its session file (RAILYARD_FAKE_SESSION_FILES=1): the session_info names, in order.
const piNames = (home, sessionId) => {
  try {
    return fs.readFileSync(join(home, '.pi', 'agent', 'sessions', 'railyard-fake', `${sessionId}.jsonl`), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((entry) => entry.type === 'session_info').map((entry) => entry.name);
  } catch { return []; }
};

test('J: rename_session names a draft, keeps the name through its first message, tells every client and Pi, and reaches a stopped Pi when it starts again', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const argsLog = join(fixture.root, 'pi-args.log');
  const env = { RAILYARD_RELAY_PI_IDLE_MS: '300', RAILYARD_FAKE_ARGS_LOG: argsLog, RAILYARD_FAKE_SESSION_FILES: '1' };
  const one = await connectLocal(fixture, { env });
  const two = await connectLocal(fixture, { env });
  t.after(one.close);
  t.after(two.close);
  assert.ok(one.hello.features.includes('rename_session'));
  await assert.rejects(one.client.request('rename_session', { sessionId: 'nowhere', name: 'x' }), (error) => error.code === 'unknown_session');
  await startSession(one.client, fixture, 'named');
  await one.client.request('subscribe', { sessionId: 'named', afterSeq: 0 });
  await two.client.request('subscribe', { sessionId: 'named', afterSeq: 0 });
  // A draft named before its first message.
  assert.deepEqual(await one.client.request('rename_session', { sessionId: 'named', name: '  Release\nnotes ' }), { title: 'Release notes' });
  await waitFor(() => two.events.some((event) => event.event.type === 'renamed'));
  const renamed = two.events.find((event) => event.event.type === 'renamed').event;
  assert.equal(renamed.title, 'Release notes');
  await one.client.request('prompt', { sessionId: 'named', turnId: 'turn-1', message: 'First message', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(one.events, 'named') === 1);
  const meta = () => JSON.parse(fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'sessions', 'named', 'meta.json'), 'utf8'));
  assert.equal(meta().title, 'Release notes', 'the first message does not replace a manual name');
  assert.equal(meta().titleSource, 'manual');
  const names = () => fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.sessionName).map((entry) => entry.sessionName);
  assert.deepEqual(names(), ['Release notes'], 'Pi got the manual name, never the first message');
  assert.deepEqual(piNames(fixture.home, 'named'), ['Release notes'], 'Pi wrote it to its session file');
  const subscribed = await two.client.request('subscribe', { sessionId: 'named', afterSeq: 0 });
  assert.equal(subscribed.title, 'Release notes');
  assert.equal(subscribed.titleSource, 'manual');
  assert.equal((await one.client.request('list_sessions')).sessions.find((entry) => entry.id === 'named').title, 'Release notes');

  // Pi stops when idle; a rename meanwhile reaches Pi the next time it starts for the session.
  const worker = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((entry) => entry.args?.includes('--session-id')).pid;
  await waitFor(() => !alive(worker), { message: 'the idle Pi process is stopped' });
  await one.client.request('rename_session', { sessionId: 'named', name: 'Renamed while Pi slept' });
  assert.deepEqual(piNames(fixture.home, 'named'), ['Release notes']);
  await one.client.request('prompt', { sessionId: 'named', turnId: 'turn-2', message: 'Second message', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(one.events, 'named') === 2);
  assert.deepEqual(piNames(fixture.home, 'named'), ['Release notes', 'Renamed while Pi slept']);
  assert.equal(meta().title, 'Renamed while Pi slept');
  assert.deepEqual(one.events.filter((event) => event.event.type === 'renamed').map((event) => event.event.title), ['Release notes', 'Renamed while Pi slept']);
  await waitFor(() => one.events.at(-1).event.type === 'state' && two.events.at(-1).seq === one.events.at(-1).seq);
  // The second client saw the same events (its second subscribe replayed some twice).
  assert.deepEqual([...new Map(two.events.map((event) => [event.seq, event])).values()], one.events);
  // relay.log says a session was renamed, never what to.
  const relayLog = fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'relay.log'), 'utf8');
  assert.match(relayLog, /session named renamed/u);
  assert.doesNotMatch(relayLog, /Release notes|while Pi slept/u);
});

test('K2: session_command is validated: a command from a fixed set and only that command\'s arguments', () => {
  const request = (params) => JSON.stringify({ id: 'a', type: 'session_command', ...params });
  assert.deepEqual(parseRequest(request({ sessionId: 's1', command: 'compact', instructions: 'Focus' })).params, { sessionId: 's1', command: 'compact', instructions: 'Focus' });
  assert.deepEqual(parseRequest(request({ sessionId: 's1', command: 'model', modelId: MODEL })).params, { sessionId: 's1', command: 'model', modelId: MODEL });
  assert.deepEqual(parseRequest(request({ sessionId: 's1', command: 'thinking', level: 'high' })).params, { sessionId: 's1', command: 'thinking', level: 'high' });
  for (const command of ['stats', 'export', 'copy', 'compact']) assert.equal(parseRequest(request({ sessionId: 's1', command })).params.command, command);
  assert.throws(() => parseRequest(request({ sessionId: 's1' })), /Missing session_command parameter: command/u);
  for (const params of [
    { sessionId: 's1', command: 'bash' }, { sessionId: 's1', command: 'prompt' }, { sessionId: '../x', command: 'stats' },
    { sessionId: 's1', command: 'compact', instructions: 'x'.repeat(10_001) }, { sessionId: 's1', command: 'compact', instructions: 'a\0b' },
    { sessionId: 's1', command: 'model' }, { sessionId: 's1', command: 'model', modelId: 'nope' }, { sessionId: 's1', command: 'thinking', level: 'turbo' },
    { sessionId: 's1', command: 'thinking' }, { sessionId: 's1', command: 'stats', modelId: MODEL }, { sessionId: 's1', command: 'compact', level: 'low' },
    { sessionId: 's1', command: 'export', outputPath: '/tmp/x.html' }, { sessionId: 's1', command: 'export', path: '/tmp/x.html' },
  ]) assert.throws(() => parseRequest(request(params)), /session_command/u, JSON.stringify(params));
});

test('K2: session_command runs the app\'s slash commands through Pi; an export lands in the session folder; relay.log has only the command name', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const argsLog = join(fixture.root, 'pi-args.log');
  const models = JSON.stringify([{ id: 'test-model', name: 'Test Model', provider: 'test' }, { id: 'other-model', name: 'Other Model', provider: 'test' }]);
  const env = { RAILYARD_FAKE_ARGS_LOG: argsLog, RAILYARD_FAKE_LOG_REQUESTS: '1', RAILYARD_FAKE_MODELS: models, RAILYARD_RELAY_PI_IDLE_MS: '300' };
  const { client, events, hello, close } = await connectLocal(fixture, { env });
  t.after(close);
  assert.ok(hello.features.includes('session_commands'));
  await assert.rejects(client.request('session_command', { sessionId: 'nowhere', command: 'stats' }), (error) => error.code === 'unknown_session');
  await startSession(client, fixture, 'slash');
  await client.request('subscribe', { sessionId: 'slash', afterSeq: 0 });
  await client.request('prompt', { sessionId: 'slash', turnId: 'turn-1', message: 'Secret prompt text', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(events, 'slash') === 1);
  const requests = () => fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.request).map((entry) => entry.request);
  const before = requests().length;
  const compacted = await client.request('session_command', { sessionId: 'slash', command: 'compact', instructions: 'Secret instructions' });
  assert.ok(compacted.tokensBefore > 0 && typeof compacted.estimatedTokensAfter === 'number');
  assert.deepEqual(await client.request('session_command', { sessionId: 'slash', command: 'model', modelId: 'test/other-model' }), { applied: true, modelId: 'test/other-model' });
  assert.deepEqual(await client.request('session_command', { sessionId: 'slash', command: 'thinking', level: 'high' }), { applied: true, level: 'high' });
  const stats = await client.request('session_command', { sessionId: 'slash', command: 'stats' });
  assert.ok(stats.tokens.total > 0);
  assert.deepEqual(await client.request('session_command', { sessionId: 'slash', command: 'copy' }), { text: 'Fake Pi completed: Secret prompt text (turn 1)' });
  const exported = await client.request('session_command', { sessionId: 'slash', command: 'export' });
  assert.equal(fs.realpathSync(join(exported.path, '..')), fs.realpathSync(fixture.project), 'in the session folder');
  assert.match(exported.path, /\/pi-session-[0-9TZ-]+\.html$/u);
  assert.ok(fs.existsSync(exported.path));
  const second = await client.request('session_command', { sessionId: 'slash', command: 'export' });
  assert.notEqual(second.path, exported.path, 'a second export does not overwrite the first');
  assert.deepEqual(requests().slice(before).map(({ type }) => type),
    ['compact', 'set_model', 'get_available_thinking_levels', 'set_thinking_level', 'get_session_stats', 'get_last_assistant_text', 'export_html', 'export_html']);
  // Nothing was logged as a turn, and relay.log names only the commands.
  assert.equal(settledCount(events, 'slash'), 1);
  assert.equal(events.filter((event) => event.event.type === 'turn_started').length, 1);
  const relayLog = fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'relay.log'), 'utf8');
  assert.match(relayLog, /session slash command compact/u);
  assert.doesNotMatch(relayLog, /Secret|other-model|pi-session-/u);

  // Pi stopped while idle: a model change waits for the next prompt; a stats request starts Pi again.
  const worker = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).find((entry) => entry.args?.includes('--session-id')).pid;
  await waitFor(() => !alive(worker), { message: 'the idle Pi process is stopped' });
  assert.deepEqual(await client.request('session_command', { sessionId: 'slash', command: 'model', modelId: 'test/other-model' }), { applied: false });
  assert.ok((await client.request('session_command', { sessionId: 'slash', command: 'stats' })).tokens);
});

// Stops the session's Pi through the idle timer and waits for it to exit.
async function stopIdlePi(argsLog) {
  const workers = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.args?.includes('--session-id'));
  for (const { pid } of workers) await waitFor(() => !alive(pid), { message: 'the idle Pi process is stopped' });
}

test('K2: a slash command and a prompt that both start a stopped Pi share one start', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const argsLog = join(fixture.root, 'pi-args.log');
  const { client, events, close } = await connectLocal(fixture, { env: { RAILYARD_FAKE_ARGS_LOG: argsLog, RAILYARD_RELAY_PI_IDLE_MS: '300' } });
  t.after(close);
  await startSession(client, fixture, 'shared');
  await client.request('subscribe', { sessionId: 'shared', afterSeq: 0 });
  await client.request('prompt', { sessionId: 'shared', turnId: 'turn-0', message: 'First', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(events, 'shared') === 1);
  await stopIdlePi(argsLog);
  const [stats, prompted] = await Promise.allSettled([
    client.request('session_command', { sessionId: 'shared', command: 'stats' }),
    client.request('prompt', { sessionId: 'shared', turnId: 'turn-1', message: 'Hello', modelId: MODEL, thinkingLevel: 'low' }),
  ]);
  assert.equal(stats.status, 'fulfilled', stats.reason?.message);
  assert.equal(prompted.status, 'fulfilled', prompted.reason?.message);
  assert.equal(prompted.value.accepted, true);
  await waitFor(() => settledCount(events, 'shared') === 2);
  await stopIdlePi(argsLog);
  // The same the other way round, and with start_session.
  const results = await Promise.allSettled([
    client.request('prompt', { sessionId: 'shared', turnId: 'turn-2', message: 'Again', modelId: MODEL, thinkingLevel: 'low' }),
    client.request('session_command', { sessionId: 'shared', command: 'copy' }),
    client.request('start_session', { sessionId: 'shared', cwd: fixture.project, modelId: MODEL, thinkingLevel: 'low' }),
  ]);
  for (const result of results) assert.equal(result.status, 'fulfilled', result.reason?.message);
  await waitFor(() => settledCount(events, 'shared') === 3);
});

test('K2: /compact claims the session before it starts a stopped Pi, so a prompt meanwhile is told Pi is busy', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const argsLog = join(fixture.root, 'pi-args.log');
  const { client, events, close } = await connectLocal(fixture, { env: { RAILYARD_FAKE_ARGS_LOG: argsLog, RAILYARD_RELAY_PI_IDLE_MS: '300' } });
  t.after(close);
  await startSession(client, fixture, 'claim');
  await client.request('subscribe', { sessionId: 'claim', afterSeq: 0 });
  await client.request('prompt', { sessionId: 'claim', turnId: 'turn-1', message: 'First', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(events, 'claim') === 1);
  await stopIdlePi(argsLog);
  const [compacted, prompted] = await Promise.allSettled([
    client.request('session_command', { sessionId: 'claim', command: 'compact' }),
    client.request('prompt', { sessionId: 'claim', turnId: 'turn-2', message: 'During compact', modelId: MODEL, thinkingLevel: 'low' }),
  ]);
  // The fake Pi that just started has nothing to compact; what matters is who held the session.
  assert.ok(compacted.status === 'fulfilled' || /could not compact/u.test(compacted.reason.message), compacted.reason?.message);
  assert.equal(prompted.status, 'rejected', 'the prompt did not run alongside /compact');
  assert.equal(prompted.reason.code, 'busy', prompted.reason.message);
  // The claim is released once /compact is done: the next prompt runs.
  assert.equal((await client.request('prompt', { sessionId: 'claim', turnId: 'turn-3', message: 'After compact', modelId: MODEL, thinkingLevel: 'low' })).accepted, true);
  await waitFor(() => settledCount(events, 'claim') === 2);
});

test('K3: list_commands and set_extensions are validated', () => {
  const request = (type, params) => JSON.stringify({ id: 'r1', type, ...params });
  assert.equal(parseRequest(request('list_commands', { sessionId: 's1' })).params.sessionId, 's1');
  assert.equal(parseRequest(request('set_extensions', { enabled: true })).params.enabled, true);
  for (const [type, params] of [
    ['list_commands', {}], ['list_commands', { sessionId: '../x' }], ['list_commands', { sessionId: 's1', path: '/tmp' }],
    ['set_extensions', {}], ['set_extensions', { enabled: 'yes' }], ['set_extensions', { enabled: true, path: '/x' }],
  ]) assert.throws(() => parseRequest(request(type, params)), /list_commands|set_extensions|sessionId|enabled|path/u, JSON.stringify([type, params]));
});

test('K3: a remote session offers Pi\'s templates and skills; extensions load only after set_extensions, which restarts idle Pi', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const agent = join(fixture.home, '.pi', 'agent');
  fs.mkdirSync(join(agent, 'prompts'), { recursive: true });
  fs.mkdirSync(join(agent, 'skills', 'fixture-skill'), { recursive: true });
  fs.mkdirSync(join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(join(agent, 'prompts', 'fixture-review.md'), '---\ndescription: Review the fixture\n---\nReview $@\n');
  fs.writeFileSync(join(agent, 'skills', 'fixture-skill', 'SKILL.md'), '---\nname: fixture-skill\ndescription: A fixture skill\n---\nBody\n');
  fs.writeFileSync(join(agent, 'extensions', 'fixture-hello.js'), 'export default function () {}\n');
  fs.mkdirSync(join(fixture.project, '.pi', 'prompts'), { recursive: true });
  fs.writeFileSync(join(fixture.project, '.pi', 'prompts', 'project-fix.md'), 'Fix it\n');
  const argsLog = join(fixture.root, 'pi-args.log');
  const { client, events, hello, close } = await connectLocal(fixture, { env: { RAILYARD_FAKE_ARGS_LOG: argsLog } });
  t.after(close);
  assert.ok(hello.features.includes('pi_commands'));
  const list = async (sessionId) => (await client.request('list_commands', { sessionId })).commands.map(({ name, source, needsApproval }) => `${source}:${name}${needsApproval ? ':needs-approval' : ''}`).sort();

  assert.deepEqual(await list('k3'), []);
  await startSession(client, fixture, 'k3');
  assert.deepEqual(await list('k3'), ['prompt:fixture-review', 'prompt:project-fix:needs-approval', 'skill:skill:fixture-skill']);
  assert.equal((await client.request('inspect')).models.some(({ id }) => id === 'ext/ext-model'), false);

  assert.deepEqual(await client.request('set_extensions', { enabled: true }), { extensions: true, changed: true });
  assert.deepEqual(await list('k3'), [], 'the idle Pi stopped');
  assert.ok((await client.request('inspect')).models.some(({ id }) => id === 'ext/ext-model'));
  await startSession(client, fixture, 'k3');
  assert.deepEqual(await list('k3'), ['extension:fixture-hello', 'prompt:fixture-review', 'prompt:project-fix:needs-approval', 'skill:skill:fixture-skill']);
  const worker = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.args?.includes('--session-id')).at(-1);
  assert.equal(worker.args.includes('--no-extensions'), false);
  assert.ok(!worker.args.includes('--no-skills') && !worker.args.includes('--no-prompt-templates') && worker.args.includes('--no-mcp'));

  // An extension command settles at once, with no turn of its own from Pi.
  await client.request('subscribe', { sessionId: 'k3', afterSeq: 0 });
  await client.request('prompt', { sessionId: 'k3', turnId: 'turn-1', message: '/fixture-hello world', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => settledCount(events, 'k3') === 1);
  assert.deepEqual(await client.request('set_extensions', { enabled: true }), { extensions: true, changed: false });
  const relayLog = fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'relay.log'), 'utf8');
  assert.match(relayLog, /Pi extensions on/u);
  assert.doesNotMatch(relayLog, /fixture-hello|fixture-review/u);
});
