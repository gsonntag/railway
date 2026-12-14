// Run by tests/fixture-cleanup.test.cjs in its own `node --test`: opens a terminal on a fake
// host's relay, then fails mid-way, the way a broken test leaves things. The parent checks that
// the fixture's cleanup still ended the fake host's relay daemon and the terminal's processes.
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { HostRegistry } = require('../../electron/hosts.cjs');
const { LocalServer } = require('../../electron/local-server.cjs');
const { RemoteTerminals } = require('../../electron/remote-terminals.cjs');
const { SessionStore } = require('../../electron/session-store.cjs');
const { createTerminalHandlers } = require('../../electron/terminal-handlers.cjs');
const { makeSshFixture } = require('../ssh-helpers.cjs');

const HOST = '55555555-5555-4555-8555-555555555555';

test('a test that fails with a remote terminal open', async (t) => {
  const fixture = await makeSshFixture();
  fs.writeFileSync(process.env.RAILYARD_LEAK_ROOT_OUT, fixture.root);
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  fs.writeFileSync(join(userData, 'hosts.json'), JSON.stringify({ version: 1, hosts: [{ id: HOST, kind: 'ssh', label: 'Term host', alias: 'dev@term-host', autoReconnect: false }] }));
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env: fixture.env, executablePath: join(fixture.root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, retryBaseMs: 50, retryMaxMs: 400, idleMs: 60_000 });
  registry.load();
  t.after(async () => { await registry.close(); await fixture.cleanup(); });
  fs.mkdirSync(join(fixture.home('dev@term-host'), 'work'), { recursive: true });
  await registry.connect(HOST);
  await registry.startSession({ sessionId: 'leaky-term', hostId: HOST, cwd: '~/work', modelId: 'test/test-model', thinkingLevel: 'low' });
  const remote = new RemoteTerminals({ hosts: registry, emit: () => {} });
  const handlers = createTerminalHandlers({ terminals: {}, store, server: localServer, remote });
  const owner = {};
  const { terminalId } = await handlers['terminals:open'](owner, 'leaky-term', 80, 24);
  // A shell busy with a command (a counter) doesn't read the end of input `script` passes on
  // when the relay goes, so it outlives the relay unless something kills it.
  await handlers['terminals:input'](owner, terminalId, 'while :; do sleep 1; done\r');
  await new Promise((resolve) => setTimeout(resolve, 500));
  // A test process that dies (killed after hanging, out of memory) runs no cleanup at all.
  if (process.env.RAILYARD_LEAK_MODE === 'killed') process.kill(process.pid, 'SIGKILL');
  // GNU timeout, for one, sends its signal to the whole process group the test runs in.
  if (process.env.RAILYARD_LEAK_MODE === 'group-term') process.kill(0, 'SIGTERM');
  // A cleanup step that throws skips the ones after it (here the fixture's own cleanup).
  if (process.env.RAILYARD_LEAK_MODE === 'close-throws') {
    const close = registry.close.bind(registry);
    registry.close = async () => { await close(); throw new Error('close failed'); };
  }
  throw new Error('deliberate failure with a terminal open');
});
