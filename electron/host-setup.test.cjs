const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { SshHost, HostError } = require('./ssh-host.cjs');
const { STEP_IDS } = require('./host-setup.cjs');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { makeSshFixture } = require('../tests/ssh-helpers.cjs');

const host = (fixture, alias, env = fixture.env) => new SshHost({ id: 'host-1', alias, relay: fixture.relay, env });
const statuses = (steps) => Object.fromEntries(steps.map((step) => [step.id, step.status]));

test('H1: the steps run in the planned order', () => {
  assert.deepEqual(STEP_IDS, ['reach', 'host_key', 'sign_in', 'platform', 'node', 'pi', 'linger', 'relay_files', 'relay_install', 'relay_start', 'pi_signin']);
});

test('H1.1: every R4.5 case gives its own message, unchanged, on the right step', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  // alias → [code, step, status]. ⚠ ('action') where a one-click or assisted fix exists.
  const cases = {
    unreachable: ['unreachable', 'reach', 'failed'],
    'hostkey-new': ['host_key', 'host_key', 'action'],
    'refused-key': ['auth', 'sign_in', 'action'],
    nospace: ['node_space', 'node', 'failed'],
    linger: ['linger', 'linger', 'action'],
    // H6: an open relay folder of the user's is fixed by itself (below); another user's is explained.
    'foreign-owner': ['foreign_folder', 'relay_files', 'failed'],
    nosignin: ['pi_signin', 'pi_signin', 'action'],
  };
  // As in R4.5: a Mac with Node in Homebrew's or /usr/local's bin cannot fake a host without Node.
  if (['/opt/homebrew/bin/node', '/usr/local/bin/node'].some((path) => fs.existsSync(path))) delete cases.nospace;
  const messages = new Set();
  for (const [name, [code, stepId, status]] of Object.entries(cases)) {
    const alias = `me@${name}`;
    const ssh = host(fixture, alias);
    const reports = [];
    ssh.on('setup', (steps) => reports.push(steps));
    const error = await ssh.connect().then(() => null, (failure) => failure);
    ssh.close();
    assert.ok(error instanceof HostError, `${name}: ${error?.message}`);
    assert.equal(error.code, code, `${name}: ${error.message}`);
    const steps = reports.at(-1);
    const index = STEP_IDS.indexOf(stepId);
    assert.deepEqual(steps.map((step) => step.status), STEP_IDS.map((_, i) => i < index ? 'ok' : i === index ? status : 'pending'), name);
    const failed = steps[index];
    assert.equal(failed.message, error.message, `${name}: the step shows the error's own message`);
    assert.equal(failed.code, code);
    if (status === 'action') assert.ok(failed.action?.label, `${name}: an action is offered`);
    else assert.equal(failed.action, undefined);
    assert.doesNotMatch(failed.message, /Name or service not known|\(publickey\)|strict checking|\r/u, 'no raw ssh output');
    messages.add(failed.message);
  }
  assert.equal(messages.size, Object.keys(cases).length, 'every failure has its own message');

  // A relay refuses a relay folder others can access; the setup closes it by itself (H6,
  // automatic chmod) and says so, and the relay then starts.
  const direct = host(fixture, 'me@insecure-direct');
  await direct.prepareRelay();
  const refused = await direct.openRelay().then(() => null, (failure) => failure);
  direct.close();
  assert.equal(refused?.code, 'insecure_folder');
  const fixed = host(fixture, 'me@insecure-direct');
  const result = await fixed.connect();
  fixed.close();
  assert.equal(fs.statSync(fixture.relayDir('insecure-direct')).mode & 0o777, 0o700);
  assert.match(result.steps.find((step) => step.id === 'relay_files').note, /^Closed ~\/\.railyard\/relay on me@insecure-direct to other users/u);
  // ~/.railyard/relay belonging to another user is never touched: its mode is unchanged.
  fs.chmodSync(fixture.relayDir('foreign-owner'), 0o755);
  await host(fixture, 'me@foreign-owner').connect().catch(() => {});
  assert.equal(fs.statSync(fixture.relayDir('foreign-owner')).mode & 0o777, 0o755);

  // A damaged upload fails on the relay install step with R4.3's message.
  const corrupt = host(fixture, 'me@damaged', { ...fixture.env, RAILYARD_FAKE_SSH_CORRUPT: '1' });
  const reports = [];
  corrupt.on('setup', (steps) => reports.push(steps));
  await assert.rejects(corrupt.connect(), (error) => error.code === 'checksum');
  corrupt.close();
  const last = statuses(reports.at(-1));
  assert.equal(last.relay_install, 'failed');
  assert.equal(last.relay_files, 'ok');
  assert.equal(last.relay_start, 'pending');
  assert.match(reports.at(-1).find((step) => step.id === 'relay_install').message, /damaged in transfer twice/u);
});

test('H1.2: a fresh fake host shows the steps ticking in order, ending at Connected', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  const events = [];
  const localServer = new LocalServer({ env: fixture.env, executablePath: join(fixture.root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, emit: (event) => events.push(event), idleMs: 60_000 });
  registry.load();
  t.after(() => registry.close());

  const info = await registry.add('dev@fresh-box', 'Fresh box');
  assert.equal(info.status, 'connected');
  assert.deepEqual(info.steps.map((step) => [step.id, step.status]), STEP_IDS.map((id) => [id, 'ok']));

  const hostEvents = events.filter((event) => event.type === 'host').map((event) => event.host);
  const reports = hostEvents.filter((entry) => entry.steps && entry.status === 'connecting').map((entry) => entry.steps);
  assert.ok(reports.length >= STEP_IDS.length * 2, 'a progress event per step start and finish');
  // Exactly one step is running at a time, every step before it is ✓ and every step after it is waiting.
  let highest = -1;
  for (const steps of reports) {
    const running = steps.findIndex((step) => step.status === 'running');
    const done = steps.filter((step) => step.status === 'ok').length;
    assert.ok(steps.every((step, i) => step.status === (i < done ? 'ok' : running === i ? 'running' : 'pending')), JSON.stringify(statuses(steps)));
    assert.ok(done >= highest, 'steps never go back');
    highest = done;
  }
  assert.deepEqual(STEP_IDS.map((id, i) => reports.some((steps) => steps[i].status === 'running' && steps.filter((step) => step.status === 'ok').length === i)), STEP_IDS.map(() => true), 'every step runs, in order');
  assert.equal(hostEvents.at(-1).status, 'connected');
});

// Every file under a folder: path, type, mode, size and content (or link target).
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

test('H1.3: running only the checks leaves every fixture host\'s files byte-identical', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const names = ['fresh', 'installed', 'nonode', 'oldnode', 'nvmnode', 'nodl', 'nospace', 'nopi', 'oldpi', 'linger', 'lingerfix', 'linger-refused', 'insecure', 'foreign-owner', 'nosignin', 'hostkey-new', 'hostkey-changed', 'refused-key', 'unreachable'];
  const expected = {
    fresh: { relay_files: 'ok', relay_install: 'unchecked', relay_start: 'unchecked', pi_signin: 'unchecked' },
    installed: { relay_install: 'ok', relay_start: 'unchecked', pi_signin: 'unchecked' },
    // Railyard's own Node.js is installed only when it connects; nvm's is found by the check.
    nonode: { node: 'unchecked', pi: 'ok' },
    oldnode: { node: 'unchecked' },
    nodl: { node: 'unchecked' },
    nvmnode: { node: 'ok' },
    nospace: { node: 'failed', pi: 'pending' },
    // Railyard installs its own Pi (H3) only when it connects.
    nopi: { pi: 'unchecked' },
    oldpi: { pi: 'unchecked' },
    linger: { linger: 'action' },
    // H6: closed automatically when it connects; another user's folder is explained.
    insecure: { relay_files: 'unchecked', relay_install: 'unchecked' },
    'foreign-owner': { relay_files: 'failed', relay_install: 'pending' },
    'hostkey-new': { reach: 'ok', host_key: 'action' },
    lingerfix: { linger: 'action' },
    'linger-refused': { linger: 'action' },
    // H4: a changed key's step reads ssh's own configuration (ssh -G, on this computer) for the command it shows.
    'hostkey-changed': { reach: 'ok', host_key: 'action' },
    'refused-key': { host_key: 'ok', sign_in: 'action' },
    unreachable: { reach: 'failed', host_key: 'pending' },
  };
  if (['/opt/homebrew/bin/node', '/usr/local/bin/node'].some((path) => fs.existsSync(path))) for (const name of ['nonode', 'oldnode', 'nodl', 'nospace']) delete expected[name];
  for (const name of names) {
    const alias = `me@${name}`;
    // Give each reachable host a home with the files a real one has: shell startup files, a
    // Pi setup, and for one host an installed relay. Reaching the host once creates its home.
    const home = fixture.home(name);
    fs.mkdirSync(join(home, '.pi', 'agent'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(join(home, '.bashrc'), 'case $- in *i*) ;; *) return;; esac\nexport AZURE_OPENAI_BASE_URL=https://example.invalid\n');
    fs.writeFileSync(join(home, '.pi', 'agent', 'settings.json'), '{"defaultModel":"test/test-model"}\n');
    if (name === 'installed') await host(fixture, alias).prepareRelay();
    await host(fixture, alias).run('true', '').catch(() => {});
    const before = hashTree(home);
    const callsBefore = fixture.sshCalls().length;
    const ssh = host(fixture, alias);
    const reports = [];
    const result = await ssh.checkSetup((steps) => reports.push(steps));
    ssh.close();
    assert.equal(hashTree(home), before, `${name}: the checks changed nothing`);
    assert.equal(fs.existsSync(join(home, '.railyard', 'relay', 'relay.sock')), false, `${name}: no relay was started`);
    assert.deepEqual(result.steps, reports.at(-1));
    // Only the read-only host check ran: no upload, no relay command.
    assert.deepEqual(fixture.sshCalls().slice(callsBefore).filter((args) => !args.includes('-G')).map((args) => args.at(-1)), ['sh -s'], name);
    const got = statuses(result.steps);
    for (const [step, status] of Object.entries(expected[name] ?? {})) assert.equal(got[step], status, `${name}: ${step}`);
    assert.equal(result.ok, !result.steps.some((step) => step.status === 'failed' || step.status === 'action'), name);
  }
});
