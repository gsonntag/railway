// T6 in Railyard main: remote sessions' terminals:* and git:* requests go through HostRegistry to
// the relay on the session's host (the fake ssh runs it locally in a temporary home).
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { RemoteTerminals } = require('./remote-terminals.cjs');
const { createTerminalHandlers } = require('./terminal-handlers.cjs');
const { createGitHandlers, createCommitMessageHandlers } = require('./git-handlers.cjs');
const { createLocalHandlers } = require('./ipc-handlers.cjs');
const { makeSshFixture, testRelay } = require('../tests/ssh-helpers.cjs');

const MODEL = 'test/test-model';
const HOST = '44444444-4444-4444-8444-444444444444';

async function waitFor(check, timeout = 10_000, message = 'Timed out.') {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function setup(t, env = {}, { alias = 'dev@term-host', relay } = {}) {
  const fixture = await makeSshFixture(env);
  if (relay) fixture.relay = relay;
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  fs.writeFileSync(join(userData, 'hosts.json'), JSON.stringify({ version: 1, hosts: [{ id: HOST, kind: 'ssh', label: 'Term host', alias, autoReconnect: false }] }));
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env: fixture.env, executablePath: join(fixture.root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, retryBaseMs: 50, retryMaxMs: 400, idleMs: 60_000 });
  registry.load();
  t.after(async () => { await registry.close(); await fixture.cleanup(); });
  const home = fixture.home(alias);
  // A quiet prompt and a git identity in the host's home.
  fs.mkdirSync(join(home, 'work'), { recursive: true });
  fs.writeFileSync(join(home, '.bash_profile'), "PS1='$ '\nunset HISTFILE\n");
  fs.writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Host User\n\temail = host@example.com\n[init]\n\tdefaultBranch = main\n');
  await registry.connect(HOST);
  await registry.startSession({ sessionId: 'remote-term', hostId: HOST, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  // Windows: each records the terminals:event messages main sends it.
  const windows = new Map();
  const remote = new RemoteTerminals({ hosts: registry, emit: (owner, event) => windows.get(owner).push(event) });
  const local = { open: () => { throw new Error('local terminal opened'); } };
  const handlers = createTerminalHandlers({ terminals: local, store, server: localServer, remote });
  const window = () => {
    const owner = {};
    windows.set(owner, []);
    const text = (terminalId) => windows.get(owner).filter((event) => event.terminalId === terminalId && event.type === 'data').map((event) => event.data).join('');
    // A window draws and acknowledges output as it arrives.
    const ack = setInterval(() => {
      for (const event of windows.get(owner).splice(0)) {
        (owner.seen ??= []).push(event);
        if (event.type === 'data') handlers['terminals:ack'](owner, event.terminalId, event.data.length).catch(() => {});
      }
    }, 10);
    t.after(() => clearInterval(ack));
    const seen = (terminalId) => (owner.seen ?? []).filter((event) => event.terminalId === terminalId);
    return { owner, text: (terminalId) => seen(terminalId).filter((event) => event.type === 'data').map((event) => event.data).join('') + text(terminalId), seen };
  };
  return { fixture, userData, store, registry, remote, handlers, window, home };
}

test('T6.1: a remote session terminal opens on its host, in its folder, through the terminals:* handlers', async (t) => {
  const { handlers, window, home, registry } = await setup(t);
  const one = window();
  const { terminalId } = await handlers['terminals:open'](one.owner, 'remote-term', 90, 20);
  // The shell's first prompt reaches the window even when it beats the open reply.
  await waitFor(() => one.text(terminalId).includes('$ '));
  await handlers['terminals:input'](one.owner, terminalId, 'echo "at:$(pwd):$(tput cols)"\r');
  await waitFor(() => one.text(terminalId).includes(`at:${fs.realpathSync(join(home, 'work'))}:90`));
  await handlers['terminals:resize'](one.owner, terminalId, 50, 20);
  await waitFor(async () => {
    await handlers['terminals:input'](one.owner, terminalId, 'echo "cols:$(tput cols)"\r');
    await new Promise((resolve) => setTimeout(resolve, 150));
    return one.text(terminalId).includes('cols:50');
  });
  // A large paste arrives whole, in order. macOS's bash 3.2 redraws a long line slowly (150,000
  // characters at 50 columns take about a minute, all of them arriving), so it gets a shorter one.
  const size = process.platform === 'darwin' ? 30_000 : 150_000;
  const paste = 'x'.repeat(size);
  await handlers['terminals:input'](one.owner, terminalId, `printf '%s' '${paste}' | wc -c\r`);
  await waitFor(() => new RegExp(`[\\r\\n]\\s*${size}\\r\\n`, 'u').test(one.text(terminalId)), 30_000);
  // Another window cannot type into it without attaching.
  const other = window();
  await assert.rejects(handlers['terminals:input'](other.owner, terminalId, 'x'), /closed/u);
  assert.equal(await handlers['terminals:busy'](one.owner, terminalId), false);
  // A window showing the terminal keeps the host connected, even with no session of it open.
  const host = registry.remote(HOST);
  registry.held.delete(HOST);
  registry.openSession(null);
  assert.equal(registry.wanted(host), true);
  assert.deepEqual(await handlers['terminals:close'](one.owner, terminalId), { closed: true });
  assert.equal(registry.wanted(host), false);
  assert.deepEqual(await handlers['terminals:list'](one.owner, 'remote-term'), { terminals: [] });
});

// macOS hosts: BSD `script` cannot run a terminal from the relay (its input is a pipe), so the
// relay there runs terminals with the node-pty Railyard uploads next to it.
test('a macOS host gets node-pty next to its relay, and its terminals run on it', async (t) => {
  const relay = testRelay();
  const { handlers, window, home, fixture } = await setup(t, {}, { alias: 'dev@darwin-term', relay });
  const versionDir = join(fixture.relayDir('dev@darwin-term'), relay.version);
  const spawnHelper = join(versionDir, 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper');
  assert.equal(fs.statSync(spawnHelper).mode & 0o777, 0o755, 'spawn-helper is executable');
  const one = window();
  const { terminalId } = await handlers['terminals:open'](one.owner, 'remote-term', 90, 20);
  await waitFor(() => one.text(terminalId).includes('$ '));
  await handlers['terminals:input'](one.owner, terminalId, '[ -t 0 ] && echo "at:$(pwd):$(tput cols):tty"\r');
  await waitFor(() => one.text(terminalId).includes(`at:${fs.realpathSync(join(home, 'work'))}:90:tty`));
  await handlers['terminals:resize'](one.owner, terminalId, 50, 20);
  await waitFor(async () => {
    await handlers['terminals:input'](one.owner, terminalId, 'echo "cols:$(tput cols)"\r');
    await new Promise((resolve) => setTimeout(resolve, 150));
    return one.text(terminalId).includes('cols:50');
  });
  await handlers['terminals:input'](one.owner, terminalId, 'exit 3\r');
  await waitFor(() => one.seen(terminalId).find((event) => event.type === 'exit' && event.exitCode === 3));
});

test('T6.2 and T6.6: a remote terminal survives its window, reattaches with recent output, and two windows share it', async (t) => {
  const { handlers, window, registry, remote, userData } = await setup(t);
  const first = window();
  const { terminalId } = await handlers['terminals:open'](first.owner, 'remote-term', 80, 24);
  await handlers['terminals:input'](first.owner, terminalId, 'for i in $(seq 1000); do echo "count $i"; sleep 0.1; done\r');
  await waitFor(() => first.text(terminalId).includes('count 3'));
  // The window goes away (reload, quit): the shell keeps running on the host.
  remote.closeOwner(first.owner);
  assert.equal(remote.has(terminalId), false);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const second = window();
  const listed = await handlers['terminals:list'](second.owner, 'remote-term');
  assert.deepEqual(listed.terminals.map((entry) => entry.terminalId), [terminalId]);
  const attached = await handlers['terminals:attach'](second.owner, 'remote-term', terminalId);
  assert.match(attached.data, /count 1\r\n/u);
  const replayedUpTo = Math.max(...[...attached.data.matchAll(/count (\d+)/gu)].map((match) => Number(match[1])));
  assert.ok(replayedUpTo >= 6, `kept counting while detached (${replayedUpTo})`);
  await waitFor(() => second.text(terminalId).includes(`count ${replayedUpTo + 1}\r\n`));
  // A second window on the same terminal: both see live output, and either can type.
  const third = window();
  await handlers['terminals:attach'](third.owner, 'remote-term', terminalId);
  const mark = third.text(terminalId).length;
  await waitFor(() => /count \d+/u.test(third.text(terminalId).slice(mark)));
  await handlers['terminals:input'](third.owner, terminalId, '\x03');
  await handlers['terminals:input'](second.owner, terminalId, 'echo "from"-second\r');
  await waitFor(() => second.text(terminalId).includes('from-second\r\n') && third.text(terminalId).includes('from-second\r\n'));

  // The connection drops and comes back: main attaches again and the windows get a replay.
  registry.disconnect(HOST);
  await waitFor(() => second.seen(terminalId).some((event) => event.type === 'disconnected'));
  await registry.connect(HOST);
  await waitFor(() => second.seen(terminalId).some((event) => event.type === 'replay' && event.data.includes('from-second')));
  await handlers['terminals:input'](second.owner, terminalId, 'echo "after"-reconnect\r');
  await waitFor(() => second.text(terminalId).includes('after-reconnect\r\n') && third.text(terminalId).includes('after-reconnect\r\n'));
  // Nothing typed or shown reached Railyard's files (hosts.json, the session cache).
  const files = [];
  const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) walk(path); else files.push(path); } };
  walk(userData);
  for (const file of files) assert.ok(!/count 3|from-second|after-reconnect/u.test(fs.readFileSync(file, 'utf8')), file);
  await handlers['terminals:close'](second.owner, terminalId);
});

test('T6.3: the host panel lists a host\'s open terminals and closes one', async (t) => {
  const { handlers, window, registry, store } = await setup(t);
  const one = window();
  const { terminalId } = await handlers['terminals:open'](one.owner, 'remote-term', 80, 24);
  const ipc = createLocalHandlers({ hosts: registry, store, chooseFolder: async () => null });
  const listed = await ipc['hosts:terminals'](HOST);
  assert.equal(listed.connected, true);
  assert.deepEqual(listed.terminals.map(({ terminalId: id, sessionId }) => ({ id, sessionId })), [{ id: terminalId, sessionId: 'remote-term' }]);
  await assert.rejects(ipc['hosts:close-terminal'](HOST, '../x'), /Invalid terminal/u);
  assert.deepEqual(await ipc['hosts:close-terminal'](HOST, terminalId), { closed: true });
  await waitFor(() => one.seen(terminalId).some((event) => event.type === 'exit'));
  assert.deepEqual((await ipc['hosts:terminals'](HOST)).terminals, []);
  registry.disconnect(HOST);
  assert.deepEqual(await ipc['hosts:terminals'](HOST), { connected: false, terminals: [] });
});

test('E2: a host terminal opens in the host\'s home by host ID, survives its window, is listed and closed from the host page', async (t) => {
  const { handlers, window, registry, remote, store, home } = await setup(t);
  const one = window();
  const first = await handlers['terminals:open-home'](one.owner, HOST, 80, 24);
  const second = await handlers['terminals:open-home'](one.owner, HOST, 80, 24);
  assert.notEqual(first.terminalId, second.terminalId);
  await waitFor(() => one.text(first.terminalId).includes('$ '));
  await handlers['terminals:input'](one.owner, first.terminalId, 'echo "at:$(pwd)"\r');
  // macOS: the temp home sits under /var, a link to /private/var, so pwd may print either.
  await waitFor(() => [home, fs.realpathSync(home)].some((dir) => one.text(first.terminalId).includes(`at:${dir}\r`)));
  // A session's requests never name a host terminal.
  await assert.rejects(handlers['terminals:attach'](one.owner, 'remote-term', first.terminalId), /closed/u);
  assert.deepEqual((await handlers['terminals:list'](one.owner, 'remote-term')).terminals, []);
  // The host page's list has both, marked as host terminals.
  const ipc = createLocalHandlers({ hosts: registry, store, chooseFolder: async () => null });
  const listed = await ipc['hosts:terminals'](HOST);
  assert.deepEqual(listed.terminals.map((entry) => [entry.terminalId, entry.home, entry.sessionId]), [[first.terminalId, true, null], [second.terminalId, true, null]]);
  assert.deepEqual(await ipc['hosts:close-terminal'](HOST, second.terminalId), { closed: true });
  await waitFor(() => one.seen(second.terminalId).some((event) => event.type === 'exit'));
  // The window goes away: the shell keeps running, and a new window gets it back by host ID.
  await handlers['terminals:input'](one.owner, first.terminalId, 'echo "still"-here\r');
  await waitFor(() => one.text(first.terminalId).includes('still-here\r\n'));
  remote.closeOwner(one.owner);
  const two = window();
  const running = await handlers['terminals:list-home'](two.owner, HOST);
  assert.deepEqual(running.terminals.map((entry) => entry.terminalId), [first.terminalId]);
  const attached = await handlers['terminals:attach-home'](two.owner, HOST, first.terminalId);
  assert.match(attached.data, /still-here/u);
  // While shown, the host stays connected; output and exit reach the window.
  assert.equal(registry.wanted(registry.remote(HOST)), true);
  await handlers['terminals:input'](two.owner, first.terminalId, 'exit\r');
  await waitFor(() => two.seen(first.terminalId).some((event) => event.type === 'exit'));
  assert.deepEqual((await handlers['terminals:list-home'](two.owner, HOST)).terminals, []);
  // An older relay without host terminals gets a clear message.
  const host = registry.remote(HOST);
  host.ssh.hello = { ...host.ssh.hello, features: host.ssh.hello.features.filter((feature) => feature !== 'home_terminals') };
  await assert.rejects(handlers['terminals:open-home'](two.owner, HOST, 80, 24), /older version without host terminals/u);
  await assert.rejects(handlers['terminals:open-home'](two.owner, '55555555-5555-4555-8555-555555555555', 80, 24), /not in .*host list/u);
});

test('T6.4: git:* for a remote session runs on the host; AI messages come from Pi there', async (t) => {
  const { registry, store, home, userData } = await setup(t, { RAILYARD_FAKE_COMMIT_DELAY_MS: '20' });
  const localServer = registry.local.server;
  const git = createGitHandlers({ store, server: localServer, hosts: registry });
  const messages = createCommitMessageHandlers({ store, server: localServer, hosts: registry });
  const work = fs.realpathSync(join(home, 'work'));
  assert.deepEqual(await git['git:status']('remote-term'), { repo: false });
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const origin = join(home, 'origin.git');
  run(home, 'init', '-q', '--bare', origin);
  run(work, 'init', '-q');
  run(work, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(join(work, 'file.txt'), 'MAIN-CACHE-MARKER\n');
  const status = await git['git:status']('remote-term');
  assert.equal(status.repo, true);
  assert.equal(status.changes, 1);
  const diff = await git['git:diff']('remote-term', 'uncommitted');
  assert.deepEqual(diff.files.map((file) => file.path), ['file.txt']);
  await assert.rejects(git['git:diff']('remote-term', 'uncommitted', '--upload-pack=x'), /not a valid branch/u);
  const { message } = await messages['git:commit-message']({}, 'remote-term', 'request-remote-1');
  assert.match(message, /^feat: update the project files/u);
  assert.equal((await git['git:commit']('remote-term', message)).result, 'committed');
  const pushed = await git['git:push']('remote-term');
  assert.equal(pushed.result, 'pushed');
  assert.equal(run(origin, 'rev-parse', 'main'), run(work, 'rev-parse', 'HEAD'));
  // Railyard's cache never holds a diff or a commit message.
  for (const name of fs.readdirSync(join(userData, 'sessions'))) {
    const text = fs.readFileSync(join(userData, 'sessions', name), 'utf8');
    assert.ok(!text.includes('MAIN-CACHE-MARKER') && !text.includes('update the project files'), name);
  }
});

test('an older relay without terminals and git gets a clear "update the relay" message', async (t) => {
  const { handlers, window, registry, store } = await setup(t);
  const host = registry.remote(HOST);
  host.ssh.hello = { ...host.ssh.hello, features: undefined };
  const one = window();
  await assert.rejects(handlers['terminals:open'](one.owner, 'remote-term', 80, 24), /older version without terminals or the Diff tab.*disconnect and reconnect Term host/u);
  const git = createGitHandlers({ store, server: registry.local.server, hosts: registry });
  await assert.rejects(git['git:status']('remote-term'), /older version without terminals/u);
  // Disconnected: a message to reconnect, not a hang.
  registry.disconnect(HOST);
  await assert.rejects(git['git:status']('remote-term'), /not connected to Term host/u);
});

test('a large paste is split into pieces without cutting an emoji in two', async () => {
  const { MAX_TERMINAL_INPUT } = require('../relay/protocol.cjs');
  const { EventEmitter } = require('node:events');
  const sent = [];
  const host = { id: HOST, connected: true };
  const hosts = {
    panel: new EventEmitter(),
    panelHost: () => host,
    panelRequest: async () => ({ terminalId: 'A'.repeat(22) }),
    hostRequest: async (_host, type, params) => { if (type === 'terminal_input') sent.push(params.data); return {}; },
    scheduleIdle: () => {},
  };
  const remote = new RemoteTerminals({ hosts, emit: () => {} });
  const owner = {};
  const { terminalId } = await remote.open(owner, 'remote-term', 80, 24);
  for (const before of [MAX_TERMINAL_INPUT - 1, MAX_TERMINAL_INPUT - 2, MAX_TERMINAL_INPUT]) {
    sent.length = 0;
    const paste = `${'a'.repeat(before)}😀${'b'.repeat(10)}😀`;
    await remote.write(owner, terminalId, paste);
    assert.equal(sent.join(''), paste);
    for (const piece of sent) {
      assert.ok(piece.isWellFormed(), `a piece ends or starts inside an emoji (${before})`);
      assert.ok(piece.length > 0 && piece.length <= MAX_TERMINAL_INPUT);
    }
  }
});

test('A1: archiving a remote session closes its terminals on the host, so nothing keeps the relay running', async (t) => {
  const { store, registry, remote, handlers, window } = await setup(t);
  store.createSession({ id: 'remote-term', host: { kind: 'ssh', id: HOST }, title: 'Remote terminals', cwd: '/remote/work', modelId: MODEL, effort: 'low' });
  const one = window();
  const shown = await handlers['terminals:open'](one.owner, 'remote-term', 80, 24);
  const other = window();
  const detached = await handlers['terminals:open'](other.owner, 'remote-term', 80, 24);
  await waitFor(() => one.text(shown.terminalId).includes('$ ') && other.text(detached.terminalId).includes('$ '));
  await handlers['terminals:input'](one.owner, shown.terminalId, 'sleep 1000\r');
  await waitFor(() => handlers['terminals:busy'](one.owner, shown.terminalId));
  // The second window goes away: its terminal keeps running on the host, detached.
  remote.closeOwner(other.owner);
  assert.equal((await handlers['terminals:list'](one.owner, 'remote-term')).terminals.length, 2);

  const local = createLocalHandlers({ hosts: registry, store, chooseFolder: async () => null });
  await local['local:archive-session']('remote-term');
  assert.ok(store.get('remote-term').archivedAt);
  assert.deepEqual(await handlers['terminals:list'](one.owner, 'remote-term'), { terminals: [] }, 'both terminals were closed, the busy one too');
  // The window showing one gets its exit, and the host is no longer wanted for it.
  await waitFor(() => one.seen(shown.terminalId).some((event) => event.type === 'exit'));
  registry.held.delete(HOST);
  registry.openSession(null);
  assert.equal(registry.wanted(registry.hosts.get(HOST)), false);
  // A disconnected host is not contacted for it.
  registry.disconnect(HOST);
  assert.deepEqual(await registry.closeSessionTerminals('remote-term'), { closed: 0 });
  assert.equal(registry.hosts.get(HOST).status, 'disconnected');
  await local['local:unarchive-session']('remote-term');
  assert.equal(store.get('remote-term').archivedAt, undefined);
});

test('C2: a reattached remote terminal that exited is never attached or opened again, not after a reconnect either', async (t) => {
  const { handlers, window, registry, remote } = await setup(t);
  const host = registry.remote(HOST);
  // Every request main sends the relay, by type.
  const sent = [];
  const request = host.request.bind(host);
  host.request = (type, ...rest) => { sent.push(type); return request(type, ...rest); };
  const relayCount = async () => (await registry.hostRequest(host, 'terminal_list', {})).terminals.length;
  const first = window();
  const { terminalId } = await handlers['terminals:open'](first.owner, 'remote-term', 80, 24);
  await waitFor(() => first.text(terminalId).includes('$ '));
  // Railyard quits and comes back: the tab reattaches to the shell that kept running.
  remote.closeOwner(first.owner);
  const second = window();
  assert.deepEqual((await handlers['terminals:list'](second.owner, 'remote-term')).terminals.map((entry) => entry.terminalId), [terminalId]);
  await handlers['terminals:attach'](second.owner, 'remote-term', terminalId);
  await handlers['terminals:input'](second.owner, terminalId, 'exit\r');
  await waitFor(() => second.seen(terminalId).some((event) => event.type === 'exit' && event.exitCode === 0));
  assert.equal(await relayCount(), 0);
  const mark = sent.length;
  // A late attach for it (a stale tab, a list that raced the exit) is refused here, without
  // asking the host; and the host refuses it too.
  await assert.rejects(handlers['terminals:attach'](second.owner, 'remote-term', terminalId), /closed/u);
  assert.deepEqual(sent.slice(mark).filter((type) => /^terminal_(attach|open)$/u.test(type)), []);
  await assert.rejects(registry.hostRequest(host, 'terminal_attach', { sessionId: 'remote-term', terminalId }), (error) => error.code === 'unknown_terminal');
  // The connection drops and comes back: nothing is attached or opened again.
  const afterRefusal = sent.length;
  registry.disconnect(HOST);
  await registry.connect(HOST);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(sent.slice(afterRefusal).filter((type) => /^terminal_(attach|open)$/u.test(type)), []);
  assert.deepEqual(await handlers['terminals:list'](second.owner, 'remote-term'), { terminals: [] });
  assert.equal(await relayCount(), 0);
  // Nothing of it keeps the host connected (so the relay can shut down when idle).
  assert.equal(remote.has(terminalId), false);
  registry.held.delete(HOST);
  registry.openSession(null);
  assert.equal(registry.wanted(host), false);
});

test('C2: an exit that arrives while a window attaches leaves nothing tracked, and a stale list never names it', async () => {
  const { EventEmitter } = require('node:events');
  const terminalId = 'B'.repeat(22);
  const host = { id: HOST, connected: true };
  const sent = [];
  let finishAttach;
  let listed = [terminalId];
  const hosts = {
    panel: new EventEmitter(),
    panelHost: () => host,
    panelRequest: async (_sessionId, type) => {
      sent.push(type);
      if (type === 'terminal_list') return { terminals: listed.map((id) => ({ terminalId: id, sessionId: 'remote-term', createdAt: null, number: 1, attached: 1 })) };
      if (type === 'terminal_attach') return new Promise((resolve) => { finishAttach = resolve; });
      return {};
    },
    hostRequest: async (_host, type) => { sent.push(type); return {}; },
    scheduleIdle: () => {},
  };
  const events = [];
  const remote = new RemoteTerminals({ hosts, emit: (owner, event) => events.push([owner, event]) });
  const one = {};
  const two = {};
  // One window already shows it; a second attaches, and the shell exits meanwhile.
  const firstAttach = remote.attach(one, 'remote-term', terminalId);
  finishAttach({ data: '' });
  await firstAttach;
  const secondAttach = remote.attach(two, 'remote-term', terminalId);
  hosts.panel.emit('terminal', host, { type: 'terminal', event: 'exit', sessionId: 'remote-term', terminalId, exitCode: 0, signal: null });
  finishAttach({ data: '' });
  await secondAttach.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(remote.has(terminalId), false, 'no record is kept for an ended terminal');
  assert.equal(hosts.panelWants(HOST), false, 'it does not keep the host connected');
  assert.ok(events.some(([owner, event]) => owner === two && event.type === 'exit' && event.terminalId === terminalId), 'the attaching window learns it ended');
  // A list reply that was on its way when it ended no longer names it.
  assert.deepEqual(await remote.list('remote-term'), { terminals: [] });
  listed = [];
  // And it is never attached again.
  const before = sent.length;
  await assert.rejects(remote.attach(one, 'remote-term', terminalId), /closed/u);
  assert.equal(sent.length, before);
});

// The relay writes an attach's reply (the recent output) and then live output, in that order on
// one stream; the client marks where the reply was (event 'attached'). Live output after the
// reply that main handles before the reply's promise settles must come after the redraw.
function fakeHosts(host) {
  const { EventEmitter } = require('node:events');
  const attaches = [];
  return {
    attaches,
    panel: new EventEmitter(),
    panelHost: () => host,
    panelRequest: async (_sessionId, type) => (type === 'terminal_attach' ? new Promise((resolve) => attaches.push(resolve)) : {}),
    hostRequest: async (_host, type) => (type === 'terminal_attach' ? new Promise((resolve) => attaches.push(resolve)) : {}),
    scheduleIdle: () => {},
  };
}

test('output that follows an attach reply reaches a window that attaches while another shows the terminal', async () => {
  const terminalId = 'C'.repeat(22);
  const host = { id: HOST, connected: true, request: async () => ({}) };
  const hosts = fakeHosts(host);
  const events = [];
  const remote = new RemoteTerminals({ hosts, emit: (owner, event) => events.push([owner, event]) });
  const one = {};
  const two = {};
  const first = remote.attach(one, 'remote-term', terminalId);
  await new Promise((resolve) => setImmediate(resolve));
  hosts.attaches.shift()({ data: 'old' });
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  const second = remote.attach(two, 'remote-term', terminalId);
  await new Promise((resolve) => setImmediate(resolve));
  // In one chunk: output the ring already has, the reply, then new output.
  hosts.panel.emit('terminal', host, { type: 'terminal', event: 'data', sessionId: 'remote-term', terminalId, data: 'in-ring' });
  hosts.panel.emit('terminal', host, { type: 'terminal', event: 'attached', sessionId: 'remote-term', terminalId });
  hosts.panel.emit('terminal', host, { type: 'terminal', event: 'data', sessionId: 'remote-term', terminalId, data: 'after-reply' });
  hosts.attaches.shift()({ data: 'old in-ring' });
  assert.deepEqual(await second, { terminalId, data: 'old in-ring' });
  await new Promise((resolve) => setImmediate(resolve));
  const text = (owner) => events.filter(([who, event]) => who === owner && event.type === 'data').map(([, event]) => event.data).join('|');
  assert.equal(text(one), 'in-ring|after-reply');
  assert.equal(text(two), 'after-reply', 'the new window gets what came after its replay, once');
});

test('output that follows a reattach reply after a reconnect comes after the redraw, not before it', async () => {
  const terminalId = 'D'.repeat(22);
  const host = { id: HOST, connected: true, request: async () => ({}) };
  const hosts = fakeHosts(host);
  const events = [];
  const remote = new RemoteTerminals({ hosts, emit: (owner, event) => events.push([owner, event]) });
  const one = {};
  const attach = remote.attach(one, 'remote-term', terminalId);
  await new Promise((resolve) => setImmediate(resolve));
  hosts.attaches.shift()({ data: '' });
  await attach;
  hosts.panel.emit('dropped', host);
  hosts.panel.emit('connected', host);
  await new Promise((resolve) => setImmediate(resolve));
  hosts.panel.emit('terminal', host, { type: 'terminal', event: 'attached', sessionId: 'remote-term', terminalId });
  hosts.panel.emit('terminal', host, { type: 'terminal', event: 'data', sessionId: 'remote-term', terminalId, data: 'live-1' });
  hosts.attaches.shift()({ data: 'ring' });
  await new Promise((resolve) => setImmediate(resolve));
  hosts.panel.emit('terminal', host, { type: 'terminal', event: 'data', sessionId: 'remote-term', terminalId, data: 'live-2' });
  const seen = events.filter(([who, event]) => who === one && (event.type === 'data' || event.type === 'replay')).map(([, event]) => `${event.type}:${event.data}`);
  assert.deepEqual(seen, ['replay:ring', 'data:live-1', 'data:live-2']);
});
