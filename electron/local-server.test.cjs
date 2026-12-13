const assert = require('node:assert/strict');
const { chmod, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { LocalServer, isSupportedVersion } = require('./local-server.cjs');
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');

const fakePiSource = join(__dirname, '..', 'tests', 'fake-pi.cjs');

async function setup(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'railyard-runner-'));
  const executable = join(root, 'pi');
  const source = await readFile(fakePiSource);
  await writeFile(executable, source);
  await chmod(executable, 0o755);
  const events = [];
  const server = new LocalServer({
    executablePath: executable,
    env: { ...process.env, ...options.env },
    platform: options.platform || process.platform,
    emit: (event) => events.push(event),
  });
  return { root, executable, server, events, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function waitFor(events, predicate, timeout = 4_000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      const match = events.find(predicate);
      if (match) return resolve(match);
      if (Date.now() - start > timeout) return reject(new Error('Timed out waiting for the runner event.'));
      setTimeout(poll, 10);
    };
    poll();
  });
}

test('accepts only requests from the trusted workspace top frame', () => {
  const topFrame = { url: 'railyard://workspace/' };
  const webContents = { mainFrame: topFrame };
  const window = { webContents };
  assert.doesNotThrow(() => assertWorkspaceFrame({ sender: webContents, senderFrame: topFrame }, window));
  for (const frame of [
    { url: 'railyard://workspace/' },
    { url: 'https://workspace/' },
    { url: 'railyard://workspace/assets/app.js' },
    { url: 'railyard://workspace/?debug=1' },
  ]) {
    assert.throws(() => assertWorkspaceFrame({ sender: webContents, senderFrame: frame }, window), /not available/u);
  }
  assert.throws(() => assertWorkspaceFrame({ sender: {}, senderFrame: topFrame }, window), /not available/u);
});

test('checks supported Pi versions and rejects older releases', () => {
  assert.equal(isSupportedVersion('1.9.1'), true);
  assert.equal(isSupportedVersion('pi 1.10.0'), true);
  assert.equal(isSupportedVersion('v2.0.0'), true);
  assert.equal(isSupportedVersion('1.9.0'), false);
  assert.equal(isSupportedVersion('unknown'), false);
});

test('reports missing, unsupported, and non-native Pi setups without launching a session', async (t) => {
  const missing = new LocalServer({ executablePath: '/definitely/not/pi', platform: 'linux' });
  assert.equal((await missing.inspect()).status, 'missing');
  assert.equal((await new LocalServer({ platform: 'win32' }).inspect()).status, 'unsupported');

  const fixture = await setup({ env: { RAILYARD_FAKE_VERSION: '1.8.9' } });
  t.after(async () => { await fixture.server.close(); await fixture.cleanup(); });
  const result = await fixture.server.inspect();
  assert.equal(result.status, 'unsupported');
  assert.match(result.message, /1\.9\.1 or newer/u);
});

test('lists only the models in Pi’s configured scope', async (t) => {
  const models = [
    { id: 'alpha', name: 'Alpha', provider: 'test' },
    { id: 'beta', name: 'Beta', provider: 'test' },
    { id: 'gamma', name: 'Gamma', provider: 'test' },
  ];
  const modelEnv = { RAILYARD_FAKE_MODELS: JSON.stringify(models) };
  const scoped = await setup({ env: { ...modelEnv, RAILYARD_FAKE_SCOPED: 'gamma,alpha' } });
  t.after(async () => { await scoped.server.close(); await scoped.cleanup(); });
  const scopedRuntime = await scoped.server.inspect();
  assert.deepEqual(scopedRuntime.models.map(({ id }) => id), ['test/gamma', 'test/alpha']);

  const single = await setup({ env: { ...modelEnv, RAILYARD_FAKE_SCOPED: 'beta' } });
  t.after(async () => { await single.server.close(); await single.cleanup(); });
  const singleRuntime = await single.server.inspect();
  assert.deepEqual(singleRuntime.models.map(({ id }) => id), ['test/beta']);

  const unscoped = await setup({ env: modelEnv });
  t.after(async () => { await unscoped.server.close(); await unscoped.cleanup(); });
  const unscopedRuntime = await unscoped.server.inspect();
  assert.deepEqual(unscopedRuntime.models.map(({ id }) => id), ['test/alpha', 'test/beta', 'test/gamma']);
});

test('rejects malformed Pi RPC output with a safe setup error', async (t) => {
  const fixture = await setup({ env: { RAILYARD_FAKE_RPC: 'malformed' } });
  t.after(async () => { await fixture.server.close(); await fixture.cleanup(); });
  await assert.rejects(() => fixture.server.inspect(), /could not read Pi’s model list/u);
});

test('discovers models and thinking levels, reports credential mechanism without exposing credentials', async (t) => {
  const fixture = await setup({ env: { RAILYARD_FAKE_AUTH_TYPE: 'oauth' } });
  t.after(async () => { await fixture.server.close(); await fixture.cleanup(); });

  const runtime = await fixture.server.inspect();
  assert.equal(runtime.status, 'ready');
  assert.deepEqual(runtime.models, [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }]);
  assert.deepEqual(await fixture.server.thinkingLevels('test/test-model'), ['low', 'medium', 'high']);
  assert.deepEqual(await fixture.server.checkAuth('test/test-model'), { status: 'ready', provider: 'test', source: 'sign-in' });

  const missingAuth = new LocalServer({ executablePath: fixture.executable, env: { ...process.env, RAILYARD_FAKE_AUTH: 'not_ready' }, platform: process.platform });
  try {
    assert.deepEqual(await missingAuth.inspect(), runtime);
    assert.deepEqual(await missingAuth.checkAuth('test/test-model'), { status: 'not_ready', provider: 'test' });
  } finally { await missingAuth.close(); }

  const invalidAuth = new LocalServer({ executablePath: fixture.executable, env: { ...process.env, RAILYARD_FAKE_AUTH: 'invalid' }, platform: process.platform });
  try {
    assert.deepEqual(await invalidAuth.inspect(), runtime);
    assert.deepEqual(await invalidAuth.checkAuth('test/test-model'), { status: 'invalid', provider: 'test' });
  } finally { await invalidAuth.close(); }
});

test('keeps concurrent conversations in their selected workspaces and routes streamed output by session', async (t) => {
  const fixture = await setup();
  const firstFolder = join(fixture.root, 'first');
  const secondFolder = join(fixture.root, 'second');
  await Promise.all([mkdir(firstFolder), mkdir(secondFolder)]);
  t.after(async () => { await fixture.server.close(); await fixture.cleanup(); });
  await fixture.server.inspect();
  const modelId = 'test/test-model';
  const sessionOne = 'session-one';
  const sessionTwo = 'session-two';
  const firstProject = await fixture.server.selectProject(firstFolder);
  const secondProject = await fixture.server.selectProject(secondFolder);

  await fixture.server.startSession({ sessionId: sessionOne, projectId: firstProject.id, modelId, thinkingLevel: 'medium' });
  await fixture.server.startSession({ sessionId: sessionTwo, projectId: secondProject.id, modelId, thinkingLevel: 'low' });
  await fixture.server.prompt({ sessionId: sessionOne, turnId: 'turn-one', message: 'First task', modelId, thinkingLevel: 'medium' });
  await fixture.server.prompt({ sessionId: sessionTwo, turnId: 'turn-two', message: 'Second task', modelId, thinkingLevel: 'low' });

  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-one');
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-two');
  assert.ok(fixture.events.some((event) => event.type === 'text' && event.sessionId === sessionOne && event.turnId === 'turn-one' && event.text.includes('First task')));
  assert.ok(fixture.events.some((event) => event.type === 'text' && event.sessionId === sessionTwo && event.turnId === 'turn-two' && event.text.includes('Second task')));
  assert.equal(await readFile(join(firstFolder, 'fake-pi.txt'), 'utf8'), 'First task\n');
  assert.equal(await readFile(join(secondFolder, 'fake-pi.txt'), 'utf8'), 'Second task\n');
  await assert.rejects(() => fixture.server.startSession({ sessionId: sessionOne, projectId: secondProject.id, modelId, thinkingLevel: 'medium' }), /cannot change/u);
  await fixture.server.closeSessions();
  assert.equal(fixture.server.sessions.size, 0);
  assert.ok(fixture.server.catalog);
  assert.deepEqual(await fixture.server.thinkingLevels(modelId), ['low', 'medium', 'high']);
});

test('preserves a message queue on cancellation and validates folders, identifiers, and model settings', async (t) => {
  const fixture = await setup();
  const project = join(fixture.root, 'project');
  await mkdir(project);
  t.after(async () => { await fixture.server.close(); await fixture.cleanup(); });
  await fixture.server.inspect();
  const projectToken = await fixture.server.selectProject(project);
  const options = { sessionId: 'stoppable', projectId: projectToken.id, modelId: 'test/test-model', thinkingLevel: 'medium' };
  await assert.rejects(() => fixture.server.selectProject(join(fixture.root, 'missing')), /unavailable/u);
  await assert.rejects(() => fixture.server.startSession({ ...options, projectId: 'unknown' }), /project folder/u);
  await assert.rejects(() => fixture.server.startSession({ ...options, sessionId: '../bad' }), /identifier/u);
  await assert.rejects(() => fixture.server.startSession({ ...options, thinkingLevel: 'deep' }), /thinking level/u);
  const starting = fixture.server.startSession(options);
  assert.deepEqual(await fixture.server.stopSession(options.sessionId), { stopped: true });
  await assert.rejects(starting, /startup was stopped/u);
  assert.equal(fixture.server.sessions.has(options.sessionId), false);
  await fixture.server.startSession(options);
  assert.deepEqual(await fixture.server.stopSession(options.sessionId), { stopped: true });
  assert.deepEqual(await fixture.server.prompt({ sessionId: options.sessionId, turnId: 'turn-cancel', message: 'Hold', modelId: options.modelId, thinkingLevel: 'medium' }), { accepted: false, aborted: true });
  await fixture.server.startSession(options);
  await fixture.server.prompt({ sessionId: options.sessionId, turnId: 'turn-active', message: 'Hold', modelId: options.modelId, thinkingLevel: 'medium' });
  await waitFor(fixture.events, (event) => event.type === 'text' && event.turnId === 'turn-active');
  await fixture.server.stopSession(options.sessionId);
  const settled = await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-active');
  assert.equal(settled.aborted, true);
  await fixture.server.close();
  assert.equal(fixture.server.sessions.size, 0);
  assert.equal(fixture.server.catalog, null);
});
