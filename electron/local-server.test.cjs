const assert = require('node:assert/strict');
const { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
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

async function readLog(path) {
  try { return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch { return []; }
}

const valueAfter = (args, flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

test('saves session workers in Pi’s session store and keeps the catalog ephemeral', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'railyard-args-'));
  const log = join(root, 'args.log');
  const fixture = await setup({ env: { RAILYARD_FAKE_ARGS_LOG: log } });
  const project = join(fixture.root, 'project');
  await mkdir(project);
  t.after(async () => { await fixture.server.close(); await fixture.cleanup(); await rm(root, { recursive: true, force: true }); });
  await fixture.server.inspect();
  const sessionId = '6f1c2d3e-0000-4000-8000-000000000001';
  const modelId = 'test/test-model';
  const { id: projectId } = await fixture.server.selectProject(project);
  await fixture.server.startSession({ sessionId, projectId, modelId, thinkingLevel: 'low' });
  await fixture.server.prompt({ sessionId, turnId: 'turn-1', message: 'Fix the greeting\nin the header', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  await fixture.server.prompt({ sessionId, turnId: 'turn-2', message: 'Another thing', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-2');

  const starts = (await readLog(log)).filter((entry) => entry.args?.includes('--mode'));
  const [catalog, worker] = starts;
  assert.equal(starts.length, 2);
  assert.ok(catalog.args.includes('--no-session'));
  assert.ok(!catalog.args.includes('--session-id'));
  assert.equal(valueAfter(worker.args, '--session-id'), sessionId);
  assert.ok(!worker.args.includes('--no-session'));
  assert.equal(worker.cwd, await realpath(project));
  // K3: session workers load Pi's prompt templates and skills; the catalog never does. Extensions
  // and MCP stay off for both unless the host's setting turns extensions on.
  for (const flag of ['--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates']) assert.ok(catalog.args.includes(flag), flag);
  for (const flag of ['--no-extensions', '--no-mcp']) assert.ok(worker.args.includes(flag), flag);
  for (const flag of ['--no-skills', '--no-prompt-templates']) assert.ok(!worker.args.includes(flag), flag);
  for (const args of [catalog.args, worker.args]) {
    assert.equal(valueAfter(args, '--tools'), 'read,bash,edit,write,grep,find,ls');
    assert.equal(valueAfter(args, '--mode'), 'rpc');
  }
  const names = (await readLog(log)).filter((entry) => entry.sessionName).map((entry) => entry.sessionName);
  assert.deepEqual(names, ['Fix the greeting'], 'the session is named once, after its first accepted prompt');
});

test('a new server reopens the same Pi session for the same ID and folder', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'railyard-resume-'));
  const log = join(root, 'args.log');
  const project = join(root, 'project');
  await mkdir(project);
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = 'resume-me-1';
  const modelId = 'test/test-model';
  for (const message of ['First message', 'Follow-up']) {
    const fixture = await setup({ env: { RAILYARD_FAKE_ARGS_LOG: log } });
    try {
      await fixture.server.inspect();
      const { id: projectId } = await fixture.server.selectProject(project);
      await fixture.server.startSession({ sessionId, projectId, modelId, thinkingLevel: 'low' });
      await fixture.server.prompt({ sessionId, turnId: `turn-${message.length}`, message, modelId, thinkingLevel: 'low' });
      await waitFor(fixture.events, (event) => event.type === 'settled');
    } finally { await fixture.server.close(); await fixture.cleanup(); }
  }
  const workers = (await readLog(log)).filter((entry) => entry.args?.includes('--session-id'));
  assert.equal(workers.length, 2);
  assert.deepEqual(workers.map((entry) => valueAfter(entry.args, '--session-id')), [sessionId, sessionId]);
  assert.deepEqual(workers.map((entry) => entry.cwd), [await realpath(project), await realpath(project)]);
});

const { SessionStore } = require('./session-store.cjs');
const { createLocalHandlers } = require('./ipc-handlers.cjs');

async function recorded(t, env = {}) {
  const fixture = await setup({ env });
  const project = join(fixture.root, 'project');
  await mkdir(project);
  const dir = join(fixture.root, 'user-data', 'sessions');
  const store = new SessionStore({ dir });
  store.load();
  const server = new LocalServer({ executablePath: fixture.executable, env: { ...process.env, ...env }, platform: process.platform, store, emit: (event) => fixture.events.push(event) });
  await fixture.server.close();
  t.after(async () => { await server.close(); await fixture.cleanup(); });
  await server.inspect();
  const handlers = createLocalHandlers({ server, store, chooseFolder: async () => project });
  const { id: projectId } = await handlers['local:choose-project']();
  return { ...fixture, server, store, dir, project, projectId, handlers };
}

const modelId = 'test/test-model';
const readJsonFile = async (path) => JSON.parse(await readFile(path, 'utf8'));

test('the bridge exposes no path-taking method and resumes only sessions in the cache', async (t) => {
  const log = join(tmpdir(), `railyard-bridge-${process.pid}.log`);
  t.after(() => rm(log, { force: true }));
  const fixture = await recorded(t, { RAILYARD_FAKE_ARGS_LOG: log });
  const { handlers } = fixture;
  assert.deepEqual(Object.keys(handlers).sort(), [
    'local:archive-session', 'local:check-auth', 'local:choose-project', 'local:inspect', 'local:list-commands', 'local:list-sessions', 'local:load-session',
    'local:project-from-session', 'local:prompt', 'local:rename-session', 'local:run-command', 'local:start-session', 'local:stop-session', 'local:thinking-levels', 'local:unarchive-session',
  ]);
  const workers = async () => (await readLog(log)).filter((entry) => entry.args?.includes('--session-id')).length;
  // A folder named by the renderer is ignored: without a projectId only a cached ID can start.
  await assert.rejects(() => handlers['local:start-session']({ sessionId: 'not-saved', cwd: fixture.project, modelId, thinkingLevel: 'low' }), /Choose a project folder/u);
  await assert.rejects(() => handlers['local:load-session']('../x'), /identifier/u);
  await assert.rejects(() => handlers['local:load-session']('not-saved'), /not saved/u);
  assert.equal(await workers(), 0);

  await handlers['local:start-session']({ sessionId: 'saved-1', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'saved-1', turnId: 'turn-1', message: 'Hello', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled');
  await fixture.server.closeSessions();
  await handlers['local:start-session']({ sessionId: 'saved-1', modelId, thinkingLevel: 'low' });
  assert.equal(await workers(), 2);
  await fixture.server.closeSessions();

  // A saved session whose folder is gone does not start Pi.
  fixture.store.createSession({ id: 'moved-1', title: 'Moved', cwd: join(fixture.root, 'gone'), modelId, effort: 'low' });
  await assert.rejects(() => handlers['local:start-session']({ sessionId: 'moved-1', modelId, thinkingLevel: 'low' }),
    (error) => error.message === 'That project folder is unavailable. Choose it again and retry.');
  // A saved session cannot be bound to a different folder.
  const other = join(fixture.root, 'other');
  await mkdir(other);
  const { id: otherId } = await fixture.server.selectProject(other);
  await assert.rejects(() => handlers['local:start-session']({ sessionId: 'saved-1', projectId: otherId, modelId, thinkingLevel: 'low' }), /cannot change/u);
  assert.equal(await workers(), 2);
});

test('a settled prompt leaves an idle session with one done turn holding the streamed text', async (t) => {
  const fixture = await recorded(t);
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'session-1', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'session-1', turnId: 'turn-1', message: 'Fix the greeting in the header of the landing page\nand more', modelId, thinkingLevel: 'low', delivery: 'next' });
  assert.equal(fixture.store.get('session-1').state, 'working');
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  const [entry] = await handlers['local:list-sessions']();
  assert.equal(entry.id, 'session-1');
  assert.equal(entry.state, 'idle');
  assert.equal(entry.title, 'Fix the greeting in the header of the landing'.slice(0, 44));
  assert.equal(entry.cwd, await realpath(fixture.project));
  assert.equal(entry.modelId, modelId);
  assert.equal(entry.effort, 'low');
  const { turns } = await handlers['local:load-session']('session-1');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].status, 'done');
  assert.equal(turns[0].text, 'Fake Pi completed: Fix the greeting in the header of the landing page\nand more (turn 1)');
  assert.equal(turns[0].activity, 'Using write');
  assert.equal(turns[0].modelName, 'Test Model');
  assert.equal(turns[0].delivery, 'next');
  assert.ok(turns[0].startedAt && turns[0].settledAt);
  // The files on disk say the same.
  assert.equal((await readJsonFile(join(fixture.dir, 'index.json'))).sessions[0].state, 'idle');
  assert.equal((await readJsonFile(join(fixture.dir, 'session-1.json'))).turns[0].status, 'done');
});

test('a session that never had a message accepted is not saved', async (t) => {
  const fixture = await recorded(t);
  await fixture.handlers['local:start-session']({ sessionId: 'unsent', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await assert.rejects(() => fixture.handlers['local:prompt']({ sessionId: 'unsent', turnId: 't', message: '   ', modelId, thinkingLevel: 'low' }));
  assert.deepEqual(await fixture.handlers['local:list-sessions'](), []);
});

test('failed and stopped turns leave the matching session state', async (t) => {
  const fixture = await recorded(t, { RAILYARD_FAKE_DELAY_MS: '1500' });
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'failing', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'failing', turnId: 'turn-fail', message: 'simulate failure', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-fail');
  assert.equal(fixture.store.get('failing').state, 'failed');
  assert.equal(fixture.store.readTranscript('failing').turns[0].status, 'error');

  await handlers['local:start-session']({ sessionId: 'stopping', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'stopping', turnId: 'turn-stop', message: 'Hold', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'text' && event.turnId === 'turn-stop');
  await handlers['local:stop-session']('stopping');
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-stop');
  assert.equal(fixture.store.get('stopping').state, 'stopped');
  const [turn] = fixture.store.readTranscript('stopping').turns;
  assert.equal(turn.status, 'stopped');
  assert.match(turn.text, /Fake Pi completed: Hold/u);
});

test('H0: Pi\'s error for a failed turn is saved, sent to the window and loaded again after a relaunch', async (t) => {
  const fixture = await recorded(t);
  const { handlers } = fixture;
  const azure = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';
  await handlers['local:start-session']({ sessionId: 'azure', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'azure', turnId: 'turn-azure', message: 'simulate provider error', modelId, thinkingLevel: 'low' });
  const settled = await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-azure');
  assert.equal(settled.errorMessage, azure);
  assert.equal(fixture.store.get('azure').state, 'failed');
  await fixture.server.close();
  // A relaunch reads the cache from disk.
  const reopened = new SessionStore({ dir: fixture.dir });
  reopened.load();
  const { turns } = await createLocalHandlers({ server: fixture.server, store: reopened, chooseFolder: async () => null })['local:load-session']('azure');
  assert.equal(turns[0].status, 'error');
  assert.equal(turns[0].errorMessage, azure);
});

test('closing the server mid-turn leaves the session interrupted', async (t) => {
  const fixture = await recorded(t, { RAILYARD_FAKE_DELAY_MS: '5000' });
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'quitting', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'quitting', turnId: 'turn-1', message: 'Long task', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'text' && event.turnId === 'turn-1');
  await fixture.server.close();
  const reopened = new SessionStore({ dir: fixture.dir });
  const [entry] = reopened.load();
  assert.equal(entry.state, 'interrupted');
  const [turn] = reopened.readTranscript('quitting').turns;
  assert.equal(turn.status, 'stopped');
  assert.match(turn.text, /Fake Pi completed: Long task/u, 'partial text is kept');
  assert.ok(!fixture.events.some((event) => event.type === 'settled' && event.turnId === 'turn-1'), 'quitting is not reported as a failure');
});

test('closing all windows interrupts running sessions while the app keeps running', async (t) => {
  const fixture = await recorded(t, { RAILYARD_FAKE_DELAY_MS: '5000' });
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'windowless', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'windowless', turnId: 'turn-1', message: 'Long task', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'text' && event.turnId === 'turn-1');
  await fixture.server.closeSessions();
  assert.equal(fixture.store.get('windowless').state, 'interrupted');
  assert.equal(fixture.store.readTranscript('windowless').turns[0].status, 'stopped');
});

test('a Pi crash fails that turn, and the next message restarts Pi on the same saved session', async (t) => {
  const log = join(tmpdir(), `railyard-crash-${process.pid}.log`);
  t.after(() => rm(log, { force: true }));
  const fixture = await recorded(t, { RAILYARD_FAKE_ARGS_LOG: log });
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'crashing', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'crashing', turnId: 'turn-1', message: 'simulate crash', modelId, thinkingLevel: 'low' });
  const settled = await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  assert.equal(settled.failed, true);
  await waitFor(fixture.events, (event) => event.type === 'exit' && event.sessionId === 'crashing');
  assert.equal(fixture.store.get('crashing').state, 'failed');
  assert.equal(fixture.store.readTranscript('crashing').turns[0].status, 'error');
  // The dead process is forgotten, so a prompt asks for a restart instead of hanging.
  await assert.rejects(() => handlers['local:prompt']({ sessionId: 'crashing', turnId: 'turn-2', message: 'Again', modelId, thinkingLevel: 'low' }),
    (error) => error.message === 'This Pi session has stopped. Send your message again to restart it.');
  await handlers['local:start-session']({ sessionId: 'crashing', modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'crashing', turnId: 'turn-3', message: 'After the crash', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-3');
  assert.equal(fixture.store.get('crashing').state, 'idle');
  assert.deepEqual(fixture.store.readTranscript('crashing').turns.map(({ status }) => status), ['error', 'done']);
  const workers = (await readLog(log)).filter((entry) => entry.args?.includes('--session-id'));
  assert.deepEqual(workers.map((entry) => valueAfter(entry.args, '--session-id')), ['crashing', 'crashing']);
});

test('an idle Pi exit does not mark the session failed', async (t) => {
  const fixture = await recorded(t);
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'idle-exit', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'idle-exit', turnId: 'turn-1', message: 'Hello', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  fixture.server.sessions.get('idle-exit').worker.process.kill('SIGKILL');
  await waitFor(fixture.events, (event) => event.type === 'exit' && event.sessionId === 'idle-exit');
  assert.equal(fixture.store.get('idle-exit').state, 'idle');
});

test('closing windows while Pi is accepting a prompt still records the session as interrupted', async (t) => {
  const fixture = await recorded(t, { RAILYARD_FAKE_ACCEPT_DELAY_MS: '400', RAILYARD_FAKE_DELAY_MS: '5000' });
  const { handlers, server } = fixture;
  await handlers['local:start-session']({ sessionId: 'racing', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  const accepted = handlers['local:prompt']({ sessionId: 'racing', turnId: 'turn-1', message: 'Long task', modelId, thinkingLevel: 'low' });
  // Wait until the prompt itself has been sent to Pi, then close before Pi accepts it.
  const session = server.sessions.get('racing');
  const start = Date.now();
  while (session.configuring || session.activeTurn !== 'turn-1') {
    if (Date.now() - start > 4_000) throw new Error('The prompt was never sent.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await Promise.all([server.closeSessions(), accepted.catch(() => {})]);
  const entry = fixture.store.get('racing');
  if (entry) {
    assert.equal(entry.state, 'interrupted');
    assert.equal(fixture.store.readTranscript('racing').turns[0].status, 'stopped');
  }
  const reopened = new SessionStore({ dir: fixture.dir });
  for (const saved of reopened.load()) assert.notEqual(saved.state, 'working');
});

test('A1: archive and unarchive by session ID only; the transcript and Pi\'s session file are unchanged', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'railyard-archive-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  // Fake Pi keeps a stand-in for Pi's session file under this temporary HOME.
  const fixture = await recorded(t, { HOME: home, RAILYARD_FAKE_SESSION_FILES: '1' });
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'keep-1', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'keep-1', turnId: 'turn-1', message: 'Hello', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled');
  await fixture.server.closeSessions();
  const { createHash } = require('node:crypto');
  const sha = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
  const piFile = join(home, '.pi', 'agent', 'sessions', 'railyard-fake', 'keep-1.jsonl');
  const transcript = join(fixture.dir, 'keep-1.json');
  const before = [await sha(piFile), await sha(transcript)];
  const { updatedAt } = fixture.store.get('keep-1');

  // Input is checked before anything changes.
  for (const bad of ['../x', '', 7, null, undefined, { id: 'keep-1' }, 'a/b']) {
    await assert.rejects(() => handlers['local:archive-session'](bad), /identifier/u);
    await assert.rejects(() => handlers['local:unarchive-session'](bad), /identifier/u);
  }
  await assert.rejects(() => handlers['local:archive-session']('not-saved'), /not saved/u);

  const { archivedAt } = await handlers['local:archive-session']('keep-1');
  assert.ok(!Number.isNaN(Date.parse(archivedAt)));
  const listed = (await handlers['local:list-sessions']()).find((entry) => entry.id === 'keep-1');
  assert.equal(listed.archivedAt, archivedAt);
  assert.equal(listed.updatedAt, updatedAt);
  assert.deepEqual([await sha(piFile), await sha(transcript)], before, 'archiving deletes and rewrites nothing');
  assert.equal((await readJsonFile(join(fixture.dir, 'index.json'))).sessions.find((entry) => entry.id === 'keep-1').archivedAt, archivedAt);
  // The transcript still loads, read-only in the window.
  assert.equal((await handlers['local:load-session']('keep-1')).turns.length, 1);

  assert.deepEqual(await handlers['local:unarchive-session']('keep-1'), { archivedAt: null, reconnecting: false });
  assert.equal('archivedAt' in (await handlers['local:list-sessions']()).find((entry) => entry.id === 'keep-1'), false);
  assert.deepEqual([await sha(piFile), await sha(transcript)], before);
  // An unarchived session resumes the same Pi session.
  await handlers['local:start-session']({ sessionId: 'keep-1', modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'keep-1', turnId: 'turn-2', message: 'Again', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-2');
  assert.equal(fixture.store.readTranscript('keep-1').turns.length, 2);
});

test('A1: the archive channels answer only the workspace top frame', async () => {
  const { registerLocalHandlers } = require('./ipc-handlers.cjs');
  const calls = [];
  const store = { get: () => ({ id: 'keep-1' }), setArchived: (id, archived) => { calls.push([id, archived]); return archived ? '2026-12-13T00:00:00.000Z' : null; } };
  const registered = new Map();
  const ipcMain = { handle: (channel, listener) => registered.set(channel, listener) };
  const topFrame = { url: 'railyard://workspace/' };
  const webContents = { mainFrame: topFrame };
  registerLocalHandlers(ipcMain, createLocalHandlers({ server: {}, store, chooseFolder: async () => null }), () => ({ webContents }));
  for (const channel of ['local:archive-session', 'local:unarchive-session']) {
    assert.ok(registered.has(channel));
    await assert.rejects(() => registered.get(channel)({ sender: webContents, senderFrame: { url: 'https://evil.example/' } }, 'keep-1'), /not available/u);
    await assert.rejects(() => registered.get(channel)({ sender: {}, senderFrame: topFrame }, 'keep-1'), /not available/u);
  }
  assert.deepEqual(calls, [], 'nothing changed for an untrusted frame');
  assert.deepEqual(await registered.get('local:archive-session')({ sender: webContents, senderFrame: topFrame }, 'keep-1'), { archivedAt: '2026-12-13T00:00:00.000Z' });
  assert.deepEqual(calls, [['keep-1', true]]);
});

// Fake Pi's stand-in for its session file: the session_info names, in order, as Pi writes them.
async function piNames(home, sessionId) {
  try {
    return (await readFile(join(home, '.pi', 'agent', 'sessions', 'railyard-fake', `${sessionId}.jsonl`), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line)).filter((entry) => entry.type === 'session_info').map((entry) => entry.name);
  } catch { return []; }
}

test('J: a session named before its first message keeps the name; Pi gets it, never the first message', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'railyard-rename-home-'));
  const log = join(home, 'args.log');
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = await recorded(t, { HOME: home, RAILYARD_FAKE_SESSION_FILES: '1', RAILYARD_FAKE_ARGS_LOG: log });
  const { handlers } = fixture;
  // Nothing to rename yet: the session is neither saved nor running.
  await assert.rejects(() => handlers['local:rename-session']('draft-1', 'Release notes'), /not saved/u);
  await handlers['local:start-session']({ sessionId: 'draft-1', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  assert.deepEqual(await handlers['local:rename-session']('draft-1', ' Release\nnotes '), { title: 'Release notes' });
  await handlers['local:prompt']({ sessionId: 'draft-1', turnId: 'turn-1', message: 'Write the first fixture', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled');
  assert.equal(fixture.store.get('draft-1').title, 'Release notes');
  assert.equal(fixture.store.get('draft-1').titleSource, 'manual');
  const listed = (await handlers['local:list-sessions']()).find((entry) => entry.id === 'draft-1');
  assert.equal(listed.title, 'Release notes');
  assert.equal(listed.titleSource, 'manual');
  const names = (await readLog(log)).filter((entry) => entry.sessionName).map((entry) => entry.sessionName);
  assert.deepEqual(names, ['Release notes']);
  assert.deepEqual(await piNames(home, 'draft-1'), ['Release notes'], 'in Pi\'s session file, where pi --resume reads it');
});

test('J: renaming a saved session reaches Pi now if it runs, else the next time Pi starts for it, and survives a relaunch', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'railyard-rename-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const fixture = await recorded(t, { HOME: home, RAILYARD_FAKE_SESSION_FILES: '1' });
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'saved-2', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'saved-2', turnId: 'turn-1', message: 'Fix the greeting', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  assert.equal(fixture.store.get('saved-2').title, 'Fix the greeting');
  assert.deepEqual(await piNames(home, 'saved-2'), ['Fix the greeting']);
  // Pi is running: it gets the name at once.
  await handlers['local:rename-session']('saved-2', 'Greeting work');
  assert.deepEqual(await piNames(home, 'saved-2'), ['Fix the greeting', 'Greeting work']);
  // Pi is not running: only the cache changes now.
  await fixture.server.closeSessions();
  await handlers['local:rename-session']('saved-2', 'Greeting work, part 2');
  assert.deepEqual(await piNames(home, 'saved-2'), ['Fix the greeting', 'Greeting work']);
  // Input is checked before anything changes.
  for (const [id, name] of [['../x', 'n'], [7, 'n'], ['saved-2', ''], ['saved-2', ' \n '], ['saved-2', 42], ['saved-2', { name: 'x' }], ['saved-2', 'x'.repeat(10_001)]]) {
    await assert.rejects(() => handlers['local:rename-session'](id, name), /identifier|session name/u);
  }
  assert.equal(fixture.store.get('saved-2').title, 'Greeting work, part 2');

  // A relaunch: the name is in the cache, and Pi gets it when it starts; a new message keeps it.
  const store = new SessionStore({ dir: fixture.dir });
  assert.equal(store.load().find((entry) => entry.id === 'saved-2').title, 'Greeting work, part 2');
  const events = [];
  const server = new LocalServer({ executablePath: fixture.executable, env: { ...process.env, HOME: home, RAILYARD_FAKE_SESSION_FILES: '1' }, platform: process.platform, store, emit: (event) => events.push(event) });
  t.after(() => server.close());
  await server.inspect();
  await server.startSession({ sessionId: 'saved-2', modelId, thinkingLevel: 'low' });
  assert.deepEqual(await piNames(home, 'saved-2'), ['Fix the greeting', 'Greeting work', 'Greeting work, part 2']);
  await server.prompt({ sessionId: 'saved-2', turnId: 'turn-2', message: 'Another message', modelId, thinkingLevel: 'low' });
  await waitFor(events, (event) => event.type === 'settled');
  assert.equal(store.get('saved-2').title, 'Greeting work, part 2');
  assert.deepEqual(await piNames(home, 'saved-2'), ['Fix the greeting', 'Greeting work', 'Greeting work, part 2'], 'Pi already had the name: it is not sent twice');
});

test('J: the rename channel answers only the workspace top frame', async () => {
  const { registerLocalHandlers } = require('./ipc-handlers.cjs');
  const calls = [];
  const server = { renameSession: async (id, name) => { calls.push([id, name]); return { title: name }; } };
  const registered = new Map();
  const ipcMain = { handle: (channel, listener) => registered.set(channel, listener) };
  const topFrame = { url: 'railyard://workspace/' };
  const webContents = { mainFrame: topFrame };
  registerLocalHandlers(ipcMain, createLocalHandlers({ server, store: null, chooseFolder: async () => null }), () => ({ webContents }));
  const rename = registered.get('local:rename-session');
  await assert.rejects(() => rename({ sender: webContents, senderFrame: { url: 'https://evil.example/' } }, 'keep-1', 'Name'), /not available/u);
  await assert.rejects(() => rename({ sender: {}, senderFrame: topFrame }, 'keep-1', 'Name'), /not available/u);
  await assert.rejects(() => rename({ sender: webContents, senderFrame: topFrame }, 'keep-1', '\u0000'), /session name/u);
  assert.deepEqual(calls, []);
  assert.deepEqual(await rename({ sender: webContents, senderFrame: topFrame }, 'keep-1', ' Name\t'), { title: 'Name' });
  assert.deepEqual(calls, [['keep-1', 'Name']]);
});

// ---- K2: the app's slash commands, run through Pi's RPC ----------------------------------

async function commandFixture(t, env = {}) {
  const log = join(tmpdir(), `railyard-commands-${process.pid}-${Date.now()}.log`);
  t.after(() => rm(log, { force: true }));
  const models = JSON.stringify([{ id: 'test-model', name: 'Test Model', provider: 'test' }, { id: 'other-model', name: 'Other Model', provider: 'test' }]);
  const fixture = await recorded(t, { RAILYARD_FAKE_ARGS_LOG: log, RAILYARD_FAKE_LOG_REQUESTS: '1', RAILYARD_FAKE_MODELS: models, ...env });
  const exports = [];
  await mkdir(join(fixture.root, 'exports'));
  let exportPath = join(fixture.root, 'exports', 'Session.html');
  const handlers = createLocalHandlers({ server: fixture.server, store: fixture.store, chooseFolder: async () => fixture.project,
    chooseExportPath: async (name) => { exports.push(name); return exportPath; } });
  const requests = async () => (await readLog(log)).filter((entry) => entry.request).map((entry) => entry.request);
  return { ...fixture, handlers, log, exports, requests, setExportPath: (path) => { exportPath = path; } };
}

test('K2: /compact, /model, /thinking, /stats, /export and /copy run through Pi\'s RPC by session ID, never as a message', async (t) => {
  const fixture = await commandFixture(t);
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'slash-1', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  await handlers['local:prompt']({ sessionId: 'slash-1', turnId: 'turn-1', message: 'Write the first fixture', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled');
  const before = (await fixture.requests()).length;
  const run = (command, args) => handlers['local:run-command']('slash-1', command, args);

  const compacted = await run('compact', { instructions: 'Keep the test names' });
  assert.equal(typeof compacted.tokensBefore, 'number');
  assert.equal(typeof compacted.estimatedTokensAfter, 'number');
  assert.equal('summary' in compacted, false, 'the summary stays in Pi');
  assert.deepEqual(await run('compact', {}), { tokensBefore: compacted.tokensBefore, estimatedTokensAfter: compacted.estimatedTokensAfter });
  assert.deepEqual(await run('model', { modelId: 'test/other-model' }), { applied: true, modelId: 'test/other-model' });
  assert.deepEqual(await run('thinking', { level: 'high' }), { applied: true, level: 'high' });
  const stats = await run('stats', {});
  assert.deepEqual(Object.keys(stats).sort(), ['contextUsage', 'cost', 'messages', 'tokens']);
  assert.ok(stats.tokens.total > 0 && stats.tokens.input > 0 && typeof stats.cost === 'number');
  assert.equal(JSON.stringify(stats).includes('/'), false, 'no session file path reaches the window');
  const exported = await run('export', {});
  assert.equal(exported.path, join(fixture.root, 'exports', 'Session.html'));
  assert.match(await readFile(exported.path, 'utf8'), /Pi session/u);
  assert.deepEqual(fixture.exports, ['Write the first fixture.html'], 'main suggests a file name from the session title');
  // Cancelling the save dialog sends nothing to Pi.
  fixture.setExportPath(null);
  assert.deepEqual(await run('export', {}), { cancelled: true });
  assert.deepEqual(await run('copy', {}), { text: 'Fake Pi completed: Write the first fixture (turn 1)' });

  const sent = (await fixture.requests()).slice(before);
  assert.deepEqual(sent.map(({ type }) => type), ['compact', 'compact', 'set_model', 'get_available_thinking_levels', 'set_thinking_level', 'get_session_stats', 'export_html', 'get_last_assistant_text']);
  assert.equal(sent[0].instructions, true);
  assert.equal(sent[1].instructions, undefined);
  assert.deepEqual(sent[2], { type: 'set_model', provider: 'test', modelId: 'other-model' });
  assert.deepEqual(sent[4], { type: 'set_thinking_level', level: 'high' });
  assert.equal(sent[6].outputPath, join(fixture.root, 'exports', 'Session.html'));
  assert.equal(sent.some(({ type }) => type === 'prompt'), false, 'no command reached the model as text');
});

test('K2: a failed /compact carries Pi\'s own reason', async (t) => {
  const fixture = await commandFixture(t);
  await fixture.handlers['local:start-session']({ sessionId: 'slash-empty', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  // Real Pi 1.9.1 answers "Nothing to compact (session too small)" for a short conversation.
  await assert.rejects(fixture.handlers['local:run-command']('slash-empty', 'compact', {}), { message: 'Pi could not compact this conversation: Nothing to compact' });
});

test('K2: run-command checks the command name and each command\'s arguments before Pi sees them', async (t) => {
  const fixture = await commandFixture(t);
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'slash-2', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  const before = (await fixture.requests()).length;
  const bad = [
    ['../x', 'stats', {}], ['slash-2', 'bash', {}], ['slash-2', 'prompt', {}], ['slash-2', 'export_html', {}], ['slash-2', 'Compact', {}], ['slash-2', 42, {}],
    ['slash-2', 'compact', { instructions: 'x'.repeat(10_001) }], ['slash-2', 'compact', { instructions: 7 }], ['slash-2', 'compact', { customInstructions: 'x' }],
    ['slash-2', 'model', {}], ['slash-2', 'model', { modelId: 'no-slash' }], ['slash-2', 'model', { modelId: 'test/other-model', level: 'low' }],
    ['slash-2', 'thinking', { level: 'turbo' }], ['slash-2', 'thinking', {}],
    ['slash-2', 'export', { outputPath: '/tmp/elsewhere.html' }], ['slash-2', 'export', { path: '/etc/passwd' }],
    ['slash-2', 'stats', { all: true }], ['slash-2', 'copy', []], ['slash-2', 'copy', null], ['slash-2', 'stats', Object.create({ inherited: 1 })],
  ];
  for (const [id, command, args] of bad) {
    await assert.rejects(() => handlers['local:run-command'](id, command, args), /identifier|command|argument|instructions|model|level/iu, JSON.stringify([id, command, args]));
  }
  assert.deepEqual(fixture.exports, [], 'no save dialog for a refused request');
  assert.equal((await fixture.requests()).length, before, 'nothing reached Pi');
  // A model Pi does not offer, and a session whose Pi is not running.
  await assert.rejects(() => handlers['local:run-command']('slash-2', 'model', { modelId: 'test/missing' }), /model provided by Pi/u);
  assert.deepEqual(await handlers['local:run-command']('not-running', 'model', { modelId: 'test/other-model' }), { applied: false });
  await assert.rejects(() => handlers['local:run-command']('not-running', 'stats', {}), /stopped/u);
});

test('K2: the run-command and project-from-session channels answer only the workspace top frame', async () => {
  const { registerLocalHandlers } = require('./ipc-handlers.cjs');
  const calls = [];
  const server = { runSessionCommand: async (id, command, args) => { calls.push([id, command, args]); return { ok: true }; }, projectFromSession: async (id) => { calls.push([id]); return { id: 'p', path: '/x' }; } };
  const registered = new Map();
  const ipcMain = { handle: (channel, listener) => registered.set(channel, listener) };
  const topFrame = { url: 'railyard://workspace/' };
  const webContents = { mainFrame: topFrame };
  registerLocalHandlers(ipcMain, createLocalHandlers({ server, store: null, chooseFolder: async () => null, chooseExportPath: async () => null }), () => ({ webContents }));
  for (const [channel, args] of [['local:run-command', ['keep-1', 'stats', {}]], ['local:project-from-session', ['keep-1']]]) {
    const handler = registered.get(channel);
    await assert.rejects(() => handler({ sender: webContents, senderFrame: { url: 'https://evil.example/' } }, ...args), /not available/u);
    await assert.rejects(() => handler({ sender: {}, senderFrame: topFrame }, ...args), /not available/u);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await registered.get('local:run-command')({ sender: webContents, senderFrame: topFrame }, 'keep-1', 'stats', {}), { ok: true });
  assert.deepEqual(calls, [['keep-1', 'stats', {}]]);
});

test('K2: /new gets a project ID for a session\'s folder from main; the window never sends a path', async (t) => {
  const fixture = await commandFixture(t);
  const { handlers } = fixture;
  await assert.rejects(() => handlers['local:project-from-session']('unknown-1'), /not saved/u);
  await assert.rejects(() => handlers['local:project-from-session']('../x'), /identifier/u);
  await handlers['local:start-session']({ sessionId: 'slash-3', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  const running = await handlers['local:project-from-session']('slash-3');
  assert.equal(running.path, await realpath(fixture.project));
  await handlers['local:prompt']({ sessionId: 'slash-3', turnId: 'turn-1', message: 'Save me', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled');
  await fixture.server.closeSessions();
  const saved = await handlers['local:project-from-session']('slash-3');
  assert.equal(saved.path, await realpath(fixture.project));
  // The new project ID starts a new session in the same folder.
  await handlers['local:start-session']({ sessionId: 'slash-4', projectId: saved.id, modelId, thinkingLevel: 'low' });
  const starts = (await readLog(fixture.log)).filter((entry) => entry.args?.includes('--session-id'));
  assert.equal(starts.at(-1).cwd, await realpath(fixture.project));
});

// ---- K3: Pi's own prompt templates, skills and (opt-in) extensions ------------------------

// A temp HOME and Pi agent folder: one user prompt template, one user skill and one extension,
// and a project with its own .pi prompt template that Pi has not been told to trust.
async function piResources(t, { trust } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'railyard-k3-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const agent = join(root, 'agent');
  await mkdir(join(agent, 'prompts'), { recursive: true });
  await mkdir(join(agent, 'skills', 'fixture-skill'), { recursive: true });
  await mkdir(join(agent, 'extensions'), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(agent, 'prompts', 'fixture-review.md'), '---\ndescription: Review the fixture\n---\nReview $@\n');
  await writeFile(join(agent, 'skills', 'fixture-skill', 'SKILL.md'), '---\nname: fixture-skill\ndescription: A fixture skill\n---\nDo the fixture thing.\n');
  await writeFile(join(agent, 'extensions', 'fixture-hello.js'), 'export default function () {}\n');
  const env = { HOME: home, PI_CODING_AGENT_DIR: agent };
  return { root, home, agent, env, trust: (project, value) => writeFile(join(agent, 'trust.json'), JSON.stringify({ [project]: value })), ...(trust ? {} : {}) };
}

async function addProjectTemplate(project) {
  await mkdir(join(project, '.pi', 'prompts'), { recursive: true });
  await writeFile(join(project, '.pi', 'prompts', 'project-fix.md'), '---\ndescription: Fix the project\n---\nFix it\n');
}

const names = (commands) => commands.map(({ name, source, needsApproval }) => `${source}:${name}${needsApproval ? ':needs-approval' : ''}`).sort();

test('K3: a session offers Pi\'s templates and skills, an unapproved project template needs approval, and extensions stay off', async (t) => {
  const pi = await piResources(t);
  const log = join(pi.root, 'pi.log');
  const fixture = await recorded(t, { ...pi.env, RAILYARD_FAKE_ARGS_LOG: log, RAILYARD_FAKE_LOG_REQUESTS: '1' });
  await addProjectTemplate(fixture.project);
  const { handlers } = fixture;
  // Nothing is listed for a session whose Pi has not started.
  assert.deepEqual(await handlers['local:list-commands']('k3-session'), { commands: [] });
  await assert.rejects(() => handlers['local:list-commands']('../x'), /identifier/u);
  assert.deepEqual((await fixture.server.inspect()).models.map(({ id }) => id), [modelId], 'no extension model');

  await handlers['local:start-session']({ sessionId: 'k3-session', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  const { commands } = await handlers['local:list-commands']('k3-session');
  assert.deepEqual(names(commands), ['prompt:fixture-review', 'prompt:project-fix:needs-approval', 'skill:skill:fixture-skill']);
  assert.deepEqual(commands.find(({ name }) => name === 'fixture-review'), { name: 'fixture-review', description: 'Review the fixture', source: 'prompt' });
  assert.equal(JSON.stringify(commands).includes(pi.root), false, 'no path reaches the window');

  // A template runs as an ordinary message: Pi expands it.
  await handlers['local:prompt']({ sessionId: 'k3-session', turnId: 'turn-1', message: '/fixture-review the header', modelId, thinkingLevel: 'low' });
  const settled = await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  assert.equal(settled.failed, false);
  const requests = (await readLog(log)).filter((entry) => entry.request?.type === 'prompt').map((entry) => entry.request);
  assert.deepEqual(requests, [{ type: 'prompt', slash: 'fixture-review' }]);

  // Pi never approved the project's folder, and nothing approved it for Pi.
  await assert.rejects(() => readFile(join(pi.agent, 'trust.json')), { code: 'ENOENT' });
  const starts = (await readLog(log)).filter((entry) => entry.args?.includes('--mode'));
  for (const { args } of starts) {
    assert.ok(args.includes('--no-extensions'));
    assert.equal(args.includes('--approve'), false);
  }
});

test('K3: a project folder Pi trusts offers its template; Pi restarting reads the commands again', async (t) => {
  const pi = await piResources(t);
  const fixture = await recorded(t, pi.env);
  await addProjectTemplate(fixture.project);
  const { handlers } = fixture;
  await handlers['local:start-session']({ sessionId: 'k3-trust', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  assert.ok((await handlers['local:list-commands']('k3-trust')).commands.some(({ name, needsApproval }) => name === 'project-fix' && needsApproval));
  // The user approves the folder in Pi; the cached list holds until Pi starts again.
  await pi.trust(await realpath(fixture.project), true);
  assert.ok((await handlers['local:list-commands']('k3-trust')).commands.some(({ name, needsApproval }) => name === 'project-fix' && needsApproval));
  await handlers['local:prompt']({ sessionId: 'k3-trust', turnId: 'turn-1', message: 'Save me', modelId, thinkingLevel: 'low' });
  await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  await fixture.server.closeSessions();
  assert.deepEqual(await handlers['local:list-commands']('k3-trust'), { commands: [] });
  await handlers['local:start-session']({ sessionId: 'k3-trust', modelId, thinkingLevel: 'low' });
  const project = (await handlers['local:list-commands']('k3-trust')).commands.find(({ name }) => name === 'project-fix');
  assert.deepEqual(project, { name: 'project-fix', description: 'Fix the project', source: 'prompt' });
});

test('K3: with extensions on, Pi loads them: an extension command and model appear, and the command settles as handled', async (t) => {
  const pi = await piResources(t);
  const log = join(pi.root, 'pi.log');
  const fixture = await recorded(t, { ...pi.env, RAILYARD_FAKE_ARGS_LOG: log, RAILYARD_FAKE_LOG_REQUESTS: '1' });
  const { handlers, server } = fixture;
  await handlers['local:start-session']({ sessionId: 'k3-before', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  assert.equal((await handlers['local:list-commands']('k3-before')).commands.some(({ source }) => source === 'extension'), false);

  await server.setExtensions(true);
  // The idle session's Pi stopped, so it starts again with extensions.
  assert.deepEqual(await handlers['local:list-commands']('k3-before'), { commands: [] });
  assert.ok((await server.inspect()).models.some(({ id }) => id === 'ext/ext-model'), 'the extension\'s model is offered');
  await handlers['local:start-session']({ sessionId: 'k3-ext', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  const { commands } = await handlers['local:list-commands']('k3-ext');
  assert.deepEqual(names(commands), ['extension:fixture-hello', 'prompt:fixture-review', 'skill:skill:fixture-skill']);
  const starts = (await readLog(log)).filter((entry) => entry.args?.includes('--mode'));
  const latest = (kind) => starts.filter((entry) => entry.args.includes(kind)).at(-1).args;
  assert.equal(latest('--no-session').includes('--no-extensions'), false, 'the catalog loads extensions');
  assert.equal(latest('--session-id').includes('--no-extensions'), false, 'the worker loads extensions');
  assert.ok(latest('--no-session').includes('--no-skills') && latest('--no-session').includes('--no-prompt-templates'));
  assert.ok(latest('--session-id').includes('--no-mcp'));

  // Pi runs the extension command itself and starts no turn: the turn settles at once.
  await handlers['local:prompt']({ sessionId: 'k3-ext', turnId: 'turn-1', message: '/fixture-hello world', modelId, thinkingLevel: 'low' });
  const settled = await waitFor(fixture.events, (event) => event.type === 'settled' && event.turnId === 'turn-1');
  assert.deepEqual([settled.aborted, settled.failed], [false, false]);
  assert.equal(fixture.store.get('k3-ext').state, 'idle');

  // Off again: extensions do not load in the next Pi.
  await server.setExtensions(false);
  await handlers['local:start-session']({ sessionId: 'k3-off', projectId: fixture.projectId, modelId, thinkingLevel: 'low' });
  assert.equal((await handlers['local:list-commands']('k3-off')).commands.some(({ source }) => source === 'extension'), false);
  assert.equal((await server.inspect()).models.some(({ id }) => id === 'ext/ext-model'), false);
});
