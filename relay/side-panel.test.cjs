// T6: terminals and git in the relay, for sessions on a remote host. The relay runs as on a
// host (`railyard-relay connect` as a child process, a temporary HOME with the fake Pi), and
// once through the fake ssh with Railyard's own SshHost. Terminals use the relay's PTY backend
// for this platform: the system `script` command on Linux, the node-pty the relay build puts
// next to the relay on macOS.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { makeHome, connectLocal, waitFor, daemonPid, alive } = require('../tests/relay-helpers.cjs');
const { parseRequest, FEATURES } = require('./protocol.cjs');
const { RelayClient } = require('./client.cjs');

const MODEL = 'test/test-model';
const ESC = '\x1b';

// Collects each terminal's output per connection.
function watch(connection) {
  const output = new Map();
  const exits = new Map();
  connection.client.on('terminal', (message) => {
    if (message.event === 'data') {
      output.set(message.terminalId, (output.get(message.terminalId) ?? '') + message.data);
      // Acknowledge as a viewer does, so flow control never holds the terminal.
      connection.client.request('terminal_ack', { terminalId: message.terminalId, count: message.data.length }).catch(() => {});
    } else if (message.event === 'exit') exits.set(message.terminalId, message);
  });
  connection.output = output;
  connection.exits = exits;
  connection.text = (terminalId) => output.get(terminalId) ?? '';
  return connection;
}

async function session(fixture, connection, sessionId) {
  await connection.client.request('inspect');
  return connection.client.request('start_session', { sessionId, cwd: fixture.project, modelId: MODEL, thinkingLevel: 'low' });
}

async function setup(t, env = {}) {
  const fixture = await makeHome('railyard-side-');
  t.after(() => fixture.cleanup());
  // A quiet bash prompt, no history file, and a git identity, all in the temporary HOME.
  fs.writeFileSync(join(fixture.home, '.bash_profile'), "PS1='$ '\nunset HISTFILE\n");
  fs.writeFileSync(join(fixture.home, '.gitconfig'), '[user]\n\tname = Relay Test\n\temail = relay@example.com\n[init]\n\tdefaultBranch = main\n');
  const baseEnv = { SHELL: '/bin/bash', ...env };
  const open = async (extra = {}) => {
    const connection = watch(await connectLocal(fixture, { env: { ...baseEnv, ...extra } }));
    t.after(connection.close);
    return connection;
  };
  return { fixture, open };
}

// Types a command and resolves with what it printed between two markers.
let marks = 0;
// sessionId: the session's ID, or { home: true } for a host terminal (E2).
async function run(connection, sessionId, terminalId, command, timeout = 10_000) {
  const mark = `M${++marks}X`;
  const start = connection.text(terminalId).length;
  const where = typeof sessionId === 'string' ? { sessionId } : sessionId;
  await connection.client.request('terminal_input', { ...where, terminalId, data: `echo "${mark}"-start; ${command}; echo "${mark}"-end\r` });
  const match = await waitFor(() => connection.text(terminalId).slice(start).match(new RegExp(`${mark}-start\\r\\n([\\s\\S]*?)${mark}-end\\r\\n`)), { timeout, message: `Timed out running ${command}` });
  return match[1].replace(/\r\n$/u, '');
}

const relayFiles = (home) => {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push(path);
    }
  };
  walk(join(home, '.railyard', 'relay'));
  return found;
};

test('T6 protocol: terminal and git requests are validated, and hello lists the features', () => {
  const ok = (message) => parseRequest(JSON.stringify({ id: 'a', ...message }));
  const bad = (message, pattern) => assert.throws(() => ok(message), pattern);
  const terminalId = 'A'.repeat(22);
  ok({ type: 'terminal_open', sessionId: 's1', cols: 80, rows: 24 });
  bad({ type: 'terminal_open', sessionId: 's1', cols: 80, rows: 24, cwd: '/etc' }, /cwd/u);
  bad({ type: 'terminal_open', sessionId: 's1', cols: 0, rows: 24 }, /cols/u);
  bad({ type: 'terminal_open', sessionId: 's1' }, /Missing/u);
  bad({ type: 'terminal_open', sessionId: 's1', cols: 80, rows: 24, command: 'ls' }, /command/u);
  ok({ type: 'terminal_input', sessionId: 's1', terminalId, data: 'ls\r' });
  bad({ type: 'terminal_input', sessionId: 's1', terminalId: '../../x', data: 'ls' }, /terminalId/u);
  bad({ type: 'terminal_input', sessionId: 's1', terminalId, data: 'x'.repeat(64 * 1024 + 1) }, /data/u);
  ok({ type: 'terminal_list' });
  ok({ type: 'terminal_list', sessionId: 's1' });
  // E2: a host terminal is named by home: true instead of a session, never by a folder.
  ok({ type: 'terminal_open', home: true, cols: 80, rows: 24 });
  ok({ type: 'terminal_list', home: true });
  for (const type of ['terminal_attach', 'terminal_detach', 'terminal_busy', 'terminal_close']) {
    ok({ type, home: true, terminalId });
    bad({ type, terminalId }, /Missing/u);
    bad({ type, home: true, sessionId: 's1', terminalId }, /home/u);
  }
  ok({ type: 'terminal_input', home: true, terminalId, data: 'ls\r' });
  ok({ type: 'terminal_resize', home: true, terminalId, cols: 80, rows: 24 });
  bad({ type: 'terminal_open', cols: 80, rows: 24 }, /Missing/u);
  bad({ type: 'terminal_open', home: true, sessionId: 's1', cols: 80, rows: 24 }, /home/u);
  bad({ type: 'terminal_open', home: false, cols: 80, rows: 24 }, /home/u);
  bad({ type: 'terminal_open', home: '/etc', cols: 80, rows: 24 }, /home/u);
  bad({ type: 'terminal_open', home: true, cwd: '/etc', cols: 80, rows: 24 }, /cwd/u);
  bad({ type: 'terminal_list', home: true, sessionId: 's1' }, /home/u);
  bad({ type: 'git_status', home: true }, /home/u);
  ok({ type: 'git_diff', sessionId: 's1', view: 'branch', base: 'origin/main' });
  bad({ type: 'git_diff', sessionId: 's1', view: 'everything' }, /view/u);
  bad({ type: 'git_status', sessionId: 's1', base: '--upload-pack=x' }, /base/u);
  bad({ type: 'git_commit', sessionId: 's1', message: '   ' }, /message/u);
  bad({ type: 'git_push', sessionId: 's1', force: true }, /force/u);
  bad({ type: 'git_status', sessionId: 's1', cwd: '/' }, /cwd/u);
  ok({ type: 'commit_message', sessionId: 's1', requestId: 'request-1234' });
  bad({ type: 'commit_message', sessionId: 's1', requestId: 'x' }, /requestId/u);
  assert.deepEqual(FEATURES, ['terminals', 'git', 'use_pi', 'shell_env', 'test_pi', 'rename_session', 'home_terminals', 'session_commands', 'pi_commands']);
});

test('T6.1: a terminal starts the login shell in the session folder; typing, Ctrl-C, colors, resize and a flood work', async (t) => {
  const { fixture, open } = await setup(t);
  const one = await open();
  assert.deepEqual(one.hello.features, ['terminals', 'git', 'use_pi', 'shell_env', 'test_pi', 'rename_session', 'home_terminals', 'session_commands', 'pi_commands']);
  await session(fixture, one, 'term-one');
  await assert.rejects(one.client.request('terminal_open', { sessionId: 'no-such-session', cols: 80, rows: 24 }), (error) => error.code === 'unknown_session');
  const { terminalId } = await one.client.request('terminal_open', { sessionId: 'term-one', cols: 100, rows: 30 });
  assert.match(terminalId, /^[A-Za-z0-9_-]{22}$/u);
  // The first prompt, printed while the terminal was starting, is not lost.
  await waitFor(() => one.text(terminalId).includes('$ '), { message: 'the first prompt' });
  assert.equal(await run(one, 'term-one', terminalId, 'pwd'), fs.realpathSync(fixture.project));
  assert.equal(await run(one, 'term-one', terminalId, 'echo $SHELL; echo $TERM'), '/bin/bash\r\nxterm-256color');
  assert.equal(await run(one, 'term-one', terminalId, 'tput cols'), '100');
  await one.client.request('terminal_resize', { sessionId: 'term-one', terminalId, cols: 61, rows: 20 });
  await waitFor(async () => (await run(one, 'term-one', terminalId, 'tput cols')) === '61');
  assert.equal(await run(one, 'term-one', terminalId, "printf '\\033[32mgreen\\033[0m'"), `${ESC}[32mgreen${ESC}[0m`);
  await one.client.request('terminal_input', { sessionId: 'term-one', terminalId, data: 'sleep 100\r' });
  await waitFor(async () => (await one.client.request('terminal_busy', { sessionId: 'term-one', terminalId })).busy);
  await one.client.request('terminal_input', { sessionId: 'term-one', terminalId, data: '\x03' });
  assert.equal(await run(one, 'term-one', terminalId, 'echo after-ctrl-c'), 'after-ctrl-c');
  assert.equal((await one.client.request('terminal_busy', { sessionId: 'term-one', terminalId })).busy, false);
  // A flood streams through (each chunk acknowledged by this client) and the shell answers after.
  const lines = await run(one, 'term-one', terminalId, 'yes | head -c 4000000 | wc -l; yes | head -c 2000000', 30_000);
  assert.equal(lines.split('\r\n')[0].trim(), '2000000');
  assert.equal(await run(one, 'term-one', terminalId, 'echo still-here'), 'still-here');
  // A terminal is reached through its own session only.
  await session(fixture, one, 'term-other');
  await assert.rejects(one.client.request('terminal_input', { sessionId: 'term-other', terminalId, data: 'x' }), /closed/u);
  assert.deepEqual((await one.client.request('terminal_list', { sessionId: 'term-other' })).terminals, []);
  await one.client.request('terminal_input', { sessionId: 'term-one', terminalId, data: 'exit 4\r' });
  const exit = await waitFor(() => one.exits.get(terminalId));
  assert.equal(exit.exitCode, 4);
  assert.deepEqual((await one.client.request('terminal_list', {})).terminals, []);
});

test('E2: a host terminal starts in the relay\'s HOME, is reached by home: true only, survives its client and keeps the relay alive', async (t) => {
  const { fixture, open } = await setup(t, { RAILYARD_RELAY_IDLE_EXIT_MS: '400' });
  const one = await open();
  const pid = one.hello.pid;
  const home = { home: true };
  // No session is needed: the folder is the relay's own home.
  const first = await one.client.request('terminal_open', { ...home, cols: 80, rows: 24 });
  const second = await one.client.request('terminal_open', { ...home, cols: 80, rows: 24 });
  assert.notEqual(first.terminalId, second.terminalId, 'several per host');
  assert.equal(first.sessionId, undefined);
  assert.equal(first.home, true);
  await waitFor(() => one.text(first.terminalId).includes('$ '), { message: 'the first prompt' });
  // macOS: the temp home sits under /var, a link to /private/var, so pwd may print either.
  assert.ok([fixture.home, fs.realpathSync(fixture.home)].includes(await run(one, home, first.terminalId, 'pwd')));
  // Its output and exit carry home: true, never a session ID.
  const seen = [];
  one.client.on('terminal', (message) => seen.push(message));
  await run(one, home, first.terminalId, 'echo hi');
  assert.ok(seen.length > 0 && seen.every((message) => message.home === true && !('sessionId' in message)));
  // A session's requests never reach a host terminal, and a host request never reaches a session's.
  await session(fixture, one, 'term-home-session');
  const sessionTerminal = await one.client.request('terminal_open', { sessionId: 'term-home-session', cols: 80, rows: 24 });
  await assert.rejects(one.client.request('terminal_input', { sessionId: 'term-home-session', terminalId: first.terminalId, data: 'x' }), /closed/u);
  await assert.rejects(one.client.request('terminal_input', { ...home, terminalId: sessionTerminal.terminalId, data: 'x' }), /closed/u);
  await assert.rejects(one.client.request('terminal_close', { sessionId: 'term-home-session', terminalId: second.terminalId }), /closed/u);
  const listed = (await one.client.request('terminal_list', home)).terminals;
  assert.deepEqual(listed.map((entry) => [entry.terminalId, entry.home, entry.sessionId]), [[first.terminalId, true, undefined], [second.terminalId, true, undefined]]);
  assert.deepEqual((await one.client.request('terminal_list', { sessionId: 'term-home-session' })).terminals.map((entry) => entry.terminalId), [sessionTerminal.terminalId]);
  assert.equal((await one.client.request('terminal_list', {})).terminals.length, 3);
  await one.client.request('terminal_close', { sessionId: 'term-home-session', terminalId: sessionTerminal.terminalId });
  await one.client.request('terminal_close', { ...home, terminalId: second.terminalId });
  // It outlives its client and keeps the relay running; a new client attaches to it.
  await one.client.request('terminal_input', { ...home, terminalId: first.terminalId, data: 'echo before-leaving\r' });
  await waitFor(() => one.text(first.terminalId).includes('before-leaving\r\n'));
  await one.close();
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.ok(alive(pid), 'still running with a host terminal open and no client');
  const again = await open();
  assert.equal(again.hello.pid, pid);
  const attached = await again.client.request('terminal_attach', { ...home, terminalId: first.terminalId });
  assert.equal(attached.home, true);
  assert.match(attached.data, /before-leaving/u);
  assert.ok([fixture.home, fs.realpathSync(fixture.home)].includes(await run(again, home, first.terminalId, 'pwd')));
  await again.client.request('terminal_close', { ...home, terminalId: first.terminalId });
  await again.close();
  await waitFor(() => !alive(pid), { timeout: 5_000, message: 'the relay shut down once idle' });
});

test('T6.2: a terminal survives its client, and attach replays the last 256 KiB before live output', async (t) => {
  const { fixture, open } = await setup(t);
  const first = await open();
  await session(fixture, first, 'term-replay');
  const { terminalId } = await first.client.request('terminal_open', { sessionId: 'term-replay', cols: 80, rows: 24 });
  // 400 KB of numbered lines, then a counter that keeps going after the client leaves.
  await run(first, 'term-replay', terminalId, "seq -f 'line %06g' 1 40000", 20_000);
  await first.client.request('terminal_input', { sessionId: 'term-replay', terminalId, data: 'for i in $(seq 1000); do echo "count $i"; sleep 0.2; done\r' });
  await waitFor(() => first.text(terminalId).includes('count 2'));
  await first.close();
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  const second = await open();
  const listed = (await second.client.request('terminal_list', { sessionId: 'term-replay' })).terminals;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].terminalId, terminalId);
  assert.equal(listed[0].attached, 0);
  const attached = await second.client.request('terminal_attach', { sessionId: 'term-replay', terminalId });
  assert.ok(attached.data.length <= 256 * 1024 && attached.data.length > 200 * 1024, `replay size ${attached.data.length}`);
  assert.doesNotMatch(attached.data, /line 000001\r/u, 'the oldest output was dropped');
  assert.match(attached.data, /line 040000\r\n/u);
  assert.match(attached.data, /^line \d{6}\r\n/u, 'the replay starts at a line boundary');
  const lastReplayed = Math.max(...[...attached.data.matchAll(/count (\d+)/gu)].map((match) => Number(match[1])));
  assert.ok(lastReplayed >= 5, `counted on while detached (${lastReplayed})`);
  // Live output continues right after the replay, with nothing missing or repeated.
  await waitFor(() => /count \d+/u.test(second.text(terminalId)));
  const firstLive = Number(/count (\d+)/u.exec(second.text(terminalId))[1]);
  assert.equal(firstLive, lastReplayed + 1);
  await second.client.request('terminal_close', { sessionId: 'term-replay', terminalId });
});

test('T6.3: an open terminal keeps the relay from idle shutdown; closing the last lets it shut down', async (t) => {
  const { fixture, open } = await setup(t, { RAILYARD_RELAY_IDLE_EXIT_MS: '400' });
  const first = await open();
  await session(fixture, first, 'term-idle');
  const pid = first.hello.pid;
  const { terminalId } = await first.client.request('terminal_open', { sessionId: 'term-idle', cols: 80, rows: 24 });
  await first.close();
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.ok(alive(pid), 'still running with a terminal open and no client');
  const second = await open();
  assert.equal(second.hello.pid, pid);
  await second.client.request('terminal_close', { sessionId: 'term-idle', terminalId });
  assert.deepEqual((await second.client.request('terminal_list', {})).terminals, []);
  await second.close();
  await waitFor(() => !alive(pid), { timeout: 5_000, message: 'the relay shut down once idle' });
  assert.equal(daemonPid(fixture.home), null);
});

test('T6.3: a newer relay version does not replace a relay with an open terminal', async (t) => {
  const { fixture, open } = await setup(t);
  const first = await open();
  await session(fixture, first, 'term-keep');
  const { terminalId } = await first.client.request('terminal_open', { sessionId: 'term-keep', cols: 80, rows: 24 });
  const second = watch(await connectLocal(fixture, { hello: false }));
  t.after(second.close);
  const hello = await second.client.hello('9.9.9');
  assert.equal(hello.pid, first.hello.pid, 'the running relay stays');
  assert.equal((await second.client.request('terminal_list', {})).terminals[0].terminalId, terminalId);
});

test('T6.6: two clients on one terminal both see its output, and input from either reaches it', async (t) => {
  const { fixture, open } = await setup(t);
  const one = await open();
  const two = await open();
  await session(fixture, one, 'term-two');
  const { terminalId } = await one.client.request('terminal_open', { sessionId: 'term-two', cols: 80, rows: 24 });
  await two.client.request('terminal_attach', { sessionId: 'term-two', terminalId });
  assert.equal((await one.client.request('terminal_list', { sessionId: 'term-two' })).terminals[0].attached, 2);
  await one.client.request('terminal_input', { sessionId: 'term-two', terminalId, data: 'echo "from"-one\r' });
  await waitFor(() => one.text(terminalId).includes('from-one\r\n') && two.text(terminalId).includes('from-one\r\n'));
  await two.client.request('terminal_input', { sessionId: 'term-two', terminalId, data: 'echo "from"-two\r' });
  await waitFor(() => one.text(terminalId).includes('from-two\r\n') && two.text(terminalId).includes('from-two\r\n'));
  // A client that stops acknowledging holds the terminal back; detaching it lets output go on.
  await two.client.request('terminal_detach', { sessionId: 'term-two', terminalId });
  await one.client.request('terminal_input', { sessionId: 'term-two', terminalId, data: 'echo "only"-one\r' });
  await waitFor(() => one.text(terminalId).includes('only-one\r\n'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!two.text(terminalId).includes('only-one'), 'a detached client gets nothing');
});

test('T6.6: a terminal closed by one client ends for the other as closed, not as a failed shell', async (t) => {
  const { fixture, open } = await setup(t);
  const one = await open();
  const two = await open();
  await session(fixture, one, 'term-close');
  const { terminalId } = await one.client.request('terminal_open', { sessionId: 'term-close', cols: 80, rows: 24 });
  await two.client.request('terminal_attach', { sessionId: 'term-close', terminalId });
  await waitFor(() => one.text(terminalId).includes('$'));
  assert.deepEqual(await one.client.request('terminal_close', { sessionId: 'term-close', terminalId }), { closed: true });
  await waitFor(() => two.exits.has(terminalId));
  // Railyard keeps a tab whose shell ended with a non-zero code (C1): the other window's tab
  // must close, as the closing window's does.
  assert.deepEqual({ exitCode: two.exits.get(terminalId).exitCode, signal: two.exits.get(terminalId).signal }, { exitCode: null, signal: 'SIGHUP' });
});

test('T6.4 and T6.5: git status, diff, commit and push run in the session folder; nothing is logged', async (t) => {
  const { fixture, open } = await setup(t);
  const one = await open();
  await session(fixture, one, 'git-session');
  const env = { ...process.env, HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const project = fs.realpathSync(fixture.project);
  const origin = join(fixture.root, 'origin.git');
  // A folder that is not a repository yet.
  assert.deepEqual(await one.client.request('git_status', { sessionId: 'git-session' }), { repo: false });
  git(fixture.root, 'init', '-q', '--bare', origin);
  git(project, 'init', '-q');
  git(project, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(join(project, 'README.md'), 'hello\n');
  git(project, 'add', '-A');
  git(project, 'commit', '-q', '-m', 'Initial');
  git(project, 'push', '-q', '-u', 'origin', 'main');
  git(project, 'checkout', '-q', '-b', 'feature');
  const MARKER = 'RELAY-DIFF-MARKER-7d1e';
  fs.writeFileSync(join(project, 'README.md'), `hello\n${MARKER}\n`);
  fs.writeFileSync(join(project, 'new.txt'), 'new file\n');
  fs.writeFileSync(join(project, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(join(project, 'ignored.txt'), 'ignore me\n');

  const status = await one.client.request('git_status', { sessionId: 'git-session' });
  assert.equal(status.repo, true);
  assert.equal(status.branch, 'feature');
  assert.equal(status.upstream, null);
  assert.equal(status.changes, 3);
  assert.equal(status.base.name, 'main', 'no origin/HEAD in this clone, so main');
  const uncommitted = await one.client.request('git_diff', { sessionId: 'git-session', view: 'uncommitted' });
  assert.deepEqual(uncommitted.files.map((file) => file.path).sort(), ['.gitignore', 'README.md', 'new.txt']);
  assert.ok(JSON.stringify(uncommitted).includes(MARKER), 'the diff has the change');
  const branches = await one.client.request('git_branches', { sessionId: 'git-session' });
  assert.deepEqual(branches.local.sort(), ['feature', 'main']);
  await assert.rejects(one.client.request('git_status', { sessionId: 'git-session', base: 'a..b' }), (error) => error.code === 'invalid_branch');

  const message = `feat: say "hi" $(touch pwned) \`id\`\n\nBody ${MARKER}-MESSAGE\n`;
  const committed = await one.client.request('git_commit', { sessionId: 'git-session', message });
  assert.equal(committed.result, 'committed');
  assert.equal(git(project, 'log', '-1', '--format=%B'), `${message}\n`);
  assert.ok(!fs.existsSync(join(project, 'pwned')));
  assert.equal(git(project, 'ls-files', 'ignored.txt'), '', 'ignored files stay out');
  assert.equal((await one.client.request('git_commit', { sessionId: 'git-session', message: 'again' })).result, 'nothing_to_commit');
  const unpushed = await one.client.request('git_diff', { sessionId: 'git-session', view: 'unpushed' });
  assert.equal(unpushed.commits.length, 1);
  const pushed = await one.client.request('git_push', { sessionId: 'git-session' });
  assert.deepEqual({ result: pushed.result, setUpstream: pushed.setUpstream, remoteBranch: pushed.remoteBranch }, { result: 'pushed', setUpstream: true, remoteBranch: 'feature' });
  assert.equal(git(origin, 'rev-parse', 'feature'), git(project, 'rev-parse', 'HEAD'));
  assert.equal((await one.client.request('git_status', { sessionId: 'git-session' })).upstream, 'origin/feature');
  const branch = await one.client.request('git_diff', { sessionId: 'git-session', view: 'branch' });
  assert.ok(branch.files.some((file) => file.path === 'new.txt'));
  // A rejected (non-fast-forward) push says so.
  const other = join(fixture.root, 'other');
  git(fixture.root, 'clone', '-q', '-b', 'feature', origin, other);
  fs.writeFileSync(join(other, 'other.txt'), 'x\n');
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'Other');
  git(other, 'push', '-q');
  fs.writeFileSync(join(project, 'mine.txt'), 'y\n');
  await one.client.request('git_commit', { sessionId: 'git-session', message: 'Mine' });
  await assert.rejects(one.client.request('git_push', { sessionId: 'git-session' }), (error) => error.code === 'rejected');

  // A terminal's input and output, a diff and a commit message reach no relay file.
  const { terminalId } = await one.client.request('terminal_open', { sessionId: 'git-session', cols: 80, rows: 24 });
  assert.equal(await run(one, 'git-session', terminalId, `echo "RELAY-TERMINAL"-"MARKER-55"; echo RELAY-TYPED-MARKER-55 >/dev/null`), 'RELAY-TERMINAL-MARKER-55');
  for (const file of relayFiles(fixture.home)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const marker of [MARKER, 'RELAY-TERMINAL', 'RELAY-TYPED-MARKER', 'say "hi"']) assert.ok(!text.includes(marker), `${marker} is not in ${file}`);
  }
});

test('a Pi update holds the relay: refused while any Pi work runs, and no Pi work starts while held', async (t) => {
  const agent = await fs.promises.mkdtemp(join(require('node:os').tmpdir(), 'railyard-side-agent-'));
  t.after(() => fs.promises.rm(agent, { recursive: true, force: true }));
  const { fixture, open } = await setup(t, { PI_CODING_AGENT_DIR: agent, RAILYARD_FAKE_COMMIT_DELAY_MS: '1500' });
  const one = await open();
  await session(fixture, one, 'hold-session');
  const env = { ...process.env, HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['init', '-q'], { cwd: fs.realpathSync(fixture.project), env });
  fs.writeFileSync(join(fixture.project, 'a.txt'), 'x\n');
  // A commit message being written is Pi at work, though no session turn runs.
  const writing = one.client.request('commit_message', { sessionId: 'hold-session', requestId: 'request-hold-1' }, 30_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await one.client.request('pi_busy'), { busy: true });
  const updater = await open();
  assert.deepEqual(await updater.client.request('pi_hold'), { held: false });
  await writing;
  assert.deepEqual(await one.client.request('pi_busy'), { busy: false });
  assert.deepEqual(await updater.client.request('pi_hold'), { held: true });
  // While held, nothing starts Pi work.
  const refused = (error) => error.code === 'pi_updating' && /Pi is being updated on this host/u.test(error.message);
  await assert.rejects(one.client.request('prompt', { sessionId: 'hold-session', turnId: 'turn-h1', message: 'Hello', modelId: MODEL, thinkingLevel: 'low' }), refused);
  await assert.rejects(one.client.request('commit_message', { sessionId: 'hold-session', requestId: 'request-hold-2' }), refused);
  await assert.rejects(one.client.request('test_pi', {}), refused);
  assert.deepEqual(await one.client.request('pi_hold'), { held: false }, 'one holder at a time');
  // The update's connection closing lets go.
  await updater.close();
  await waitFor(async () => (await one.client.request('pi_hold').catch(() => null))?.held === true, { message: 'the hold ends with its connection' });
  await one.close();
  const two = await open();
  assert.deepEqual(await two.client.request('prompt', { sessionId: 'hold-session', turnId: 'turn-h2', message: 'Hello', modelId: MODEL, thinkingLevel: 'low' }), { accepted: true });
});

test("Pi's host script: busy counts a commit message, and an update in place waits for Pi work and holds the relay while it runs", async (t) => {
  const { piHostInput } = require('../electron/host-pi.cjs');
  const { PROTOCOL_VERSION } = require('./protocol.cjs');
  const agent = await fs.promises.mkdtemp(join(require('node:os').tmpdir(), 'railyard-side-agent-'));
  t.after(() => fs.promises.rm(agent, { recursive: true, force: true }));
  const { fixture, open } = await setup(t, { PI_CODING_AGENT_DIR: agent, RAILYARD_FAKE_COMMIT_DELAY_MS: '2000' });
  const one = await open();
  await session(fixture, one, 'update-session');
  execFileSync('git', ['init', '-q'], { cwd: fs.realpathSync(fixture.project), env: { ...process.env, HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1' } });
  fs.writeFileSync(join(fixture.project, 'a.txt'), 'x\n');
  // A Pi that updates itself: `update --self` takes a moment and leaves a mark.
  const managed = join(fixture.root, 'managed-pi');
  const mark = join(fixture.root, 'updated');
  fs.writeFileSync(managed, `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.99.0; exit 0; fi\nsleep 1.5\necho updated > '${mark}'\n`, { mode: 0o755 });
  const { spawn } = require('node:child_process');
  const hostScript = (op, args) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-', op, Buffer.from(JSON.stringify(args)).toString('base64url')], { env: { HOME: fixture.home, PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', () => resolve(out));
    child.stdin.end(piHostInput());
  });
  const writing = one.client.request('commit_message', { sessionId: 'update-session', requestId: 'request-upd-1' }, 30_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match(await hostScript('busy', { protocol: PROTOCOL_VERSION }), /^busy=yes$/mu);
  // Checked again by the update itself, right before it changes anything.
  assert.match(await hostScript('update-managed', { node: process.execPath, pi: managed, protocol: PROTOCOL_VERSION }), /^result=pi_busy$/mu);
  assert.equal(fs.existsSync(mark), false, 'Pi was not updated while it worked');
  await writing;
  assert.match(await hostScript('busy', { protocol: PROTOCOL_VERSION }), /^busy=no$/mu);
  const updating = hostScript('update-managed', { node: process.execPath, pi: managed, protocol: PROTOCOL_VERSION });
  const relayLog = () => fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'relay.log'), 'utf8');
  await waitFor(() => relayLog().includes('Pi update started'), { message: 'the update holds the relay' });
  await assert.rejects(one.client.request('prompt', { sessionId: 'update-session', turnId: 'turn-u1', message: 'Hello', modelId: MODEL, thinkingLevel: 'low' }), (error) => error.code === 'pi_updating');
  assert.match(await updating, /^result=ok$/mu);
  assert.equal(fs.existsSync(mark), true);
  await waitFor(async () => (await one.client.request('prompt', { sessionId: 'update-session', turnId: 'turn-u2', message: 'Hello', modelId: MODEL, thinkingLevel: 'low' }).catch(() => null))?.accepted === true, { message: 'Pi work starts again after the update' });
});

test('a commit_message_cancel sent right after its request is not lost', async (t) => {
  const agent = await fs.promises.mkdtemp(join(require('node:os').tmpdir(), 'railyard-side-agent-'));
  t.after(() => fs.promises.rm(agent, { recursive: true, force: true }));
  const { fixture, open } = await setup(t, { PI_CODING_AGENT_DIR: agent, RAILYARD_FAKE_COMMIT_DELAY_MS: '20000' });
  const one = await open();
  await session(fixture, one, 'early-cancel');
  const env = { ...process.env, HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1' };
  const project = fs.realpathSync(fixture.project);
  execFileSync('git', ['init', '-q'], { cwd: project, env });
  fs.writeFileSync(join(project, 'a.txt'), 'x\n');
  const started = Date.now();
  const pending = one.client.request('commit_message', { sessionId: 'early-cancel', requestId: 'request-early-1' }, 30_000);
  // Sent at once: the relay gets it while it is still looking up the session's folder.
  const cancel = one.client.request('commit_message_cancel', { requestId: 'request-early-1' });
  assert.deepEqual(await cancel, { cancelled: true });
  await assert.rejects(pending, (error) => error.code === 'cancelled');
  assert.ok(Date.now() - started < 10_000, 'without waiting for Pi');
});

test('T5.4 via the relay: commit_message runs Pi on the host with the session model, and can be cancelled', async (t) => {
  const agent = await fs.promises.mkdtemp(join(require('node:os').tmpdir(), 'railyard-side-agent-'));
  t.after(() => fs.promises.rm(agent, { recursive: true, force: true }));
  const { fixture, open } = await setup(t, { PI_CODING_AGENT_DIR: agent, RAILYARD_FAKE_COMMIT_DELAY_MS: '1500' });
  const one = await open();
  await session(fixture, one, 'ai-session');
  const env = { ...process.env, HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1' };
  const project = fs.realpathSync(fixture.project);
  execFileSync('git', ['init', '-q'], { cwd: project, env });
  fs.writeFileSync(join(project, 'a.txt'), 'AI-DIFF-MARKER\n');
  // Cancel stops the Pi call.
  const pending = one.client.request('commit_message', { sessionId: 'ai-session', requestId: 'request-cancel-1' }, 30_000);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(await one.client.request('commit_message_cancel', { requestId: 'request-cancel-1' }), { cancelled: true });
  await assert.rejects(pending, (error) => error.code === 'cancelled');
  const { message } = await one.client.request('commit_message', { sessionId: 'ai-session', requestId: 'request-write-1' }, 30_000);
  assert.equal(message, 'feat: update the project files\n\nWritten by the fake Pi from 1 changed file.');
  assert.ok(!fs.existsSync(join(agent, 'sessions', 'railyard-fake-commit')), 'no Pi session file');
  for (const file of relayFiles(fixture.home)) assert.ok(!fs.readFileSync(file, 'utf8').includes('AI-DIFF-MARKER') && !fs.readFileSync(file, 'utf8').includes('Written by the fake Pi'), file);
  // The chat's event log has nothing new: no turn was started.
  assert.ok(!fs.existsSync(join(fixture.home, '.railyard', 'relay', 'sessions', 'ai-session', 'events.jsonl'))
    || fs.readFileSync(join(fixture.home, '.railyard', 'relay', 'sessions', 'ai-session', 'events.jsonl'), 'utf8').trim() === '');
});

test('T6 through the fake ssh: SshHost reaches a terminal and git on the host', async (t) => {
  const { makeSshFixture } = require('../tests/ssh-helpers.cjs');
  const { SshHost } = require('../electron/ssh-host.cjs');
  const ssh = await makeSshFixture();
  t.after(() => ssh.cleanup());
  const host = new SshHost({ id: 'h1', alias: 'dev@side-host', relay: ssh.relay, env: ssh.env, sshPath: join(ssh.bin, 'ssh') });
  t.after(() => host.close());
  const result = await host.connect();
  assert.deepEqual(result.hello.features, ['terminals', 'git', 'use_pi', 'shell_env', 'test_pi', 'rename_session', 'home_terminals', 'session_commands', 'pi_commands']);
  const home = ssh.home('dev@side-host');
  fs.mkdirSync(join(home, 'work'));
  await host.request('start_session', { sessionId: 'ssh-session', cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  const output = new Map();
  host.on('terminal', (message) => {
    if (message.event === 'data') output.set(message.terminalId, (output.get(message.terminalId) ?? '') + message.data);
  });
  const { terminalId } = await host.request('terminal_open', { sessionId: 'ssh-session', cols: 90, rows: 20 });
  await host.request('terminal_input', { sessionId: 'ssh-session', terminalId, data: 'echo "at:$(pwd):$(tput cols)"\r' });
  await waitFor(() => (output.get(terminalId) ?? '').includes(`at:${fs.realpathSync(join(home, 'work'))}:90`), { message: 'pwd and size on the host' });
  assert.deepEqual(await host.request('git_status', { sessionId: 'ssh-session' }), { repo: false });
  await host.request('terminal_close', { sessionId: 'ssh-session', terminalId });
});

test('the ring buffer is never cut between the two halves of an emoji', () => {
  const { RelayTerminals } = require('./terminals.cjs');
  const terminals = new RelayTerminals({ send: () => {}, backend: { spawn: () => { throw new Error('not used'); } }, ringLimit: 10 });
  for (let start = 0; start < 12; start++) {
    const record = { ring: [], ringSize: 0 };
    // The emoji's two UTF-16 units sit at every position across the cut.
    terminals.remember(record, `${'a'.repeat(start)}😀${'b'.repeat(12 - start)}`);
    const kept = record.ring.join('');
    assert.ok(kept.isWellFormed(), `start ${start}: ${JSON.stringify(kept)}`);
    assert.equal(record.ringSize, kept.length);
    assert.ok(kept.length <= 10);
    terminals.remember(record, '😀');
    assert.ok(record.ring.join('').isWellFormed());
  }
});

// macOS: BSD `script` refuses a pipe as its input, so the relay there runs terminals with the
// node-pty Railyard installed in the node-pty folder next to its script; Linux keeps `script`.
test('the relay picks its terminal backend by platform: node-pty next to the relay on macOS, script on Linux', async (t) => {
  const { RelayTerminals, relayTerminalBackend, terminalPlatform } = require('./terminals.cjs');
  const darwin = relayTerminalBackend({ platform: 'darwin', script: '/home/me/.railyard/relay/1.0.0-abc/railyard-relay.cjs' });
  assert.equal(darwin.name, 'node-pty');
  assert.equal(darwin.modulePath, '/home/me/.railyard/relay/1.0.0-abc/node-pty');
  assert.equal(relayTerminalBackend({ platform: 'linux', script: '/x/railyard-relay.cjs' }).name, 'script');
  assert.equal(terminalPlatform({ RAILYARD_RELAY_TERMINAL_PLATFORM: 'darwin' }), 'darwin');
  assert.equal(terminalPlatform({ RAILYARD_RELAY_TERMINAL_PLATFORM: 'win32' }), process.platform);
  assert.equal(terminalPlatform({}), process.platform);

  // An injected "node-pty" next to a relay script: the darwin relay loads it from there and
  // starts the login shell with it.
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-pty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, 'node-pty'));
  fs.writeFileSync(join(root, 'node-pty', 'package.json'), '{"main":"./index.js"}');
  fs.writeFileSync(join(root, 'node-pty', 'index.js'), `exports.calls = [];
exports.spawn = (file, args, options) => {
  exports.calls.push({ file, args, cwd: options.cwd, cols: options.cols, rows: options.rows });
  return { pid: 999999997, write() {}, resize() {}, pause() {}, resume() {}, kill() {}, onData() {}, onExit() {} };
};`);
  const terminals = new RelayTerminals({ send: () => {}, env: { PATH: '/usr/bin:/bin', HOME: root, SHELL: '/bin/sh', RAILYARD_RELAY_TERMINAL_PLATFORM: 'darwin' }, script: join(root, 'railyard-relay.cjs') });
  assert.equal(terminals.service.backend.name, 'node-pty');
  await terminals.open(null, 'pty-session', root, 81, 23);
  assert.deepEqual(require(join(root, 'node-pty')).calls, [{ file: '/bin/sh', args: ['-l'], cwd: root, cols: 81, rows: 23 }]);
  terminals.service.terminals.clear();
  terminals.records.clear();
  const linux = new RelayTerminals({ send: () => {}, env: { RAILYARD_RELAY_TERMINAL_PLATFORM: 'linux' }, script: join(root, 'railyard-relay.cjs') });
  assert.equal(linux.service.backend.name, 'script');
});

test('a macOS relay whose node-pty is missing says so when a terminal opens', async (t) => {
  const { fixture, open } = await setup(t, { RAILYARD_RELAY_TERMINAL_PLATFORM: 'darwin' });
  fs.rmSync(join(fixture.root, 'relay-bundle', 'node-pty'), { recursive: true, force: true });
  const one = await open();
  await session(fixture, one, 'term-nopty');
  await assert.rejects(one.client.request('terminal_open', { sessionId: 'term-nopty', cols: 80, rows: 24 }), (error) => {
    assert.match(error.message, /^Terminals need node-pty on this host, and the copy Railyard installed with its relay \(.*relay-bundle\/node-pty\) could not be loaded: .+ Remove Railyard from this host/u);
    return true;
  });
});
