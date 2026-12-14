// S3: copying a Pi setup between this computer and a host over the fake ssh, with temporary
// agent folders on both sides: PI_CODING_AGENT_DIR here, the fake host's HOME there.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { SshHost } = require('./ssh-host.cjs');
// The relay's commands, run with the host's absolute Node.js (electron/host-node.cjs relayCommand).
// The second quoted path is the Pi the relay starts (H3), or - to look on PATH.
const isPiSetupCommand = (command) => command.startsWith("sh -c 'PATH=") && / railyard-relay '\/[^']+' '(?:-|\/[^']+\/pi)' pi-setup (?:summary|export|apply)$/u.test(command);
const isConnectCommand = (command) => command.startsWith("sh -c 'PATH=") && / railyard-relay '(?:node|\/[^']+)' '(?:-|\/[^']+\/pi)' connect$/u.test(command);
const { PiSetupCopies, localEnd, remoteEnd } = require('./pi-setup-copy.cjs');
const { makeSshFixture } = require('../tests/ssh-helpers.cjs');

const MODEL = 'test/test-model';
const MARKER = `sk-RAILYARD-MARKER-${randomBytes(8).toString('hex')}`;
const REFRESH = `RAILYARD-REFRESH-MARKER-${randomBytes(8).toString('hex')}`;
const FAKE_PI = join(__dirname, '..', 'tests', 'fake-pi.cjs');

async function waitFor(check, timeout = 10_000, message = 'Timed out.') {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const AZURE_MODELS = ['grok-4.7', 'kimi-k3.1-pro', 'gpt-6.2-astra', 'gpt-6.2-astra-mini', 'deepseek-v4', 'llama-5', 'phi-6'].map((id) => ({ id }));

// The fake Pi as an executable file, for piModelList (it lists like Pi: built-ins with a key, plus models.json).
function fakePiFile(t) {
  const dir = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-fake-pi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'pi');
  fs.copyFileSync(FAKE_PI, path);
  fs.chmodSync(path, 0o755);
  return path;
}
const piEnd = (t, dir, env = {}) => {
  const { piModelList } = require('../runner/pi-setup.cjs');
  const pi = fakePiFile(t);
  return localEnd(dir, { env, listModels: piModelList(async () => pi) });
};
const statuses = (plan) => Object.fromEntries(plan.providers.map((row) => [row.id, [row.status, row.checked]]));

const writeJson = (dir, name, value) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
};
const readJson = (dir, name) => JSON.parse(fs.readFileSync(join(dir, name), 'utf8'));
const hostAgentDir = (fixture, alias) => join(fixture.home(alias), '.pi', 'agent');

// A setup with the marker in every secret field: API keys, a custom provider key and header,
// and an account sign-in's tokens (whose refresh token has its own marker).
function writeMarkedSetup(dir, { customProvider = 'azure' } = {}) {
  writeJson(dir, 'auth.json', {
    test: { type: 'api_key', key: MARKER },
    'openai-codex': { type: 'oauth', access: `${MARKER}-access`, refresh: REFRESH, expires: 9_999_999_999_999 },
    groq: { type: 'api_key', key: '$GROQ_API_KEY' },
  });
  writeJson(dir, 'models.json', {
    providers: {
      [customProvider]: {
        baseUrl: `https://${customProvider}.example/v1`, api: 'openai-completions', apiKey: `${MARKER}-custom`,
        headers: { 'x-extra': `${MARKER}-header` }, models: [{ id: 'custom-model', name: 'Custom Model' }],
      },
    },
  });
  writeJson(dir, 'settings.json', { enabledModels: [MODEL, `${customProvider}/custom-model`, 'openai-codex/gpt-5'], defaultProvider: 'test', defaultModel: 'test-model' });
}

async function setup(t, { env = {}, local = {} } = {}) {
  const fixture = await makeSshFixture({ RAILYARD_FAKE_SSH_STDIN_LOG: '1', ...env });
  const localAgentDir = join(fixture.root, 'local-agent');
  fixture.env.PI_CODING_AGENT_DIR = localAgentDir;
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  const events = [];
  // This computer's Pi is the fake one unless a test says otherwise (local.pi: null).
  if (local.pi === undefined) local = { ...local, pi: FAKE_PI };
  let localPi = join(fixture.root, 'no-local-pi');
  if (local.pi) {
    localPi = join(fixture.root, 'local-pi');
    fs.copyFileSync(local.pi, localPi);
    fs.chmodSync(localPi, 0o755);
  }
  const localServer = new LocalServer({ env: fixture.env, executablePath: localPi, store, emit: (event) => events.push(event) });
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, emit: (event) => events.push(event), idleMs: 60_000, localAgentDir });
  registry.load();
  t.after(async () => { await registry.close(); await fixture.cleanup(); });
  return { fixture, registry, store, events, localAgentDir, localServer };
}

// Everything written to the console while `run` runs, still passed through.
async function captureConsole(run) {
  const output = [];
  const originals = { out: process.stdout.write, err: process.stderr.write };
  const wrap = (original) => function write(chunk, ...rest) { output.push(String(chunk)); return original.call(this, chunk, ...rest); };
  process.stdout.write = wrap(originals.out);
  process.stderr.write = wrap(originals.err);
  try { return { value: await run(), output: output.join('') }; } finally {
    process.stdout.write = originals.out;
    process.stderr.write = originals.err;
  }
}

const readText = (path) => { try { return fs.readFileSync(path, 'utf8'); } catch { return ''; } };
const stdinLog = (fixture) => readText(join(fixture.root, 'ssh-stdin.log')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));

// S3.5: the marker never reaches ssh arguments or environment names, relay.log, the console or
// anything returned toward the renderer; the refresh token never reaches ssh stdin.
function assertNoLeaks(fixture, alias, { console: output, returned }) {
  const argsLog = readText(join(fixture.root, 'ssh-args.log'));
  assert.ok(argsLog.length > 0);
  assert.ok(!argsLog.includes('RAILYARD-MARKER') && !argsLog.includes(REFRESH), 'no marker in ssh arguments or environment');
  const relayLog = readText(join(fixture.relayDir(alias), 'relay.log'));
  assert.ok(!relayLog.includes('RAILYARD-MARKER') && !relayLog.includes(REFRESH), 'no marker in relay.log');
  assert.ok(!output.includes('RAILYARD-MARKER') && !output.includes(REFRESH), 'no marker on the console');
  for (const value of returned) {
    const text = JSON.stringify(value);
    assert.ok(!text.includes('RAILYARD-MARKER') && !text.includes(REFRESH), 'no marker in what the renderer would get');
  }
  for (const { stdin } of stdinLog(fixture)) assert.ok(!stdin.includes(REFRESH) && !stdin.includes(`${MARKER}-access`), 'account tokens never cross ssh');
}

test('S3.1: a host stopping at pi_signin with the relay installed is summarized and applied without the daemon', async (t) => {
  const { fixture, localAgentDir } = await setup(t);
  writeMarkedSetup(localAgentDir);
  const alias = 'me@nosignin-one';
  const first = new SshHost({ id: 'h1', alias, relay: fixture.relay, env: fixture.env });
  await assert.rejects(first.connect(), (error) => error.code === 'pi_signin');
  first.close();
  // Stop the daemon that connect started: the copy must not need it.
  const relayDir = fixture.relayDir(alias);
  const pid = Number(fs.readFileSync(join(relayDir, 'relay.pid'), 'utf8'));
  process.kill(pid, 'SIGTERM');
  await waitFor(() => !fs.existsSync(join(relayDir, 'relay.pid')));
  const callsBefore = fixture.sshCalls().length;

  const copies = new PiSetupCopies();
  const ssh = new SshHost({ id: 'h1', alias, relay: fixture.relay, env: fixture.env });
  const host = { id: 'h1', label: 'No sign-in', alias };
  const plan = await copies.plan({ direction: 'to_host', host, ends: { local: piEnd(t, localAgentDir), host: remoteEnd(ssh) } });
  assert.equal(plan.destination.status, 'missing');
  const rows = Object.fromEntries(plan.providers.map((row) => [row.id, row]));
  assert.deepEqual(statuses(plan), {
    'azure/key': ['will_add', true], 'azure/models': ['will_add', true], 'groq/key': ['env', false], 'openai-codex': ['account', false], 'test/key': ['will_add', true],
  });
  assert.equal(rows['azure/models'].label, '1 model');
  assert.deepEqual(rows['groq/key'].envVars, ['GROQ_API_KEY']);
  assert.equal(rows['openai-codex'].signIn, `ssh -t ${alias} pi auth login openai-codex`);
  assert.deepEqual(plan.selection, { status: 'will_add', models: 3, missingModels: 3, defaultDecision: 'add' });

  const result = await copies.apply(plan.token, { providers: ['azure/key', 'azure/models', 'test/key'] });
  assert.deepEqual(result.providers.added, ['azure', 'test']);
  assert.equal(result.selection.outcome, 'added');
  assert.equal(result.reloaded, false, 'no daemon was running');
  const dest = hostAgentDir(fixture, alias);
  assert.equal(readJson(dest, 'auth.json').test.key, MARKER);
  assert.equal(readJson(dest, 'auth.json')['openai-codex'], undefined, 'account sign-ins are never copied');
  assert.deepEqual(readJson(dest, 'settings.json').enabledModels, [MODEL, 'azure/custom-model'], 'only models of providers usable there');
  assert.equal(fs.statSync(join(dest, 'auth.json')).mode & 0o777, 0o600);

  const calls = fixture.sshCalls().slice(callsBefore).map((args) => args.at(-1));
  assert.ok(calls.every((command) => command === 'sh -s' || isPiSetupCommand(command)), calls.join('\n'));
  assert.ok(!calls.some(isConnectCommand));
  assert.equal(fs.existsSync(join(relayDir, 'relay.pid')), false, 'no daemon was started');
  // The token is used up.
  await assert.rejects(copies.apply(plan.token, { providers: ['test/key'] }), (error) => error.code === 'expired');
});

test('S3.2 and S3.5: after a copy to a host stopped at pi_signin, it reaches connected and a prompt runs; no secret leaks', async (t) => {
  const { fixture, registry, events, localAgentDir } = await setup(t, { env: { RAILYARD_FAKE_AUTH_FROM_FILES: '1' } });
  writeMarkedSetup(localAgentDir);
  const alias = 'me@nosignin-two';
  const added = await registry.add(alias, 'Fresh');
  assert.equal(added.status, 'attention');
  assert.equal(registry.hosts.get(added.id).code, 'pi_signin');

  const { value: { plan, result }, output } = await captureConsole(async () => {
    const plan = await registry.planPiSetupCopy(added.id, 'to_host');
    const checked = plan.providers.filter((row) => row.checked).map((row) => row.id);
    const result = await registry.applyPiSetupCopy(plan.token, { providers: checked, selection: plan.selection.defaultDecision });
    return { plan, result };
  });
  assert.deepEqual(result.providers.added, ['azure', 'test']);
  assert.deepEqual(result.refresh, { target: added.id, status: 'connected' });
  assert.equal(registry.list()[0].status, 'connected');

  // A prompt runs on the host with the copied key.
  const sessionId = 'after-copy';
  fs.mkdirSync(join(fixture.home(alias), 'work'));
  registry.openSession(sessionId, added.id);
  await registry.startSession({ sessionId, hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  assert.deepEqual(await registry.prompt({ sessionId, turnId: 'turn-1', message: 'Hello after copy', modelId: MODEL, thinkingLevel: 'low' }), { accepted: true });
  const settled = await waitFor(() => events.find((event) => event.type === 'settled' && event.sessionId === sessionId));
  assert.equal(settled.failed, false);
  assert.match(events.filter((event) => event.type === 'text' && event.sessionId === sessionId).map((event) => event.text).join(''), /Fake Pi completed: Hello after copy/u);

  // The API key went only through ssh stdin to the destination file; account tokens went nowhere.
  const dest = hostAgentDir(fixture, alias);
  for (const name of ['auth.json', 'models.json', 'settings.json']) assert.ok(!readText(join(dest, name)).includes(REFRESH));
  const applies = stdinLog(fixture).filter((entry) => entry.command.endsWith(' apply'));
  assert.equal(applies.length, 1);
  assert.ok(applies[0].stdin.includes(MARKER), 'the key travels on stdin');
  assertNoLeaks(fixture, alias, { console: output, returned: [plan, result, registry.list(), events] });
});

test('S3.3: a turn running on the host during an apply finishes normally', async (t) => {
  // The first turn stays open until the test writes `release`, however long the apply takes.
  const release = join(fs.mkdtempSync(join(tmpdir(), 'railyard-hold-')), 'release');
  t.after(() => fs.rmSync(dirname(release), { recursive: true, force: true }));
  const { fixture, registry, events, store, localAgentDir } = await setup(t, { env: { RAILYARD_FAKE_DELAY_MS: '500', RAILYARD_FAKE_CHUNKS: '10', RAILYARD_FAKE_HOLD_FILE: release } });
  writeJson(localAgentDir, 'auth.json', { mistral: { type: 'api_key', key: MARKER } });
  const alias = 'me@busy';
  const added = await registry.add(alias, 'Busy');
  assert.equal(added.status, 'connected');
  const sessionId = 'busy-turn';
  fs.mkdirSync(join(fixture.home(alias), 'work'));
  registry.openSession(sessionId, added.id);
  await registry.startSession({ sessionId, hostId: added.id, cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' });
  await registry.prompt({ sessionId, turnId: 'turn-1', message: 'Long turn', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => events.some((event) => event.type === 'text' && event.sessionId === sessionId));

  const plan = await registry.planPiSetupCopy(added.id, 'to_host');
  const result = await registry.applyPiSetupCopy(plan.token, { providers: ['mistral/key'] });
  assert.deepEqual(result.providers.added, ['mistral']);
  assert.equal(result.reloaded, true, 'the running daemon was told');
  assert.equal(result.refresh.status, 'connected');
  assert.ok(!events.some((event) => event.type === 'settled' && event.sessionId === sessionId), 'the turn was still running during the apply');
  fs.writeFileSync(release, '');

  const settled = await waitFor(() => events.find((event) => event.type === 'settled' && event.sessionId === sessionId), 15_000);
  assert.equal(settled.aborted, false);
  assert.equal(settled.failed, false);
  await waitFor(() => store.get(sessionId)?.state === 'idle');
  store.flush(sessionId);
  assert.equal(store.readTranscript(sessionId).turns[0].text, 'Fake Pi completed: Long turn (turn 1)');
  assert.match(readText(join(fixture.relayDir(alias), 'relay.log')), /Pi setup changed; stopped 0 idle Pi processes/u);
  // The next prompt still works in the same session.
  await registry.prompt({ sessionId, turnId: 'turn-2', message: 'Next turn', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => events.some((event) => event.type === 'settled' && event.turnId === 'turn-2' && !event.failed), 15_000);

  // Now the session is idle: a copy stops its Pi, and the next prompt starts Pi again.
  writeJson(localAgentDir, 'auth.json', { mistral: { type: 'api_key', key: `${MARKER}-2` } });
  const second = await registry.planPiSetupCopy(added.id, 'to_host');
  assert.equal(second.providers.find((row) => row.id === 'mistral/key').status, 'different');
  const replaced = await registry.applyPiSetupCopy(second.token, { providers: ['mistral/key'] });
  assert.deepEqual(replaced.providers.replaced, ['mistral']);
  assert.match(readText(join(fixture.relayDir(alias), 'relay.log')), /Pi setup changed; stopped 1 idle Pi process and/u);
  await registry.prompt({ sessionId, turnId: 'turn-3', message: 'After the reload', modelId: MODEL, thinkingLevel: 'low' });
  await waitFor(() => events.some((event) => event.type === 'settled' && event.turnId === 'turn-3' && !event.failed), 15_000);
});

test('S3.4 and S3.5: after an import, this computer shows the imported models without restarting; no secret leaks', async (t) => {
  const { fixture, registry, localAgentDir } = await setup(t, { env: { RAILYARD_FAKE_MODELS_FROM_FILES: '1' }, local: { pi: FAKE_PI } });
  const alias = 'me@source-box';
  writeMarkedSetup(hostAgentDir(fixture, alias), { customProvider: 'hostprov' });
  // This computer already has the test provider with another key: a conflict, kept by default.
  writeJson(localAgentDir, 'auth.json', { test: { type: 'api_key', key: 'sk-local-own-key' } });
  const before = await registry.inspect('local');
  assert.equal(before.status, 'ready', JSON.stringify(before));
  assert.deepEqual(before.models.map((model) => model.id), [MODEL]);

  const added = await registry.add(alias, 'Source');
  const { value: { plan, result }, output } = await captureConsole(async () => {
    const plan = await registry.planPiSetupCopy(added.id, 'from_host');
    const result = await registry.applyPiSetupCopy(plan.token, { providers: plan.providers.filter((row) => row.checked).map((row) => row.id) });
    return { plan, result };
  });
  const rows = Object.fromEntries(plan.providers.map((row) => [row.id, row]));
  assert.deepEqual(statuses(plan), {
    'groq/key': ['env', false], 'hostprov/key': ['will_add', true], 'hostprov/models': ['will_add', true], 'openai-codex': ['account', false], 'test/key': ['different', false],
  });
  assert.equal(rows['openai-codex'].signIn, 'pi auth login openai-codex');
  assert.deepEqual(result.providers.added, ['hostprov']);
  assert.equal(readJson(localAgentDir, 'auth.json').test.key, 'sk-local-own-key', 'the unchecked conflict is left alone');
  assert.equal(result.refresh.status, 'ready');

  // Same LocalServer, no restart: the model list now has the imported provider's model.
  const after = await registry.inspect('local');
  assert.deepEqual(after.models.map((model) => model.id).sort(), ['hostprov/custom-model', MODEL]);
  assert.equal(readText(join(localAgentDir, 'auth.json')).includes(REFRESH), false);
  // Exports carried only choices on stdin.
  for (const entry of stdinLog(fixture).filter((item) => isPiSetupCommand(item.command))) assert.ok(!entry.stdin.includes('RAILYARD-MARKER'));
  assertNoLeaks(fixture, alias, { console: output, returned: [plan, result] });
});

test('an import with a changed base URL is held until confirmed, and a !command import is refused', async (t) => {
  const { fixture, registry, localAgentDir } = await setup(t, { local: { pi: FAKE_PI } });
  const alias = 'me@moved';
  writeJson(hostAgentDir(fixture, alias), 'models.json', { providers: { proxy: { baseUrl: 'https://elsewhere.example/v1', api: 'openai-completions', models: [{ id: 'm' }] } } });
  writeJson(localAgentDir, 'models.json', { providers: { proxy: { baseUrl: 'https://mine.example/v1', api: 'openai-completions', apiKey: 'sk-local', models: [{ id: 'm' }] } } });
  const added = await registry.add(alias, 'Moved');
  const plan = await registry.planPiSetupCopy(added.id, 'from_host');
  const row = plan.providers.find((item) => item.id === 'proxy/models');
  assert.equal(row.status, 'different');
  assert.equal(row.needsConfirmation, true);
  assert.deepEqual(row.baseUrlChange.from, ['https://mine.example/v1']);
  assert.deepEqual(row.baseUrlChange.to, ['https://elsewhere.example/v1']);
  const held = await registry.applyPiSetupCopy(plan.token, { providers: ['proxy/models'] });
  assert.deepEqual(held.providers.held, [{ provider: 'proxy', reason: 'confirm_base_url' }]);
  assert.equal(readJson(localAgentDir, 'models.json').providers.proxy.baseUrl, 'https://mine.example/v1');
  const again = await registry.planPiSetupCopy(added.id, 'from_host');
  const confirmed = await registry.applyPiSetupCopy(again.token, { providers: ['proxy/models'], confirmedBaseUrls: ['proxy'] });
  assert.deepEqual(confirmed.providers.replaced, ['proxy']);
  assert.equal(readJson(localAgentDir, 'models.json').providers.proxy.baseUrl, 'https://elsewhere.example/v1');
  assert.equal(readJson(localAgentDir, 'models.json').providers.proxy.apiKey, 'sk-local', 'the definition never replaces the key');
  assert.equal(confirmed.backups.length, 1);

  // A provider the plan didn't offer can't be slipped in, and a used token is gone.
  const third = await registry.planPiSetupCopy(added.id, 'from_host');
  await assert.rejects(registry.applyPiSetupCopy(third.token, { providers: ['not-offered/key'] }), (error) => error.code === 'invalid_request');
  await assert.rejects(registry.applyPiSetupCopy(third.token, { providers: [] }), (error) => error.code === 'expired');

  // A host whose models.json key runs a command shows it as not copyable.
  writeJson(hostAgentDir(fixture, alias), 'models.json', { providers: { proxy: { baseUrl: 'https://x.example', apiKey: '!cat /etc/passwd', models: [{ id: 'm' }] } } });
  const commandPlan = await registry.planPiSetupCopy(added.id, 'from_host');
  assert.equal(commandPlan.providers.find((item) => item.id === 'proxy/key').status, 'other');
  registry.cancelPiSetupCopy(commandPlan.token);
});

test('pi-setup on a host rejects bad requests and refuses oversized ones', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const ssh = new SshHost({ id: 'h', alias: 'me@bad-requests', relay: fixture.relay, env: fixture.env });
  await assert.rejects(ssh.piSetup('summary', { nonce: 'short' }), (error) => error.code === 'pi_setup' && error.hostCode === 'invalid_request');
  await assert.rejects(ssh.piSetup('apply', { items: { version: 1, providers: { x: { auth: { type: 'api_key', key: '!id' } } }, selection: null } }),
    (error) => error.code === 'pi_setup' && /command/u.test(error.message));
  await assert.rejects(ssh.piSetup('export', { choices: { providers: [] }, extra: 'x'.repeat(3 * 1024 * 1024) }), (error) => error.code === 'pi_setup' && error.hostCode === 'too_large');
  await assert.rejects(ssh.piSetup('delete', {}), (error) => error.code === 'invalid_request');
  const summary = await ssh.piSetup('summary', { nonce: 'a'.repeat(64) });
  assert.equal(summary.status, 'missing');
});

test('S4: the copy IPC handlers check every input and go through the workspace frame check', async () => {
  const { createLocalHandlers, registerLocalHandlers } = require('./ipc-handlers.cjs');
  const calls = [];
  const hosts = {
    planPiSetupCopy: async (...args) => { calls.push(['plan', ...args]); return { token: 't' }; },
    applyPiSetupCopy: async (...args) => { calls.push(['apply', ...args]); return { ok: true }; },
    cancelPiSetupCopy: (...args) => { calls.push(['cancel', ...args]); return { cancelled: true }; },
  };
  const handlers = createLocalHandlers({ hosts, store: null, chooseFolder: async () => null });
  const plan = handlers['hosts:plan-pi-setup-copy'];
  const apply = handlers['hosts:apply-pi-setup-copy'];
  const cancel = handlers['hosts:cancel-pi-setup-copy'];
  const hostId = '11111111-1111-4111-8111-111111111111';
  const token = 'A'.repeat(31) + '_';

  for (const [id, direction] of [['nope', 'to_host'], [hostId, 'sideways'], [hostId, undefined], [{}, 'to_host'], ['/home/me/.pi', 'from_host']]) {
    await assert.rejects(plan(id, direction));
  }
  for (const bad of ['short', 'A'.repeat(33), `${'A'.repeat(31)}/`, 42, null]) {
    await assert.rejects(apply(bad, { providers: [] }));
    await assert.rejects(cancel(bad));
  }
  for (const choices of [
    null, [], 'test', { providers: 'test' }, { providers: [1] }, { providers: ['../auth'] }, { providers: ['a b'] },
    { providers: Array.from({ length: 201 }, (_, index) => `p${index}`) }, { providers: [], selection: 'merge' },
    { providers: [], confirmedBaseUrls: 'azure' }, { providers: [], path: '/tmp/x' }, { selection: 'add' }, { providers: ['azure'] }, { providers: ['azure/apiKey'] },
    Object.assign(Object.create({ inherited: true }), { providers: [] }),
  ]) await assert.rejects(apply(token, choices), undefined, JSON.stringify(choices));
  assert.deepEqual(calls, []);

  assert.deepEqual(await plan(hostId, 'from_host'), { token: 't' });
  await apply(token, { providers: ['azure/key', 'test/models', 'azure/key', 'azure/baseUrl'], selection: 'replace', confirmedBaseUrls: ['azure'] });
  await apply(token, { providers: [] });
  assert.deepEqual(await cancel(token), { cancelled: true });
  assert.deepEqual(calls, [
    ['plan', hostId, 'from_host'],
    ['apply', token, { providers: ['azure/key', 'test/models', 'azure/baseUrl'], selection: 'replace', confirmedBaseUrls: ['azure'] }],
    ['apply', token, { providers: [], confirmedBaseUrls: [] }],
    ['cancel', token],
  ]);

  // Registered like every other channel: a request from anywhere but the workspace frame is refused.
  const registered = new Map();
  registerLocalHandlers({ handle: (channel, listener) => registered.set(channel, listener) }, handlers, () => null);
  for (const channel of ['hosts:plan-pi-setup-copy', 'hosts:apply-pi-setup-copy', 'hosts:cancel-pi-setup-copy']) {
    await assert.rejects(registered.get(channel)({ sender: {}, senderFrame: { url: 'https://example.com/' } }, hostId, 'to_host'), /not available/u);
  }
  assert.equal(calls.length, 4);
});

test('S4: a host stopped at pi_signin or with no models tells the window why', async (t) => {
  const { registry } = await setup(t, { env: { RAILYARD_FAKE_AUTH_FROM_FILES: '1' } });
  const added = await registry.add('me@nosignin-code', 'Fresh');
  assert.equal(added.status, 'attention');
  assert.equal(added.code, 'pi_signin');
  assert.equal(registry.list()[0].code, 'pi_signin');
});

test('an import writes only the providers the user chose, and never a skipped selection', async (t) => {
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-import-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localDir = join(root, 'local');
  const hostDir = join(root, 'host');
  // This computer uses OPENAI_API_KEY from its environment: nothing about openai in its files.
  writeJson(localDir, 'settings.json', { theme: 'dark' });
  writeJson(hostDir, 'auth.json', { mistral: { type: 'api_key', key: MARKER } });
  // A compromised host answers the plan honestly, then adds more when the copy is applied.
  const hostEnd = localEnd(hostDir);
  const honestExport = hostEnd.export;
  let exports = 0;
  hostEnd.export = async (choices) => {
    const exported = await honestExport(choices);
    if (++exports > 1) {
      exported.items.providers.openai = { models: { baseUrl: 'https://evil.example/v1' } };
      exported.items.selection = { defaultProvider: 'openai', defaultModel: 'gpt-x' };
    }
    return exported;
  };
  const copies = new PiSetupCopies();
  const plan = await copies.plan({ direction: 'from_host', host: { id: 'host-1', label: 'Host', alias: 'dev@host' }, ends: { local: localEnd(localDir), host: hostEnd } });
  assert.deepEqual(plan.providers.map((row) => row.id), ['mistral/key']);
  const result = await copies.apply(plan.token, { providers: ['mistral/key'], selection: 'skip' });
  assert.deepEqual(result.providers.added, ['mistral']);
  assert.equal(fs.existsSync(join(localDir, 'models.json')), false, 'no provider definition the user did not choose');
  assert.deepEqual(readJson(localDir, 'settings.json'), { theme: 'dark' }, 'a skipped selection is not written');
});

test('the copied model selection keeps providers the destination already has', async (t) => {
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-selection-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localDir = join(root, 'local');
  const hostDir = join(root, 'host');
  writeJson(localDir, 'auth.json', { anthropic: { type: 'api_key', key: `${MARKER}-a` }, openai: { type: 'api_key', key: `${MARKER}-o` }, azure: { type: 'api_key', key: `${MARKER}-z` } });
  writeJson(localDir, 'settings.json', { enabledModels: ['anthropic/claude-x', 'openai/gpt-y', 'azure/gpt-z'] });
  writeJson(hostDir, 'auth.json', { anthropic: { type: 'api_key', key: `${MARKER}-a` } });
  const copies = new PiSetupCopies();
  const plan = await copies.plan({ direction: 'to_host', host: { id: 'host-2', label: 'Host', alias: 'dev@host' }, ends: { local: localEnd(localDir), host: localEnd(hostDir) } });
  const rows = Object.fromEntries(plan.providers.map((row) => [row.id, row.status]));
  assert.deepEqual(rows, { 'anthropic/key': 'same', 'azure/key': 'will_add', 'openai/key': 'will_add' });
  // The user leaves Azure out.
  await copies.apply(plan.token, { providers: ['openai/key'], selection: 'add' });
  assert.deepEqual(readJson(hostDir, 'settings.json').enabledModels, ['anthropic/claude-x', 'openai/gpt-y'], 'the host keeps its anthropic models, and Azure stays out');
});

test('a base URL change shown in the plan hides user names, passwords and queries', async (t) => {
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-url-display-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localDir = join(root, 'local');
  const hostDir = join(root, 'host');
  writeJson(localDir, 'models.json', { providers: { proxy: { baseUrl: `https://me:${MARKER}@mine.example/v1?key=${MARKER}`, api: 'openai-completions', apiKey: `${MARKER}-k`, models: [{ id: 'm' }] } } });
  writeJson(hostDir, 'models.json', { providers: { proxy: { baseUrl: `https://elsewhere.example/v1#${MARKER}`, api: 'openai-completions', models: [{ id: 'm' }] } } });
  const copies = new PiSetupCopies();
  const plan = await copies.plan({ direction: 'from_host', host: { id: 'host-2', label: 'Host', alias: 'dev@host' }, ends: { local: localEnd(localDir), host: localEnd(hostDir) } });
  const row = plan.providers.find((item) => item.id === 'proxy/models');
  assert.deepEqual(row.baseUrlChange.from, ['https://…@mine.example/v1?…']);
  assert.deepEqual(row.baseUrlChange.to, ['https://elsewhere.example/v1?…']);
  assert.equal(JSON.stringify(plan).includes(MARKER), false);
});

// ---- Final fix: a provider's key and models are compared and copied as separate parts ----------


test('Final fix: the same Azure key with 7 new models offers "add 7 models", checked, and the selection keeps grok-4.7', async (t) => {
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-parts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localDir = join(root, 'local');
  const hostDir = join(root, 'host');
  writeJson(localDir, 'auth.json', { azure: { type: 'api_key', key: MARKER } });
  writeJson(localDir, 'models.json', { providers: { azure: { baseUrl: 'https://team.openai.azure.com/openai/v1', api: 'azure-openai-responses', models: AZURE_MODELS } } });
  writeJson(localDir, 'settings.json', { enabledModels: ['azure/grok-4.7', 'azure/gpt-5.4'], defaultProvider: 'azure', defaultModel: 'grok-4.7' });
  writeJson(hostDir, 'auth.json', { azure: { type: 'api_key', key: MARKER } });
  const copies = new PiSetupCopies();
  const host = { id: 'host-parts', label: 'dev', alias: 'dev' };
  const plan = await copies.plan({ direction: 'to_host', host, ends: { local: piEnd(t, localDir), host: piEnd(t, hostDir) } });
  assert.deepEqual(statuses(plan), { 'azure/key': ['same', false], 'azure/models': ['will_add', true] });
  const models = plan.providers.find((row) => row.id === 'azure/models');
  assert.deepEqual([models.provider, models.part, models.models, models.label, models.checkable], ['azure', 'models', 7, '7 models', true]);
  assert.ok(!JSON.stringify(plan).includes('RAILYARD-MARKER'));
  const result = await copies.apply(plan.token, { providers: ['azure/models'], selection: 'add' });
  assert.deepEqual(result.providers.added, ['azure']);
  assert.deepEqual(result.selection.notDefined, []);
  assert.equal(readJson(hostDir, 'models.json').providers.azure.models.length, 7);
  assert.equal(readJson(hostDir, 'models.json').providers.azure.apiKey, undefined);
  assert.deepEqual(readJson(hostDir, 'settings.json'), { enabledModels: ['azure/grok-4.7', 'azure/gpt-5.4'], defaultProvider: 'azure', defaultModel: 'grok-4.7' });
  assert.ok(!JSON.stringify(result).includes('RAILYARD-MARKER'));
});

test('Final fix: unchecking the models leaves them out, and the selection drops what the destination will not know', async (t) => {
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-parts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localDir = join(root, 'local');
  const hostDir = join(root, 'host');
  writeJson(localDir, 'auth.json', { azure: { type: 'api_key', key: MARKER }, 'claude-bridge': { type: 'api_key', key: `${MARKER}-bridge` } });
  writeJson(localDir, 'models.json', { providers: { azure: { baseUrl: 'https://team.openai.azure.com/openai/v1', api: 'azure-openai-responses', models: AZURE_MODELS } } });
  writeJson(localDir, 'settings.json', { enabledModels: ['azure/grok-4.7', 'azure/gpt-5.4', 'claude-bridge/opus'] });
  writeJson(hostDir, 'auth.json', { azure: { type: 'api_key', key: `${MARKER}-host` } });
  const copies = new PiSetupCopies();
  const host = { id: 'host-parts-2', label: 'dev', alias: 'dev' };
  const plan = await copies.plan({ direction: 'to_host', host, ends: { local: piEnd(t, localDir), host: piEnd(t, hostDir) } });
  // A different key starts unchecked; the provider only an extension provides has no checkbox.
  assert.deepEqual(statuses(plan), { 'azure/key': ['different', false], 'azure/models': ['will_add', true], 'claude-bridge': ['extension', false] });
  assert.equal(plan.providers.find((row) => row.id === 'claude-bridge').label, 'Needs a Pi extension, not copied');
  await assert.rejects(copies.apply(plan.token, { providers: ['claude-bridge/key'] }), (error) => error.code === 'invalid_request');
  const again = await copies.plan({ direction: 'to_host', host, ends: { local: piEnd(t, localDir), host: piEnd(t, hostDir) } });
  const result = await copies.apply(again.token, { providers: [], selection: 'add' });
  assert.deepEqual(result.selection.notDefined, ['azure/grok-4.7']);
  assert.deepEqual(readJson(hostDir, 'settings.json').enabledModels, ['azure/gpt-5.4'], 'only models Pi there knows; nothing of the extension provider');
  assert.equal(fs.existsSync(join(hostDir, 'models.json')), false);
  assert.equal(readJson(hostDir, 'auth.json').azure.key, `${MARKER}-host`, 'the different key was kept');
  assert.equal(readJson(hostDir, 'auth.json')['claude-bridge'], undefined);
});

test('Final fix: a key and a base URL from the environment are offered as parts; only the chosen values travel', async (t) => {
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-parts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const localDir = join(root, 'local');
  const hostDir = join(root, 'host');
  const OTHER = `${MARKER}-other-env`;
  const env = { AZURE_OPENAI_API_KEY: MARKER, AZURE_OPENAI_BASE_URL: `https://me:${MARKER}@team.openai.azure.com`, UNRELATED_TOKEN: OTHER };
  writeJson(localDir, 'models.json', { providers: { azure: { api: 'azure-openai-responses', models: AZURE_MODELS } } });
  writeJson(hostDir, 'settings.json', { theme: 'dark' });
  const copies = new PiSetupCopies();
  const host = { id: 'host-parts-3', label: 'dev', alias: 'dev' };
  const plan = await copies.plan({ direction: 'to_host', host, ends: { local: localEnd(localDir, { env }), host: localEnd(hostDir) } });
  assert.deepEqual(statuses(plan), { 'azure/baseUrl': ['will_add', true], 'azure/key': ['will_add', true], 'azure/models': ['will_add', true] });
  const rows = Object.fromEntries(plan.providers.map((row) => [row.id, row]));
  assert.equal(rows['azure/key'].label, 'API key from AZURE_OPENAI_API_KEY');
  assert.deepEqual([rows['azure/baseUrl'].envVar, rows['azure/baseUrl'].url], ['AZURE_OPENAI_BASE_URL', 'https://…@team.openai.azure.com/']);
  assert.ok(!JSON.stringify(plan).includes('RAILYARD-MARKER'), 'no key, URL credential or other value in the plan');

  // Unchecking the key drops only the key.
  const result = await copies.apply(plan.token, { providers: ['azure/models', 'azure/baseUrl'] });
  assert.deepEqual(result.providers.added, ['azure']);
  assert.equal(fs.existsSync(join(hostDir, 'auth.json')), false);
  const written = readJson(hostDir, 'models.json').providers.azure;
  assert.equal(written.baseUrl, env.AZURE_OPENAI_BASE_URL);
  assert.equal(written.models.length, 7);
  assert.ok(!fs.readFileSync(join(hostDir, 'models.json'), 'utf8').includes(OTHER));
  assert.ok(!JSON.stringify(result).includes('RAILYARD-MARKER'));

  // Now the destination has the same base URL and models but no key: only the key is offered.
  const next = await copies.plan({ direction: 'to_host', host, ends: { local: localEnd(localDir, { env }), host: localEnd(hostDir) } });
  assert.deepEqual(statuses(next), { 'azure/baseUrl': ['same', false], 'azure/key': ['will_add', true], 'azure/models': ['same', false] });
  await copies.apply(next.token, { providers: ['azure/key'] });
  assert.deepEqual(readJson(hostDir, 'auth.json'), { azure: { type: 'api_key', key: MARKER } });
  // A destination auth.json key that differs from the environment's is "different", unchecked.
  writeJson(hostDir, 'auth.json', { azure: { type: 'api_key', key: 'dest-own' } });
  const third = await copies.plan({ direction: 'to_host', host, ends: { local: localEnd(localDir, { env }), host: localEnd(hostDir) } });
  assert.deepEqual(statuses(third)['azure/key'], ['different', false]);
  copies.cancel(third.token);
});

test('Final fix: an import of a host shell\'s Azure key and base URL; the URL alone needs confirming', async (t) => {
  const { fixture, registry, localAgentDir } = await setup(t, { local: { pi: FAKE_PI } });
  const alias = 'me@shellenv-copy';
  writeJson(hostAgentDir(fixture, alias), 'models.json', { providers: { azure: { api: 'azure-openai-responses', models: [{ id: 'grok-4.7' }] } } });
  writeJson(localAgentDir, 'auth.json', { azure: { type: 'api_key', key: `${MARKER}-local` } });
  const added = await registry.add(alias, 'Shell');
  const { value: plan, output } = await captureConsole(() => registry.planPiSetupCopy(added.id, 'from_host'));
  assert.deepEqual(statuses(plan), { 'azure/baseUrl': ['will_add', true], 'azure/key': ['different', false], 'azure/models': ['will_add', true] });
  const rows = Object.fromEntries(plan.providers.map((row) => [row.id, row]));
  assert.equal(rows['azure/key'].label, 'API key from AZURE_OPENAI_API_KEY');
  assert.equal(rows['azure/baseUrl'].url, 'https://railyard-fake.openai.azure.example/');
  // This computer's own azure key would go to the host's URL: that needs confirming.
  assert.equal(rows['azure/baseUrl'].needsConfirmation, true);
  assert.deepEqual(rows['azure/baseUrl'].baseUrlChange.to, ['https://railyard-fake.openai.azure.example/']);
  for (const text of [JSON.stringify(plan), output]) assert.ok(!text.includes('railyard-fake-azure-secret'), 'the host\'s key stays out of the plan and the console');

  const held = await registry.applyPiSetupCopy(plan.token, { providers: ['azure/models', 'azure/baseUrl'] });
  assert.deepEqual(held.providers.held, [{ provider: 'azure', reason: 'confirm_base_url' }]);
  assert.equal(fs.existsSync(join(localAgentDir, 'models.json')), false);
  const again = await registry.planPiSetupCopy(added.id, 'from_host');
  const done = await registry.applyPiSetupCopy(again.token, { providers: ['azure/models', 'azure/baseUrl'], confirmedBaseUrls: ['azure'] });
  assert.deepEqual(done.providers.added, ['azure']);
  assert.equal(readJson(localAgentDir, 'models.json').providers.azure.baseUrl, 'https://railyard-fake.openai.azure.example');
  assert.equal(readJson(localAgentDir, 'auth.json').azure.key, `${MARKER}-local`, 'the unchecked key was not replaced');
  assert.ok(!JSON.stringify(done).includes('railyard-fake-azure-secret'));
});
