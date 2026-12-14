// The git:* handlers: folder lookup by session ID, input validation, error shaping and frame
// checks, over a temporary repository (working clone plus bare origin) with a temporary HOME and
// git config, so the user's own git config is never read or written.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createGitHandlers, registerGitHandlers, createCommitMessageHandlers, registerOwnedHandlers } = require('./git-handlers.cjs');
const { SessionStore } = require('./session-store.cjs');

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const UNSAVED = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const REMOTE = '16fd2706-8baf-433b-82eb-8c7fada847da';
const PLAIN = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'railyard-git-handlers-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  fs.mkdirSync(home);
  const globalConfig = join(root, 'gitconfig');
  fs.writeFileSync(globalConfig, '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig, LANG: 'C.UTF-8' };
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const origin = join(root, 'origin.git');
  run(root, 'init', '-q', '--bare', origin);
  const work = join(root, 'work');
  run(root, 'clone', '-q', origin, work);
  fs.writeFileSync(join(work, 'a.txt'), 'one\n');
  run(work, 'add', '-A');
  run(work, 'commit', '-q', '-m', 'Initial commit');
  run(work, 'push', '-q', 'origin', 'main');
  run(work, 'switch', '-q', '-c', 'feature');
  const plain = join(root, 'plain');
  fs.mkdirSync(plain);
  const entries = {
    [SESSION]: { id: SESSION, host: { kind: 'local' }, cwd: work },
    [REMOTE]: { id: REMOTE, host: { kind: 'ssh', id: 'h1' }, cwd: '/srv/app' },
    [PLAIN]: { id: PLAIN, host: { kind: 'local' }, cwd: plain },
  };
  const store = { get: (id) => entries[id] };
  const server = { sessions: new Map() };
  const handlers = createGitHandlers({ store, server, gitOptions: { env } });
  return { root, work, origin, run, entries, server, handlers };
}

test('status, diff, commit and push run in the session folder found by ID', async (t) => {
  const { work, origin, run, handlers } = setup(t);
  fs.writeFileSync(join(work, 'new.txt'), 'hello\n');
  const status = await handlers['git:status'](SESSION);
  assert.equal(status.repo, true);
  assert.equal(status.branch, 'feature');
  assert.equal(status.upstream, null);
  assert.equal(status.changes, 1);
  assert.deepEqual(status.base, { name: 'main', source: 'main' });

  const uncommitted = await handlers['git:diff'](SESSION, 'uncommitted');
  assert.deepEqual(uncommitted.files.map(({ path, status: kind, additions }) => [path, kind, additions]), [['new.txt', 'added', 1]]);
  assert.deepEqual((await handlers['git:diff'](SESSION, 'unpushed')).commits, []);

  const message = 'Add "new" $(touch pwned)\n\nBody line';
  const committed = await handlers['git:commit'](SESSION, message);
  assert.equal(committed.result, 'committed');
  assert.equal(run(work, 'log', '-1', '--format=%B'), `${message}\n`);
  assert.equal(fs.existsSync(join(work, 'pwned')), false);
  assert.deepEqual(await handlers['git:commit'](SESSION, 'Again'), { result: 'nothing_to_commit' });
  assert.equal((await handlers['git:diff'](SESSION, 'uncommitted')).files.length, 0);
  const unpushed = await handlers['git:diff'](SESSION, 'unpushed');
  assert.equal(unpushed.commits.length, 1);
  assert.deepEqual(unpushed.files.map(({ path }) => path), ['new.txt']);

  const pushed = await handlers['git:push'](SESSION);
  assert.equal(pushed.result, 'pushed');
  assert.equal(pushed.setUpstream, true);
  assert.equal(run(origin, 'rev-parse', 'feature'), run(work, 'rev-parse', 'HEAD'));
  assert.equal((await handlers['git:status'](SESSION)).upstream, 'origin/feature');
  assert.equal((await handlers['git:diff'](SESSION, 'unpushed')).commits.length, 0);
  assert.deepEqual((await handlers['git:diff'](SESSION, 'branch')).files.map(({ path }) => path), ['new.txt']);
  assert.deepEqual((await handlers['git:diff'](SESSION, 'branch', 'feature')).files, [], 'a picked base is used');
  const branches = await handlers['git:branches'](SESSION);
  assert.ok(branches.local.includes('feature') && branches.remote.includes('origin/main'));
});

test('folders come only from the session: unsaved, remote, missing and non-repository folders', async (t) => {
  const { root, work, entries, server, handlers } = setup(t);
  await assert.rejects(handlers['git:status'](UNSAVED), /Send a first message/);
  server.sessions.set(UNSAVED, { cwd: work });
  assert.equal((await handlers['git:status'](UNSAVED)).repo, true, 'a started session not saved yet uses its running folder');
  for (const channel of ['git:status', 'git:branches', 'git:push']) await assert.rejects(handlers[channel](REMOTE), /Diff tab for remote sessions is not available in this window/);
  await assert.rejects(handlers['git:diff'](REMOTE, 'uncommitted'), /not available in this window/);
  await assert.rejects(handlers['git:commit'](REMOTE, 'message'), /not available in this window/);
  assert.deepEqual(await handlers['git:status'](PLAIN), { repo: false });
  await assert.rejects(handlers['git:diff'](PLAIN, 'uncommitted'), /^Error: Not a git repository\.$/);
  entries[SESSION].cwd = join(root, 'missing');
  await assert.rejects(handlers['git:status'](SESSION), /unavailable/);
  for (const bad of ['../etc', work, '', null, 7, { id: SESSION }]) await assert.rejects(handlers['git:status'](bad), /Invalid session/);
});

test('views, base branches and messages are validated before git runs', async (t) => {
  const { work, run, handlers } = setup(t);
  for (const bad of ['all', '', null, 3, ['uncommitted'], '--output=/tmp/x']) await assert.rejects(handlers['git:diff'](SESSION, bad), /Invalid diff view/);
  for (const bad of ['--upload-pack=x', 'a..b', 'x@{1}', 'with space', 'a:b', 7, {}, 'x'.repeat(300)]) {
    await assert.rejects(handlers['git:status'](SESSION, bad), /not a valid branch name/);
    await assert.rejects(handlers['git:diff'](SESSION, 'branch', bad), /not a valid branch name/);
  }
  await assert.rejects(handlers['git:diff'](SESSION, 'branch', 'nope'), /^Error: The branch nope was not found\.$/);
  fs.writeFileSync(join(work, 'b.txt'), 'b\n');
  for (const bad of ['', '   \n', null, 42, ['x'], 'x'.repeat(1024 * 1024 + 1)]) await assert.rejects(handlers['git:commit'](SESSION, bad), /commit message/);
  assert.equal(run(work, 'rev-list', '--count', 'HEAD').trim(), '1', 'nothing was committed');
});

test('failures reach the window as one short line, and commit and push do not overlap', async (t) => {
  const { work, run, handlers } = setup(t);
  run(work, 'remote', 'remove', 'origin');
  await assert.rejects(handlers['git:push'](SESSION), (error) => {
    assert.equal(error.message, 'There is no remote named origin to push to.');
    assert.equal(error.code, undefined);
    return true;
  });
  // Anything unexpected becomes a fixed message rather than its own text.
  const broken = createGitHandlers({ store: { get: () => { throw new TypeError('secret detail /home/me'); } } });
  await assert.rejects(broken['git:status'](SESSION), /^Error: git could not be run in this folder\.$/);

  fs.writeFileSync(join(work, 'c.txt'), 'c\n');
  const results = await Promise.allSettled([handlers['git:commit'](SESSION, 'One'), handlers['git:commit'](SESSION, 'Two')]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.match(results.find(({ status }) => status === 'rejected').reason.message, /Another commit or push is running/);
  assert.equal(run(work, 'rev-list', '--count', 'HEAD').trim(), '2');
});

test('a remote host\'s git replies are checked field by field; a malformed one becomes a short error', async (t) => {
  const { work, run, handlers: local } = setup(t);
  fs.writeFileSync(join(work, 'a.txt'), 'one\ntwo\n');
  fs.writeFileSync(join(work, 'new.txt'), 'new\n');
  let reply;
  const asked = [];
  const hosts = {
    panelHost: (id) => (id === REMOTE ? { id: 'h1' } : null),
    panelRequest: async (sessionId, type, params) => { asked.push([type, params]); return typeof reply === 'function' ? reply(type) : reply; },
  };
  const remote = createGitHandlers({ store: { get: () => undefined }, server: { sessions: new Map() }, hosts });
  // Well-formed replies (what the relay's runner/git.cjs sends) come through unchanged.
  const good = {
    git_status: await local['git:status'](SESSION),
    git_branches: await local['git:branches'](SESSION),
  };
  for (const view of ['uncommitted', 'unpushed', 'branch']) good[`git_diff_${view}`] = await local['git:diff'](SESSION, view);
  reply = (type) => good[type];
  assert.deepEqual(await remote['git:status'](REMOTE), good.git_status);
  assert.deepEqual(await remote['git:branches'](REMOTE), good.git_branches);
  for (const view of ['uncommitted', 'unpushed', 'branch']) {
    reply = () => good[`git_diff_${view}`];
    assert.deepEqual(await remote['git:diff'](REMOTE, view), good[`git_diff_${view}`]);
  }
  reply = { result: 'committed', commit: 'a'.repeat(40), branch: 'feature' };
  assert.deepEqual(await remote['git:commit'](REMOTE, 'Message'), reply);
  reply = { result: 'nothing_to_commit' };
  assert.deepEqual(await remote['git:commit'](REMOTE, 'Message'), reply);
  reply = { result: 'pushed', branch: 'feature', remote: 'origin', remoteBranch: 'feature', setUpstream: true, upToDate: false };
  assert.deepEqual(await remote['git:push'](REMOTE), reply);
  reply = { repo: false, extra: 'dropped' };
  assert.deepEqual(await remote['git:status'](REMOTE), { repo: false });
  reply = { repo: false, homeRepo: true, extra: 'dropped' };
  assert.deepEqual(await remote['git:status'](REMOTE), { repo: false, homeRepo: true });
  reply = { repo: false, homeRepo: 'yes' };
  assert.deepEqual(await remote['git:status'](REMOTE), { repo: false });

  const diff = good.git_diff_uncommitted;
  const file = diff.files[0];
  const malformed = {
    'git:status': [{}, { repo: true }, { ...good.git_status, ahead: -1 }, { ...good.git_status, branch: 7 }, { ...good.git_status, base: 'main' }, { ...good.git_status, pushBlocked: 5 }],
    'git:diff': [{}, { view: 'uncommitted' }, { ...diff, files: null }, { ...diff, notes: [1] }, { ...diff, view: 'other' },
      { ...diff, files: [{ ...file, hunks: [{ header: '@@', lines: 'x' }] }] }, { ...diff, files: [{ ...file, status: 'evil' }] },
      { ...diff, files: [{ ...file, path: null }] }, { ...diff, files: [{ ...file, hunks: [{ ...file.hunks[0], lines: [{ type: 'add', text: 3 }] }] }] },
      { ...diff, commits: [{ sha: 1 }] }],
    'git:branches': [{}, { local: 'main', remote: [], truncated: false }, { local: [], remote: [null], truncated: false }],
    'git:commit': [{}, { result: 'done' }, { result: 'committed', commit: 42 }],
    'git:push': [{}, { result: 'pushed' }, { result: 'pushed', branch: 'b', remote: 'origin', remoteBranch: ['x'], setUpstream: true, upToDate: false }],
  };
  const call = { 'git:status': () => remote['git:status'](REMOTE), 'git:diff': () => remote['git:diff'](REMOTE, 'uncommitted'), 'git:branches': () => remote['git:branches'](REMOTE),
    'git:commit': () => remote['git:commit'](REMOTE, 'Message'), 'git:push': () => remote['git:push'](REMOTE) };
  for (const [channel, replies] of Object.entries(malformed)) {
    for (const bad of replies) {
      reply = bad;
      await assert.rejects(call[channel](), (error) => {
        assert.match(error.message, /^The host sent an invalid git reply\.$/u, `${channel} ${JSON.stringify(bad).slice(0, 200)}`);
        return true;
      });
    }
  }
  assert.ok(asked.every(([, params]) => params.sessionId === REMOTE));
  assert.equal(run(work, 'rev-list', '--count', 'HEAD').trim(), '1');
});

test('registered handlers check the frame before running', async () => {
  const registered = new Map();
  const ipcMain = { handle: (channel, handler) => registered.set(channel, handler) };
  const seen = [];
  registerGitHandlers(ipcMain, { 'git:status': async (...args) => { seen.push(args); return { repo: false }; } }, () => window);
  const mainFrame = { url: 'railyard://workspace/' };
  const contents = { mainFrame };
  const window = { webContents: contents };
  assert.deepEqual(await registered.get('git:status')({ sender: contents, senderFrame: mainFrame }, SESSION), { repo: false });
  assert.deepEqual(seen, [[SESSION]]);
  await assert.rejects(registered.get('git:status')({ sender: contents, senderFrame: { url: 'https://example.com/' } }, SESSION), /not available/);
  await assert.rejects(registered.get('git:status')({ sender: {}, senderFrame: mainFrame }, SESSION), /not available/);
  assert.equal(seen.length, 1);
});

// "Let AI write it": git:commit-message and its cancel, with the fake Pi, a real session cache
// in a temporary folder, and a temporary PI_CODING_AGENT_DIR.
function setupMessages(t, piEnv = {}) {
  const base = setup(t);
  const { root, work } = base;
  const agentDir = join(root, 'agent');
  fs.mkdirSync(agentDir);
  const pi = join(root, 'pi');
  fs.copyFileSync(join(__dirname, '..', 'tests', 'fake-pi.cjs'), pi);
  fs.chmodSync(pi, 0o755);
  const log = join(root, 'pi.log');
  const cacheDir = join(root, 'cache');
  const store = new SessionStore({ dir: cacheDir });
  store.load();
  t.after(() => store.close());
  store.createSession({ id: SESSION, host: { kind: 'local' }, title: 'Project', cwd: work, modelId: 'test/test-model', effort: 'high' });
  store.addTurn(SESSION, { id: 'turn-1', prompt: 'Change things', text: 'Done.', status: 'done', modelId: 'test/test-model', effort: 'high' });
  store.createSession({ id: REMOTE, host: { kind: 'ssh', id: 'h1' }, title: 'Remote', cwd: '/srv/app', modelId: 'test/test-model' });
  store.createSession({ id: PLAIN, host: { kind: 'local' }, title: 'No model', cwd: work });
  const piEnvFull = { PATH: process.env.PATH, HOME: join(root, 'home'), PI_CODING_AGENT_DIR: agentDir, RAILYARD_FAKE_ARGS_LOG: log, RAILYARD_FAKE_LOG_REQUESTS: '1', ...piEnv };
  const server = { sessions: new Map(), models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }], executablePath: pi, env: piEnvFull };
  const pids = [];
  const handlers = createCommitMessageHandlers({ store, server, gitOptions: { env: gitEnv(root) }, onSpawn: (pid) => pids.push(pid) });
  const gitHandlers = createGitHandlers({ store, server, gitOptions: { env: gitEnv(root) } });
  const snapshot = () => Object.fromEntries(fs.readdirSync(cacheDir).sort().map((name) => [name, fs.readFileSync(join(cacheDir, name), 'utf8')]));
  const records = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { ...base, agentDir, store, server, handlers, gitHandlers, snapshot, records, pids };
}

function gitEnv(root) {
  return { PATH: process.env.PATH, HOME: join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), LANG: 'C.UTF-8' };
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const OWNER = { name: 'window 1' };
const OTHER = { name: 'window 2' };

test('git:commit-message writes a message with the session model; the edited text is what gets committed', async (t) => {
  const { work, run, handlers, gitHandlers, agentDir, snapshot, records, store } = setupMessages(t);
  fs.writeFileSync(join(work, 'feature.txt'), 'new feature secret-diff-text\n');
  const before = snapshot();
  const transcript = store.readTranscript(SESSION);
  const { message } = await handlers['git:commit-message'](OWNER, SESSION, 'request-0001');
  assert.equal(message, 'feat: update the project files\n\nWritten by the fake Pi from 1 changed file.');

  const started = records().filter((record) => Array.isArray(record.args));
  assert.equal(started.length, 1);
  assert.ok(started[0].args.includes('--no-session') && started[0].args.includes('--no-tools'));
  assert.doesNotMatch(JSON.stringify(started[0].args), /secret-diff-text|feature\.txt/u);
  assert.deepEqual(records().filter((record) => record.request?.type?.startsWith('set_')).map((record) => record.request),
    [{ type: 'set_model', provider: 'test', modelId: 'test-model' }, { type: 'set_thinking_level', level: 'low' }], 'the session model, low thinking (not the session\'s high)');
  // No Pi session file, and the chat transcript and session cache are untouched.
  assert.equal(fs.existsSync(join(agentDir, 'sessions')), false);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(store.readTranscript(SESSION), transcript);

  const edited = `${message.split('\n')[0]} (edited)\n\nEdited by hand.`;
  assert.equal((await gitHandlers['git:commit'](SESSION, edited)).result, 'committed');
  assert.equal(run(work, 'log', '-1', '--format=%B'), `${edited}\n`);
});

test('git:commit-message refuses remote sessions, sessions without a model, unknown models and bad request IDs', async (t) => {
  const { work, handlers, server, root } = setupMessages(t);
  fs.writeFileSync(join(work, 'x.txt'), 'x\n');
  await assert.rejects(handlers['git:commit-message'](OWNER, REMOTE, 'request-0002'), /^Error: AI commit messages for remote sessions are not available in this window\.$/u);
  await assert.rejects(handlers['git:commit-message'](OWNER, PLAIN, 'request-0003'), /so it has a model/u);
  await assert.rejects(handlers['git:commit-message'](OWNER, UNSAVED, 'request-0004'), /Send a first message/u);
  for (const bad of ['short', '', null, 7, '../x/../y', 'x'.repeat(65), 'has space here']) await assert.rejects(handlers['git:commit-message'](OWNER, SESSION, bad), /Invalid request/u);
  for (const bad of [work, '../etc', null]) await assert.rejects(handlers['git:commit-message'](OWNER, bad, 'request-0005'), /Invalid session/u);
  server.models = [{ id: 'other/model', name: 'Other', provider: 'other' }];
  let inspected = 0;
  server.inspect = async () => { inspected++; };
  await assert.rejects(handlers['git:commit-message'](OWNER, SESSION, 'request-0006'), /no longer available in Pi/u);
  assert.equal(inspected, 1, 'the catalog is read again first');
  assert.equal(fs.existsSync(join(root, 'pi.log')), false, 'Pi never ran');
});

test('cancel kills the Pi process, only for the window that started it', async (t) => {
  const { work, handlers, pids } = setupMessages(t, { RAILYARD_FAKE_COMMIT_DELAY_MS: '30000' });
  fs.writeFileSync(join(work, 'x.txt'), 'x\n');
  const pending = handlers['git:commit-message'](OWNER, SESSION, 'request-0007');
  pending.catch(() => {});
  const started = Date.now();
  while (!pids.length && Date.now() - started < 5000) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(pids.length, 1);
  assert.ok(alive(pids[0]));
  await assert.rejects(handlers['git:commit-message'](OWNER, SESSION, 'request-0008'), /already being written/u);
  assert.deepEqual(await handlers['git:cancel-commit-message'](OTHER, 'request-0007'), { cancelled: false }, 'another window cannot cancel it');
  assert.deepEqual(await handlers['git:cancel-commit-message'](OWNER, 'request-9999'), { cancelled: false });
  await assert.rejects(handlers['git:cancel-commit-message'](OWNER, 'bad id'), /Invalid request/u);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(alive(pids[0]));
  assert.deepEqual(await handlers['git:cancel-commit-message'](OWNER, 'request-0007'), { cancelled: true });
  await assert.rejects(pending, /^Error: Writing the message was cancelled\.$/u);
  assert.equal(alive(pids[0]), false, 'the Pi process is gone');

  // A window that reloads or closes cancels its own requests only.
  const mine = handlers['git:commit-message'](OWNER, SESSION, 'request-0010');
  mine.catch(() => {});
  while (pids.length < 2 && Date.now() - started < 10000) await new Promise((resolve) => setTimeout(resolve, 10));
  handlers.cancelOwner(OTHER);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(alive(pids[1]));
  handlers.cancelOwner(OWNER);
  await assert.rejects(mine, /cancelled/u);
  assert.equal(alive(pids[1]), false);
});

test('a Pi failure becomes one short line', async (t) => {
  const { work, handlers } = setupMessages(t, { RAILYARD_FAKE_COMMIT_FAIL: '1' });
  await assert.rejects(handlers['git:commit-message'](OWNER, SESSION, 'request-0011'), /^Error: There are no uncommitted changes to describe\.$/u);
  fs.writeFileSync(join(work, 'x.txt'), 'x\n');
  await assert.rejects(handlers['git:commit-message'](OWNER, SESSION, 'request-0012'), /^Error: Pi could not write a message\. Check the model’s sign-in and try again\.$/u);
  const broken = createCommitMessageHandlers({ store: { get: () => { throw new TypeError('secret detail /home/me'); } } });
  await assert.rejects(broken['git:commit-message'](OWNER, SESSION, 'request-0013'), /^Error: The message could not be written\.$/u);
});

test('owned handlers check the frame and pass the sender as the owner', async () => {
  const registered = new Map();
  const ipcMain = { handle: (channel, handler) => registered.set(channel, handler) };
  const seen = [];
  registerOwnedHandlers(ipcMain, { 'git:cancel-commit-message': async (...args) => { seen.push(args); return { cancelled: true }; }, cancelOwner() {} }, () => window);
  assert.deepEqual([...registered.keys()], ['git:cancel-commit-message'], 'only IPC channels are registered');
  const mainFrame = { url: 'railyard://workspace/' };
  const contents = { mainFrame };
  const window = { webContents: contents };
  assert.deepEqual(await registered.get('git:cancel-commit-message')({ sender: contents, senderFrame: mainFrame }, 'request-0001'), { cancelled: true });
  assert.equal(seen[0][0], contents);
  assert.equal(seen[0][1], 'request-0001');
  await assert.rejects(registered.get('git:cancel-commit-message')({ sender: contents, senderFrame: { url: 'https://example.com/' } }, 'request-0001'), /not available/);
  assert.equal(seen.length, 1);
});
