// Host setup H6 through the fake ssh: Pi's environment (the dev case (b)), Reload environment,
// Test Pi, each explain-only case's own message, and Remove Railyard from this host.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { SshHost, HostError } = require('./ssh-host.cjs');
const { runSetup, STEP_IDS } = require('./host-setup.cjs');
const { cleanLogLines, checkEnvironment, checkTestPi, environmentMessage } = require('./host-maintenance.cjs');
const { makeSshFixture } = require('../tests/ssh-helpers.cjs');

const MODEL = 'test/test-model';
const AZURE_URL = 'https://railyard-fake.openai.azure.example';
const AZURE_KEY = 'railyard-fake-azure-secret-4f1c';
const AZURE_ERROR = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';

async function waitFor(check, timeout = 10_000, message = 'Timed out.') {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function setup(t, env = {}) {
  const fixture = await makeSshFixture(env);
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  const events = [];
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env: fixture.env, executablePath: join(fixture.root, 'no-local-pi'), store, emit: (event) => events.push(event) });
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, emit: (event) => events.push(event), retryBaseMs: 50, retryMaxMs: 400, idleMs: 60_000 });
  registry.load();
  t.after(async () => { await registry.close(); await fixture.cleanup(); });
  return { fixture, userData, events, store, registry };
}

// Every file's text under a folder, for "never written anywhere" checks.
function allText(dir) {
  let text = '';
  const walk = (path) => {
    let info;
    try { info = fs.lstatSync(path); } catch { return; }
    if (info.isDirectory()) for (const name of fs.readdirSync(path)) walk(join(path, name));
    else if (info.isFile()) text += `${fs.readFileSync(path, 'utf8')}\n`;
  };
  walk(dir);
  return text;
}

function hashTree(dir) {
  const hash = createHash('sha256');
  const walk = (path, relative) => {
    const info = fs.lstatSync(path);
    hash.update(`${relative}\0${info.mode}\0`);
    if (info.isSymbolicLink()) hash.update(`link:${fs.readlinkSync(path)}\0`);
    else if (info.isDirectory()) for (const name of fs.readdirSync(path).sort()) walk(join(path, name), `${relative}/${name}`);
    else hash.update(fs.readFileSync(path));
  };
  walk(dir, '.');
  return hash.digest('hex');
}

// Console output while `operation` runs.
async function captureConsole(operation) {
  const lines = [];
  const saved = {};
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    saved[name] = console[name];
    console[name] = (...args) => { lines.push(args.map(String).join(' ')); };
  }
  try { await operation(); } finally { Object.assign(console, saved); }
  return lines.join('\n');
}

// Processes (Linux) whose working folder is inside `dir`: Pi workers and terminal shells.
function processesIn(dir) {
  const found = [];
  for (const pid of fs.readdirSync('/proc').filter((name) => /^\d+$/u.test(name))) {
    try {
      if (/^\d+ \(.*\) Z/u.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) continue;
      if (fs.readlinkSync(`/proc/${pid}/cwd`).startsWith(dir)) found.push(Number(pid));
    } catch {}
  }
  return found;
}

async function prompt(ctx, hostId, sessionId, turnId, message) {
  await ctx.registry.prompt({ sessionId, turnId, message, modelId: MODEL, thinkingLevel: 'low' });
  return waitFor(() => ctx.events.find((event) => event.type === 'settled' && event.sessionId === sessionId && event.turnId === turnId), 15_000);
}

test('H6 Pi\'s environment, the dev case (b): exports below .bashrc\'s guard reach Pi, never Railyard, its logs or the cache', async (t) => {
  const piLog = join(require('node:os').tmpdir(), `railyard-h6-pi-${process.pid}.log`);
  t.after(() => fs.rmSync(piLog, { force: true }));
  const ctx = await setup(t, { RAILYARD_FAKE_ARGS_LOG: piLog, RAILYARD_FAKE_LOG_ENV: '1', RAILYARD_FAKE_LOG_PATH: '1', RAILYARD_RELAY_SHELL_ENV_TIMEOUT_MS: '1500' });
  let fixed;
  let hanging;
  const output = await captureConsole(async () => {
    // The dev case: Pi under the relay gets the login shell's environment and its turn works.
    fixed = await ctx.registry.add('dev@shellenv-dev', 'Dev');
    assert.equal(fixed.status, 'connected', fixed.message);
    assert.deepEqual({ ...fixed.environment, message: undefined }, { status: 'ok', shell: 'bash', message: undefined });
    assert.match(fixed.environment.message, /^Pi on Dev uses your login shell's environment \(bash\)/u);
    fs.mkdirSync(join(ctx.fixture.home('shellenv-dev'), 'work'), { recursive: true });
    ctx.registry.openSession('env-ok', fixed.id);
    await ctx.registry.startSession({ sessionId: 'env-ok', hostId: fixed.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
    const ok = await prompt(ctx, fixed.id, 'env-ok', 'turn-1', 'Hello there');
    assert.equal(ok.failed, false, ok.errorMessage);

    // Pi had the variable, and the relay's Node.js first on its PATH (H3's ordering kept).
    const records = fs.readFileSync(piLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const worker = records.find((record) => record.args?.includes('--session-id'));
    assert.ok(worker.envNames.includes('AZURE_OPENAI_BASE_URL') && worker.envNames.includes('AZURE_OPENAI_API_KEY'));
    assert.ok(!worker.envNames.includes('SSH_AUTH_SOCK') && !worker.envNames.includes('SHLVL') && !worker.envNames.includes('RAILYARD_ENV_MARKER'));
    const recorded = ctx.registry.hosts.get(fixed.id).record.node;
    assert.equal(worker.pathFirst, dirname(recorded.path));

    // The same host whose login shell hangs: the relay falls back after the timeout, says why,
    // and Pi fails with Azure's message, as on dev before the fix.
    hanging = await ctx.registry.add('dev@shellhang-dev', 'Hang');
    assert.equal(hanging.status, 'connected', hanging.message);
    assert.equal(hanging.environment.status, 'fallback');
    assert.equal(hanging.environment.reason, 'timeout');
    assert.match(hanging.environment.message, /^Pi on Hang uses the plain SSH environment, so settings in your shell startup files \(such as ~\/\.bashrc\) don't reach it: your login shell \(bash\) did not finish starting within 10 seconds\..*reload the environment\./u);
    fs.mkdirSync(join(ctx.fixture.home('shellhang-dev'), 'work'), { recursive: true });
    ctx.registry.openSession('env-hang', hanging.id);
    await ctx.registry.startSession({ sessionId: 'env-hang', hostId: hanging.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
    const failed = await prompt(ctx, hanging.id, 'env-hang', 'turn-1', 'Hello there');
    assert.equal(failed.failed, true);
    assert.equal(failed.errorMessage, AZURE_ERROR);

    // Test Pi shows the same error, then, once .bashrc is fixed, Reload environment fixes Pi:
    // the idle Pi restarts with the new environment.
    const before = await ctx.registry.testPi(hanging.id);
    assert.deepEqual(before, { ok: false, modelId: MODEL, modelName: 'Test Model', errorMessage: AZURE_ERROR });
    const bashrc = join(ctx.fixture.home('shellhang-dev'), '.bashrc');
    fs.writeFileSync(bashrc, fs.readFileSync(bashrc, 'utf8').replace('sleep 60\n', ''));
    const reloaded = await ctx.registry.reloadEnvironment(hanging.id);
    assert.equal(reloaded.environment.status, 'ok');
    assert.ok(ctx.events.some((event) => event.type === 'host' && event.host.id === hanging.id && event.host.environment?.status === 'ok'), 'the window hears of it');
    const after = await prompt(ctx, hanging.id, 'env-hang', 'turn-2', 'Hello again');
    assert.equal(after.failed, false, after.errorMessage);
    const tested = await ctx.registry.testPi(hanging.id);
    assert.equal(tested.ok, true);
    assert.match(tested.reply, /^Fake Pi completed: Hello \(turn 1\)$/u);
  });
  // Test Pi was throwaway: no session, no tools.
  const testRuns = fs.readFileSync(piLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((record) => record.args?.includes('--no-tools'));
  assert.ok(testRuns.length >= 2);
  for (const run of testRuns) {
    assert.ok(run.args.includes('--no-session') && !run.args.includes('--session-id'));
    assert.ok(!run.args.includes('--tools'));
  }

  // The environment's values were never logged, sent to Railyard or stored.
  for (const value of [AZURE_URL, AZURE_KEY]) {
    for (const name of ['shellenv-dev', 'shellhang-dev']) {
      assert.doesNotMatch(allText(ctx.fixture.relayDir(name)), new RegExp(value.replace(/[.]/gu, '\\.'), 'u'), `relay folder of ${name}`);
    }
    assert.ok(!JSON.stringify(ctx.events).includes(value), 'main events');
    assert.ok(!allText(ctx.userData).includes(value), 'hosts.json and the session cache');
    assert.ok(!output.includes(value), 'console');
    assert.ok(!JSON.stringify(ctx.registry.list()).includes(value), 'host info');
  }
  assert.match(fs.readFileSync(join(ctx.fixture.relayDir('shellenv-dev'), 'relay.log'), 'utf8'), /shell environment loaded from bash/u);
  assert.match(fs.readFileSync(join(ctx.fixture.relayDir('shellhang-dev'), 'relay.log'), 'utf8'), /shell environment not loaded \(timeout\)/u);
});

test('H6 Pi\'s environment: a noisy .bashrc works, a failing one falls back with its reason', async (t) => {
  const ctx = await setup(t);
  const noisy = await ctx.registry.add('dev@shellnoise-dev', 'Noisy');
  assert.equal(noisy.environment?.status, 'ok', JSON.stringify(noisy.environment));
  const failing = await ctx.registry.add('dev@shellfail-dev', 'Failing');
  assert.equal(failing.status, 'connected', failing.message);
  assert.equal(failing.environment.reason, 'exit');
  assert.match(failing.environment.message, /your login shell \(bash\) exited with an error while starting\. Check that "bash -ilc true" works on Failing/u);
  // A host whose relay predates this has no status, and the buttons say why.
  assert.equal(checkEnvironment({ status: 'weird' }), null);
  assert.deepEqual(checkEnvironment({ status: 'fallback', reason: '<b>', shell: '../../x' }), { status: 'fallback', reason: 'no_markers' });
  assert.equal(environmentMessage(null, 'x'), '');
});

test('H6 Test Pi: the result is checked and cleaned; a host without the feature is explained', async (t) => {
  assert.deepEqual(checkTestPi({ ok: true, modelId: MODEL, modelName: 'Test', reply: `\u001b[31mHi\u001b[0m\r\nthere ${'x'.repeat(900)}` }).reply.length, 500);
  assert.equal(checkTestPi({ ok: false, errorMessage: { html: 1 } }).errorMessage, 'Pi could not answer.');
  assert.equal(checkTestPi('nope'), null);
  const ctx = await setup(t);
  const added = await ctx.registry.add('dev@testpi', 'Test host');
  const host = ctx.registry.hosts.get(added.id);
  host.ssh.hello = { ...host.ssh.hello, features: ['terminals', 'git', 'use_pi'] };
  await assert.rejects(ctx.registry.testPi(added.id), (error) => error.code === 'relay_outdated' && /older version/u.test(error.message));
  await assert.rejects(ctx.registry.reloadEnvironment(added.id), (error) => error.code === 'relay_outdated');
});

test('H6.1: each explain-only case has its own message', async (t) => {
  const ctx = await setup(t, { RAILYARD_RELAY_START_TIMEOUT_MS: '1500' });
  const host = (alias, env = ctx.fixture.env) => new SshHost({ id: 'host-1', alias, relay: ctx.fixture.relay, env });
  // alias → [code, step]
  const cases = {
    'me@nospace': ['node_space', 'node', /about 300 MB free in your home folder on me@nospace to install Node\.js, and only 10 MB is free/u],
    'me@nopi-nospace': ['pi_space', 'pi', /about 400 MB free in your home folder on me@nopi-nospace to install Pi, and only 10 MB is free/u],
    'me@nonode-riscv': ['unsupported_cpu', 'platform', /has a riscv64 processor, which Node\.js has no official build for on Linux/u],
    'me@foreign-owner': ['foreign_folder', 'relay_files', /belongs to another user, which can mean someone tampered with it/u],
    'me@relaylink': ['relay_not_folder', 'relay_files', /is not a folder \(it is a link or a file\)/u],
    'me@relaystuck': ['relay_start', 'relay_start', /did not start, even after a second try/u],
    'me@damaged-twice': ['checksum', 'relay_install', /damaged in transfer twice/u],
  };
  if (['/opt/homebrew/bin/node', '/usr/local/bin/node'].some((path) => fs.existsSync(path))) { delete cases['me@nospace']; delete cases['me@nonode-riscv']; }
  // A relay folder that is a link (to a folder of the user's): never used or changed.
  await host('me@relaylink').run('true', '');
  const elsewhere = join(ctx.fixture.home('relaylink'), 'elsewhere');
  fs.mkdirSync(elsewhere, { mode: 0o700 });
  fs.mkdirSync(join(ctx.fixture.home('relaylink'), '.railyard'), { mode: 0o700 });
  fs.symlinkSync(elsewhere, ctx.fixture.relayDir('relaylink'));
  const messages = new Set();
  for (const [alias, [code, stepId, pattern]] of Object.entries(cases)) {
    const ssh = host(alias, alias === 'me@damaged-twice' ? { ...ctx.fixture.env, RAILYARD_FAKE_SSH_CORRUPT: '1' } : ctx.fixture.env);
    const reports = [];
    ssh.on('setup', (steps) => reports.push(steps));
    const error = await ssh.connect().then(() => null, (failure) => failure);
    ssh.close();
    assert.ok(error instanceof HostError, `${alias}: ${error?.message}`);
    assert.equal(error.code, code, `${alias}: ${error.message}`);
    assert.match(error.message, pattern, alias);
    const step = reports.at(-1).find((entry) => entry.id === stepId);
    assert.equal(step.status, 'failed', alias);
    assert.equal(step.message, error.message);
    messages.add(error.message.replaceAll(alias, '<host>'));
    if (code === 'relay_start') {
      // The end of relay.log: at most 20 short lines, no control characters, and why it failed.
      assert.ok(step.log.length > 0 && step.log.length <= 20);
      assert.ok(step.log.every((line) => line.length <= 240 && !/[\u0000-\u001f]/u.test(line)));
      assert.ok(step.log.some((line) => /EADDRINUSE|address already in use/u.test(line)), step.log.join('\n'));
      assert.equal(ctx.fixture.sshCalls().filter((args) => args.at(-1).includes(' connect') && args.includes('me@relaystuck')).length, 2, 'started once more');
    }
  }
  assert.equal(messages.size, Object.keys(cases).length, 'each case has its own message');
  assert.equal(fs.lstatSync(ctx.fixture.relayDir('relaylink')).isSymbolicLink(), true, 'the link was left alone');
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  // musl/Alpine (the host check reads the real /lib, so a stand-in host check here): its own
  // message on the platform step, only when Railyard would have to install Node.js.
  const values = { os: 'Linux', arch: 'aarch64', libc: 'musl', home: '/home/me', uid: '1000', relayDir: 'missing', nodeFound: [], piFound: [] };
  const stub = { alias: 'alpine', facts: null, probe: async () => values, findNode: () => null };
  const musl = await runSetup(stub, { checksOnly: true });
  const platform = musl.steps.find((entry) => entry.id === 'platform');
  assert.equal(platform.status, 'failed');
  assert.equal(platform.code, 'unsupported_musl');
  assert.match(platform.message, /alpine runs a musl-based Linux such as Alpine.*apk add nodejs npm/u);
  const withNode = await runSetup({ ...stub, findNode: () => ({ path: '/usr/bin/node', version: 'v22.20.0', source: 'path' }), probe: async () => values, findPi: () => null, piPlan: () => ({}) }, { checksOnly: true });
  assert.equal(withNode.steps.find((entry) => entry.id === 'platform').status, 'ok', 'an Alpine host with its own Node.js is fine');

  // Log lines are cleaned for display.
  assert.deepEqual(cleanLogLines(`a\u001b[31mred\u001b[0m\r\n\n${'z'.repeat(400)}\n\u0007bell\n`), ['ared', `${'z'.repeat(239)}…`, 'bell']);
  assert.equal(cleanLogLines(Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')).length, 20);
});

test('H6: a failure the table doesn\'t list gets a generic message and a log line without its text', async () => {
  const stub = { alias: 'odd', probe: async () => { const error = new TypeError(`secret-ish detail ${AZURE_KEY}`); throw error; } };
  let result;
  const output = await captureConsole(async () => { result = await runSetup(stub, { checksOnly: true }); });
  const reach = result.steps.find((step) => step.id === 'reach');
  assert.equal(reach.status, 'failed');
  assert.equal(reach.message, 'Railyard could not check reach the host on odd. Retry to check again.');
  assert.match(output, /Railyard host setup: the reach step failed unexpectedly \(TypeError\)/u);
  assert.ok(!output.includes(AZURE_KEY));
  assert.deepEqual(result.steps.map((step) => step.id), STEP_IDS);
});

test('H6.2: removal stops the relay with its terminals and Pi, deletes ~/.railyard but not ~/.pi, and Connect sets the host up from scratch', async (t) => {
  // The turn stays open until the test writes `hold`.
  const hold = join(require('node:os').tmpdir(), `railyard-h6-hold-${process.pid}`);
  t.after(() => fs.rmSync(hold, { force: true }));
  const ctx = await setup(t, { RAILYARD_FAKE_DELAY_MS: '50', RAILYARD_FAKE_HOLD_FILE: hold });
  const added = await ctx.registry.add('dev@nonode-remove', 'Removable');
  assert.equal(added.status, 'connected', added.message);
  const home = ctx.fixture.home('nonode-remove');
  const host = ctx.registry.hosts.get(added.id);
  assert.equal(host.record.node.source, 'railyard');
  assert.ok(fs.existsSync(join(home, '.railyard', 'node')));
  fs.mkdirSync(join(home, '.pi', 'agent', 'sessions'), { recursive: true });
  fs.writeFileSync(join(home, '.pi', 'agent', 'settings.json'), '{"defaultModel":"test/test-model"}\n');
  fs.writeFileSync(join(home, '.pi', 'agent', 'auth.json'), '{"test":{"type":"api_key","key":"k"}}\n');

  // A running Pi turn and an open terminal on the host.
  fs.mkdirSync(join(home, 'work'));
  ctx.registry.openSession('remove-me', added.id);
  await ctx.registry.startSession({ sessionId: 'remove-me', hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  await ctx.registry.panelRequest('remove-me', 'terminal_open', { sessionId: 'remove-me', cols: 80, rows: 24 });
  const pid = Number(fs.readFileSync(join(ctx.fixture.relayDir('nonode-remove'), 'relay.pid'), 'utf8'));
  await ctx.registry.prompt({ sessionId: 'remove-me', turnId: 'turn-1', message: 'keep working', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => ctx.store.get('remove-me')?.state === 'working');
  const linux = process.platform === 'linux';
  if (linux) await waitFor(() => processesIn(join(home, 'work')).length >= 1);
  // Pi itself writes its session in ~/.pi as the turn starts; from here on nothing may change it.
  await waitFor(() => fs.existsSync(join(home, '.pi', 'agent', 'sessions', 'railyard-fake', 'remove-me.jsonl')));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const piBefore = hashTree(join(home, '.pi'));

  // Without confirmation nothing happens.
  await assert.rejects(ctx.registry.removeRailyard(added.id), (error) => error.code === 'confirm' && /~\/\.pi is left alone/u.test(error.message));
  assert.ok(fs.existsSync(join(home, '.railyard')));

  const removed = await ctx.registry.removeRailyard(added.id, { confirm: true });
  assert.equal(removed.status, 'disconnected');
  assert.equal(removed.code, 'removed');
  assert.equal(removed.removed, true);
  assert.match(removed.message, /the relay was stopped and ~\/\.railyard was deleted\. ~\/\.pi \(Pi's settings, sign-ins and sessions\) was left alone\. Connect to set Railyard up there again\./u);
  assert.equal(fs.existsSync(join(home, '.railyard')), false, '~/.railyard was deleted');
  assert.equal(hashTree(join(home, '.pi')), piBefore, '~/.pi was left alone');
  assert.throws(() => process.kill(pid, 0), 'the relay stopped');
  if (linux) await waitFor(() => processesIn(join(home, 'work')).length === 0, 5_000, `Pi and the terminal stopped: ${processesIn(join(home, 'work'))}`);
  assert.equal(ctx.store.get('remove-me').state, 'interrupted');
  const saved = JSON.parse(fs.readFileSync(join(ctx.userData, 'hosts.json'), 'utf8')).hosts.find((entry) => entry.id === added.id);
  assert.deepEqual({ node: saved.node, pi: saved.pi, removed: saved.removed, autoReconnect: saved.autoReconnect }, { node: undefined, pi: undefined, removed: true, autoReconnect: false });

  // Opening its session doesn't set it up again by itself.
  const calls = ctx.fixture.sshCalls().length;
  ctx.registry.openSession(null);
  ctx.registry.openSession('remove-me', added.id);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(ctx.fixture.sshCalls().length, calls);

  // Connect does, from scratch: Railyard's Node.js and the relay are installed again.
  const again = await ctx.registry.connect(added.id);
  assert.equal(again.status, 'connected', again.message);
  assert.equal(again.removed, undefined);
  assert.ok(fs.existsSync(join(home, '.railyard', 'node')));
  assert.ok(fs.existsSync(join(ctx.fixture.relayDir('nonode-remove'), 'current', 'railyard-relay.cjs')));
  assert.match(again.steps.find((step) => step.id === 'node').note, /^Installed Node\.js v22\.99\.0 in ~\/\.railyard\/node\.$/u);
  assert.equal(JSON.parse(fs.readFileSync(join(ctx.userData, 'hosts.json'), 'utf8')).hosts.find((entry) => entry.id === added.id).removed, undefined);
  fs.writeFileSync(hold, '');
});

test('H6.2: removal refuses a ~/.railyard that is a link or another user\'s, and deletes nothing', async (t) => {
  const ctx = await setup(t);
  // A link to a folder of the user's.
  const linked = await ctx.registry.add('dev@linked-railyard', 'Linked');
  assert.equal(linked.status, 'connected', linked.message);
  const home = ctx.fixture.home('linked-railyard');
  await ctx.registry.disconnect(linked.id);
  fs.renameSync(join(home, '.railyard'), join(home, 'real-railyard'));
  fs.symlinkSync(join(home, 'real-railyard'), join(home, '.railyard'));
  await assert.rejects(ctx.registry.removeRailyard(linked.id, { confirm: true }), (error) => error.code === 'remove_link' && /symbolic link, so Railyard deleted nothing/u.test(error.message));
  assert.ok(fs.existsSync(join(home, 'real-railyard', 'relay', 'current')));
  assert.ok(fs.lstatSync(join(home, '.railyard')).isSymbolicLink());
  assert.equal(ctx.registry.hosts.get(linked.id).record.removed, undefined);
  assert.ok(ctx.registry.hosts.get(linked.id).record.node, 'the setup record stays');

  // Another user's: the fake host's `id -u` says 4242.
  const foreign = await ctx.registry.add('dev@foreign-owner-rm', 'Foreign');
  assert.equal(foreign.code, 'foreign_folder');
  await assert.rejects(ctx.registry.removeRailyard(foreign.id, { confirm: true }), (error) => error.code === 'remove_foreign' && /belongs to another user/u.test(error.message));
  assert.ok(fs.existsSync(join(ctx.fixture.home('foreign-owner-rm'), '.railyard', 'relay')));
});
