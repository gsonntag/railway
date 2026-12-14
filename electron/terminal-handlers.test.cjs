// The terminals:* handlers: input validation, folder lookup by session ID, window scoping.
const assert = require('node:assert/strict');
const { mkdtempSync, realpathSync, rmSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createTerminalHandlers, registerTerminalHandlers } = require('./terminal-handlers.cjs');

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const UNSAVED = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const REMOTE = '16fd2706-8baf-433b-82eb-8c7fada847da';
const ID = 'AAAAAAAAAAAAAAAAAAAAAA';

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'railyard-terminal-handlers-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(root, join(root, 'link'));
  const calls = [];
  const terminals = {
    open: async (options) => { calls.push(['open', options]); return { terminalId: ID }; },
    write: (...args) => calls.push(['write', ...args]),
    resize: (...args) => calls.push(['resize', ...args]),
    ack: (...args) => calls.push(['ack', ...args]),
    busy: async (...args) => { calls.push(['busy', ...args]); return false; },
    close: async (...args) => { calls.push(['close', ...args]); return { closed: true }; },
  };
  const entries = {
    [SESSION]: { id: SESSION, host: { kind: 'local' }, cwd: root },
    [REMOTE]: { id: REMOTE, host: { kind: 'ssh', id: 'h1' }, cwd: '/srv/app' },
  };
  const store = { get: (id) => entries[id] };
  const server = { sessions: new Map() };
  return { root, calls, entries, server, handlers: createTerminalHandlers({ terminals, store, server }) };
}

test('open finds the folder from the session ID, and refuses when there is none', async (t) => {
  const { root, calls, entries, server, handlers } = setup(t);
  const owner = {};
  assert.deepEqual(await handlers['terminals:open'](owner, SESSION, 80, 24), { terminalId: ID });
  assert.deepEqual(calls[0], ['open', { owner, cwd: root, cols: 80, rows: 24 }]);
  await assert.rejects(handlers['terminals:open'](owner, UNSAVED, 80, 24), /first message/);
  server.sessions.set(UNSAVED, { cwd: root });
  await handlers['terminals:open'](owner, UNSAVED, 80, 24);
  assert.equal(calls[1][1].cwd, root, 'a started session not saved yet uses its running folder');
  await assert.rejects(handlers['terminals:open'](owner, REMOTE, 80, 24), /remote/);
  entries[SESSION].cwd = join(root, 'link');
  await assert.rejects(handlers['terminals:open'](owner, SESSION, 80, 24), /unavailable/);
  entries[SESSION].cwd = join(root, 'missing');
  await assert.rejects(handlers['terminals:open'](owner, SESSION, 80, 24), /unavailable/);
  for (const bad of ['../etc', root, '', null, 7, { id: SESSION }]) await assert.rejects(handlers['terminals:open'](owner, bad, 80, 24));
  for (const [cols, rows] of [[0, 24], [80, 0], [1.5, 24], ['80', 24], [80, 5000]]) await assert.rejects(handlers['terminals:open'](owner, SESSION, cols, rows), /size/);
  assert.equal(calls.length, 2);
});

test('E2: a terminal by host ID opens in the home folder that main knows, never a folder from the window', async (t) => {
  const { root, calls } = setup(t);
  const remoteCalls = [];
  const remote = {
    isRemoteSession: () => false, has: () => false,
    openHome: async (...args) => { remoteCalls.push(['openHome', ...args]); return { terminalId: ID }; },
    listHome: async (...args) => { remoteCalls.push(['listHome', ...args]); return { terminals: [] }; },
    attachHome: async (...args) => { remoteCalls.push(['attachHome', ...args]); return { terminalId: ID, data: '' }; },
  };
  const handlers = createTerminalHandlers({ terminals: { open: async (options) => { calls.push(['open', options]); return { terminalId: ID }; } }, remote, home: root });
  const owner = {};
  // This computer: main's own home folder. Extra arguments (a folder, say) are ignored.
  assert.deepEqual(await handlers['terminals:open-home'](owner, 'local', 80, 24, '/etc'), { terminalId: ID });
  assert.deepEqual(calls, [['open', { owner, cwd: root, cols: 80, rows: 24 }]]);
  assert.deepEqual(await handlers['terminals:list-home'](owner, 'local'), { terminals: [] });
  await assert.rejects(handlers['terminals:attach-home'](owner, 'local', ID), /closed/u);
  // A remote host: the relay there picks its own home folder.
  const HOST = '44444444-4444-4444-8444-444444444444';
  await handlers['terminals:open-home'](owner, HOST, 90, 30);
  await handlers['terminals:list-home'](owner, HOST);
  await handlers['terminals:attach-home'](owner, HOST, ID);
  assert.deepEqual(remoteCalls, [['openHome', owner, HOST, 90, 30], ['listHome', HOST], ['attachHome', owner, HOST, ID]]);
  // Only 'local' or a host ID; sizes and terminal IDs are checked.
  for (const bad of ['../etc', '/home/me', '', null, 7, { id: HOST }, 'LOCAL', `${HOST}x`]) {
    await assert.rejects(handlers['terminals:open-home'](owner, bad, 80, 24), /Invalid host/u);
    await assert.rejects(handlers['terminals:list-home'](owner, bad), /Invalid host/u);
  }
  await assert.rejects(handlers['terminals:open-home'](owner, 'local', 0, 24), /size/u);
  await assert.rejects(handlers['terminals:attach-home'](owner, HOST, '../x'), /Invalid terminal/u);
  assert.equal(calls.length, 1);
  assert.equal(remoteCalls.length, 3);
});

test('every other handler validates its terminal ID and values', async (t) => {
  const { calls, handlers } = setup(t);
  const owner = {};
  await handlers['terminals:input'](owner, ID, 'ls\r');
  await handlers['terminals:resize'](owner, ID, 100, 30);
  await handlers['terminals:ack'](owner, ID, 4096);
  assert.equal(await handlers['terminals:busy'](owner, ID), false);
  assert.deepEqual(await handlers['terminals:close'](owner, ID), { closed: true });
  assert.deepEqual(calls.map(([name, who, ...rest]) => [name, who === owner, ...rest]), [
    ['write', true, ID, 'ls\r'], ['resize', true, ID, 100, 30], ['ack', true, ID, 4096], ['busy', true, ID], ['close', true, ID],
  ]);
  for (const bad of ['short', `${ID}A`, '../../../../etc/passwd', 1, null]) {
    for (const channel of ['terminals:busy', 'terminals:close']) await assert.rejects(handlers[channel](owner, bad), /Invalid terminal/);
    await assert.rejects(handlers['terminals:input'](owner, bad, 'x'), /Invalid terminal/);
  }
  await assert.rejects(handlers['terminals:input'](owner, ID, 42), /input/);
  await assert.rejects(handlers['terminals:input'](owner, ID, 'x'.repeat(1024 * 1024 + 1)), /input/);
  await assert.rejects(handlers['terminals:ack'](owner, ID, -1), /acknowledgement/);
  await assert.rejects(handlers['terminals:ack'](owner, ID, 1.5), /acknowledgement/);
  await assert.rejects(handlers['terminals:resize'](owner, ID, 100, -3), /size/);
  assert.equal(calls.length, 5);
});

test('registered handlers check the frame and pass the sending window as the owner', async () => {
  const registered = new Map();
  const ipcMain = { handle: (channel, handler) => registered.set(channel, handler) };
  const seen = [];
  registerTerminalHandlers(ipcMain, { 'terminals:busy': async (owner, id) => { seen.push([owner, id]); return true; } }, () => window);
  const mainFrame = { url: 'railyard://workspace/' };
  const contents = { mainFrame };
  const window = { webContents: contents };
  const event = { sender: contents, senderFrame: mainFrame };
  assert.equal(await registered.get('terminals:busy')(event, ID), true);
  assert.equal(seen[0][0], contents);
  const otherFrame = { url: 'https://example.com/' };
  await assert.rejects(registered.get('terminals:busy')({ sender: contents, senderFrame: otherFrame }, ID), /not available/);
  await assert.rejects(registered.get('terminals:busy')({ sender: {}, senderFrame: mainFrame }, ID), /not available/);
  assert.equal(seen.length, 1);
});
