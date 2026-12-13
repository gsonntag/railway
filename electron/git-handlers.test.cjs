// The git:* handlers: folder lookup by session ID, input validation, error shaping and frame
// checks, over a temporary repository (working clone plus bare origin) with a temporary HOME and
// git config, so the user's own git config is never read or written.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createGitHandlers, registerGitHandlers } = require('./git-handlers.cjs');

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
  for (const channel of ['git:status', 'git:branches', 'git:push']) await assert.rejects(handlers[channel](REMOTE), /Diff tab for remote sessions is not available yet/);
  await assert.rejects(handlers['git:diff'](REMOTE, 'uncommitted'), /not available yet/);
  await assert.rejects(handlers['git:commit'](REMOTE, 'message'), /not available yet/);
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
