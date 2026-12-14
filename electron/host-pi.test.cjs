// H3: Pi on a remote host (docs/host-setup-plan.md). Fake ssh hosts (tests/fake-ssh.cjs) and
// a local fixture standing in for Pi's release (tests/ssh-helpers.cjs makePiDist): no test
// reaches the npm registry.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { SshHost, HostError, connectCommand } = require('./ssh-host.cjs');
const { relayCommand } = require('./host-node.cjs');
const { PI_RELEASE, piRelease, piCandidates, selectPi, describePi, piInstallPlan, piRecord, piHostCommand } = require('./host-pi.cjs');
const { parseRequest } = require('../relay/protocol.cjs');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { makeSshFixture, makePiDist, FAKE_DEP } = require('../tests/ssh-helpers.cjs');
const { execFileSync } = require('node:child_process');

const FIXTURE_PI = '1.99.0';
const MODEL = 'test/test-model';
const remoteCommands = (fixture, from = 0) => fixture.sshCalls().slice(from).map((args) => args.at(-1));
const piOps = (commands) => commands.map((command) => / - (busy|install|update-npm|update-managed) [A-Za-z0-9_-]+$/u.exec(command)?.[1]).filter(Boolean);
const railyardPi = (fixture, name) => join(fixture.home(name), '.railyard', 'pi', FIXTURE_PI, 'node_modules', '.bin', 'pi');
const readVersion = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).version;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sshHost(fixture, alias, extra = {}) {
  return new SshHost({ id: 'host-1', alias, relay: fixture.relay, env: fixture.env, nodeCacheDir: join(fixture.root, 'node-cache'), ...extra });
}

async function makeRegistry(t, fixture, env = fixture.env) {
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env, executablePath: join(fixture.root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env, emit: () => {}, idleMs: 60_000 });
  registry.load();
  t.after(() => registry.close());
  return { registry, hostsFile: () => JSON.parse(fs.readFileSync(join(userData, 'hosts.json'), 'utf8')) };
}

// Every file under a folder: path, type, mode, size and content (or link target). skip: relative
// paths left out.
function hashTree(dir, skip = []) {
  const hash = createHash('sha256');
  const walk = (path, relative) => {
    if (skip.includes(relative)) return;
    const info = fs.lstatSync(path);
    hash.update(`${relative}\0${info.mode}\0`);
    if (info.isSymbolicLink()) hash.update(`link:${fs.readlinkSync(path)}\0`);
    else if (info.isDirectory()) for (const name of fs.readdirSync(path).sort()) walk(join(path, name), `${relative}/${name}`);
    else hash.update(fs.readFileSync(path));
  };
  walk(dir, '.');
  return hash.digest('hex');
}

// A Pi setup like a real one: settings, a sign-in and a session, in the host's ~/.pi.
function writePiSetup(home) {
  const agent = join(home, '.pi', 'agent');
  fs.mkdirSync(join(agent, 'sessions', '--work--'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(agent, 'settings.json'), `{"defaultModel":"${MODEL}"}\n`);
  fs.writeFileSync(join(agent, 'auth.json'), '{"test":{"type":"api_key","key":"sk-test"}}\n', { mode: 0o600 });
  fs.writeFileSync(join(agent, 'sessions', '--work--', 'one.jsonl'), '{"type":"session"}\n');
}

test('H3: the pinned Pi release is checked, and the test override only reads a local folder', () => {
  assert.match(PI_RELEASE.version, /^\d+\.\d+\.\d+$/u);
  assert.match(PI_RELEASE.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/u);
  assert.equal(PI_RELEASE.spec, `@earendil-works/pi-coding-agent@${PI_RELEASE.version}`);
  const release = piRelease({});
  assert.equal(release.version, PI_RELEASE.version);
  // The lockfile pins every package it installs, Pi's own with the pinned integrity.
  const lock = JSON.parse(release.packageLock);
  assert.equal(lock.packages['node_modules/@earendil-works/pi-coding-agent'].integrity, PI_RELEASE.integrity);
  const entries = Object.entries(lock.packages).filter(([name]) => name);
  assert.ok(entries.length > 50);
  for (const [name, entry] of entries) {
    assert.match(entry.integrity ?? '', /^sha512-/u, `${name} has an integrity hash`);
    assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//u, `${name} comes from the npm registry`);
  }
  assert.equal(JSON.parse(release.packageJson).dependencies['@earendil-works/pi-coding-agent'], PI_RELEASE.version);
  for (const value of ['https://example.com/pi/', 'http://127.0.0.1:8080/', 'file:///tmp/x', "file:///tmp/a'b/"]) {
    assert.throws(() => piRelease({ RAILYARD_TEST_PI_DIST: value }), /file:\/\/ folder URL/u, value);
  }
});

test('H3: finding Pi, read-only: kinds, the version rule and the choice', () => {
  const home = '/home/u';
  const nvm = `${home}/.nvm/versions/node/v22.22.2`;
  const line = (version, flags, path, real = path) => `${version}|${flags}|${path}|${real}`;
  const found = piCandidates([
    line('1.0.4', 'wn', `${nvm}/bin/pi`, `${nvm}/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`),
    line('1.5.0', 'mw', `${home}/.pi/agent/bin/pi`),
    line('1.8.0', '', '/usr/bin/pi'),
    line('1.9.1', '', `${home}/.railyard/pi/1.9.1/node_modules/.bin/pi`, `${home}/.railyard/pi/1.9.1/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`),
    line('1.3.0', 'w', '/opt/homebrew/bin/pi', '/opt/homebrew/Cellar/pi/1.3.0/libexec/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),
    // Same real file twice, and lines that are not safe paths: dropped.
    line('1.0.4', 'w', `${home}/.local/bin/pi`, `${nvm}/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`),
    line('1.9.9', '', "/tmp/it's/pi"),
    line('1.9.9', '', '/tmp/../etc/pi'),
    'garbage',
  ], home);
  assert.deepEqual(found.map(({ kind, version }) => [kind, version]), [['npm', '1.0.4'], ['managed', '1.5.0'], ['other', '1.8.0'], ['railyard', '1.9.1'], ['other', '1.3.0']]);
  assert.equal(found[0].prefix, nvm);
  // A supported Pi anywhere is used as is.
  const values = (lines) => ({ home, piFound: lines });
  assert.equal(selectPi(values([line('1.0.4', 'p', '/usr/bin/pi'), line('1.9.1', '', `${nvm}/bin/pi`), line('1.10.0', '', `${home}/.local/bin/pi`)])).use.path, `${home}/.local/bin/pi`, 'the newest');
  assert.equal(selectPi(values([line('1.9.1', 'p', '/usr/bin/pi'), line('1.10.0', '', `${home}/.local/bin/pi`)])).use.path, '/usr/bin/pi', 'the SSH PATH’s when it is supported');
  assert.equal(selectPi(values([line('1.9.1', 'p', '/usr/bin/pi'), line('1.10.0', '', `${home}/.local/bin/pi`)]), { path: `${home}/.local/bin/pi` }).use.path, `${home}/.local/bin/pi`, 'the recorded one');
  // Too old: update in place what updates itself, else install Railyard's.
  assert.equal(selectPi(values([line('1.8.0', 'p', '/usr/bin/pi'), line('1.0.4', 'w', `${nvm}/bin/pi`, `${nvm}/lib/node_modules/@earendil-works/pi-coding-agent/cli.js`)])).update.kind, 'npm');
  assert.equal(selectPi(values([line('1.5.0', 'mw', `${home}/.pi/agent/bin/pi`)])).update.kind, 'managed');
  assert.ok(selectPi(values([line('1.0.4', '', `${nvm}/bin/pi`, `${nvm}/lib/node_modules/@earendil-works/pi-coding-agent/cli.js`)])).install, 'an npm prefix the user cannot write');
  assert.ok(selectPi(values([line('1.8.0', 'p', '/usr/bin/pi')])).install);
  assert.ok(selectPi(values([line('1.3.0', 'w', '/opt/homebrew/bin/pi', '/opt/homebrew/Cellar/pi/1.3.0/libexec/lib/node_modules/@earendil-works/pi-coding-agent/cli.js')])).install, 'never npm inside Homebrew’s Cellar');
  assert.ok(selectPi(values([line('', 'p', '/usr/bin/pi')])).install, 'a Pi that would not say its version');
  assert.ok(selectPi(values([])).install);
  // What the step says.
  assert.equal(describePi({ path: `${home}/.local/bin/pi`, version: '1.9.5', source: 'other' }, 'dev', home), 'Using Pi 1.9.5 at ~/.local/bin/pi.');
  assert.equal(describePi({ path: `${nvm}/bin/pi`, version: '1.10.0', source: 'npm', updated: true, from: '1.0.4' }, 'dev', home), 'Updated Pi on dev from 1.0.4 to 1.10.0.');
  assert.equal(describePi({ path: 'x', version: '1.10.0', source: 'railyard', installed: true }, 'dev', home), 'Installed Pi 1.10.0 in ~/.railyard/pi.');
  // hosts.json keeps only a valid record.
  assert.deepEqual(piRecord({ path: `${nvm}/bin/pi`, version: '1.10.0', source: 'npm', updated: true }), { path: `${nvm}/bin/pi`, version: '1.10.0', source: 'npm', railyard: false });
  for (const bad of [{ path: '/x/notpi', version: '1.0.0', source: 'npm' }, { path: '/x/pi', version: 'v1', source: 'npm' }, { path: "/x'/pi", version: '1.0.0', source: 'npm' }, { path: '/x/pi', version: '1.0.0', source: 'brew' }]) {
    assert.equal(piRecord(bad), undefined, JSON.stringify(bad));
  }
});

test('H3: installing Pi is planned read-only, and refused with a reason when it cannot work', () => {
  const release = piRelease({});
  const node = { path: '/h/.nvm/versions/node/v22.22.2/bin/node', version: 'v22.22.2' };
  const plan = piInstallPlan('dev', { freeKb: '9000000', railyardPis: ' 1.9.1 1.9.5 1.10.0 junk' }, node, release, HostError);
  assert.deepEqual(plan, { version: release.version, remove: ['1.9.1'] }, 'the newest other version stays as a fallback');
  const failures = [
    [{ freeKb: '10240' }, node, 'pi_space', /about 400 MB free in your home folder on dev.*only 10 MB is free/u],
    [{ freeKb: '9000000' }, { ...node, version: 'v22.14.0' }, 'pi_node', /Pi needs Node.js 22\.19 or newer.*v22\.14\.0/u],
    [{ freeKb: '9000000' }, null, 'pi_install', /needs Node.js on dev/u],
  ];
  for (const [values, chosen, code, message] of failures) {
    assert.throws(() => piInstallPlan('dev', values, chosen, release, HostError), (error) => error instanceof HostError && error.code === code && message.test(error.message), code);
  }
  // Commands run on the host take only validated values.
  assert.throws(() => piHostCommand("/h/it's/node", 'busy', {}));
  assert.throws(() => piHostCommand('/h/node', 'rm', {}));
  assert.match(piHostCommand('/h/node', 'busy', { protocol: 1 }), /^'\/h\/node' - busy [A-Za-z0-9_-]+$/u);
  assert.throws(() => relayCommand('/h/node', '', ['connect'], '/h/bin/pi; rm -rf ~'));
  assert.throws(() => relayCommand('/h/node', '', ['connect'], '/h/../pi'));
  assert.throws(() => connectCommand('/h/node', '/h/bin/notpi'));
  // The relay accepts use_pi only with an absolute path to a pi.
  assert.deepEqual(parseRequest(JSON.stringify({ id: 'a', type: 'use_pi', path: '/h/bin/pi', reload: true })).params, { path: '/h/bin/pi', reload: true });
  for (const params of [{}, { path: 'pi' }, { path: '/h/bin/node' }, { path: '/h/../bin/pi' }, { path: '/h/bin/pi', reload: 'yes' }, { path: '/h/bin/pi', extra: 1 }]) {
    assert.throws(() => parseRequest(JSON.stringify({ id: 'a', type: 'use_pi', ...params })), JSON.stringify(params));
  }
});

test('H3.1: a host with no Pi gets Railyard\'s Pi and reaches the Pi sign-in step; reconnecting installs nothing', async (t) => {
  const fixture = await makeSshFixture({ RAILYARD_FAKE_ARGS_LOG: '', RAILYARD_FAKE_LOG_PATH: '1' });
  fixture.env.RAILYARD_FAKE_ARGS_LOG = join(fixture.root, 'pi-args.log');
  t.after(() => fixture.cleanup());
  const { registry, hostsFile } = await makeRegistry(t, fixture);
  const home = fixture.home('nopi-fresh');
  fs.mkdirSync(home, { recursive: true });
  const info = await registry.add('dev@nopi-fresh', 'No Pi');
  assert.equal(info.status, 'connected', info.message);
  const steps = Object.fromEntries(info.steps.map((step) => [step.id, step]));
  assert.equal(steps.pi.status, 'ok');
  assert.equal(steps.pi.note, `Installed Pi ${FIXTURE_PI} in ~/.railyard/pi.`);
  assert.equal(steps.pi_signin.status, 'ok', 'the Pi sign-in step ran with Railyard’s Pi');
  const installed = railyardPi(fixture, 'nopi-fresh');
  assert.equal(readVersion(join(home, '.railyard', 'pi', FIXTURE_PI, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json')), FIXTURE_PI);
  // Nothing outside ~/.railyard: no npm cache or log in ~/.npm, no staging folder left.
  assert.deepEqual(fs.readdirSync(home).sort(), ['.railyard']);
  assert.deepEqual(fs.readdirSync(join(home, '.railyard', 'pi')), [FIXTURE_PI]);
  assert.equal(fs.statSync(join(home, '.railyard', 'pi')).mode & 0o777, 0o700);
  let commands = remoteCommands(fixture);
  assert.deepEqual(piOps(commands), ['install']);
  assert.equal(commands.at(-1), connectCommand(join(fixture.home('nopi-fresh'), '..', 'bin', 'node'), installed));
  assert.deepEqual(hostsFile().hosts[0].pi, { path: installed, version: FIXTURE_PI, source: 'railyard', railyard: true });
  // The relay runs that Pi, with the chosen Node.js's folder first on its PATH.
  const runtime = registry.remote(info.id).ssh.runtime;
  assert.equal(runtime.version, FIXTURE_PI);
  const started = fs.readFileSync(fixture.env.RAILYARD_FAKE_ARGS_LOG, 'utf8').trim().split('\n').map((entry) => JSON.parse(entry)).filter((entry) => entry.pathFirst);
  assert.ok(started.length > 0);
  for (const entry of started) assert.equal(entry.pathFirst, join(fixture.root, 'hosts', 'nopi-fresh', 'bin'));

  // Reconnect: the recorded Pi is found and used; nothing is installed again.
  const before = fixture.sshCalls().length;
  registry.disconnect(info.id);
  const again = await registry.connect(info.id);
  assert.equal(again.status, 'connected');
  assert.equal(again.steps.find((step) => step.id === 'pi').note, `Using Pi ${FIXTURE_PI} that Railyard installed.`);
  commands = remoteCommands(fixture, before);
  assert.deepEqual(piOps(commands), []);
  assert.equal(commands.at(-1), connectCommand(join(fixture.home('nopi-fresh'), '..', 'bin', 'node'), installed));
});

test('H3.1: a host whose only Node.js is Homebrew\'s (npm next to node, not in the Cellar prefix) gets Railyard\'s Pi', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const brew = join(fixture.root, 'hosts', 'brewnode', 'sys', 'opt', 'homebrew');
  const ssh = sshHost(fixture, 'dev@brewnode');
  const result = await ssh.connect();
  ssh.close();
  // The host check found Homebrew's node by its /opt/homebrew/bin path; it runs from the Cellar.
  assert.equal(result.node.path, join(brew, 'bin', 'node'));
  assert.equal(fs.existsSync(join(brew, 'Cellar', 'node', process.versions.node, 'lib', 'node_modules')), false);
  assert.equal(result.pi.installed, true);
  assert.equal(result.pi.path, railyardPi(fixture, 'brewnode'));
  assert.equal(result.runtime.version, FIXTURE_PI);
  assert.deepEqual(piOps(remoteCommands(fixture)), ['install']);
});

test('H3.1: a corrupted Pi package is refused and nothing is installed', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const corrupt = makePiDist(join(fixture.root, 'pi-dist-corrupt'), { corrupt: true });
  const ssh = sshHost(fixture, 'dev@nopi-corrupt', { env: { ...fixture.env, RAILYARD_TEST_PI_DIST: corrupt } });
  const reports = [];
  ssh.on('setup', (steps) => reports.push(steps));
  const error = await ssh.connect().then(() => null, (failure) => failure);
  ssh.close();
  assert.equal(error?.code, 'pi_checksum', error?.message);
  assert.match(error.message, /did not match Railyard's pinned integrity hash, so nothing was installed/u);
  const step = reports.at(-1).find((entry) => entry.id === 'pi');
  assert.equal(step.status, 'failed');
  assert.equal(step.message, error.message);
  assert.deepEqual(fs.readdirSync(join(fixture.home('nopi-corrupt'), '.railyard', 'pi')), [], 'no staging folder or cache left');
});

test('H3.2: Pi 1.0.4 installed by npm is updated in place and the result says so; one installed another way gets Railyard\'s Pi', async (t) => {
  const fixture = await makeSshFixture({ RAILYARD_FAKE_LOG_PATH: '1' });
  fixture.env.RAILYARD_FAKE_ARGS_LOG = join(fixture.root, 'pi-args.log');
  t.after(() => fixture.cleanup());
  const { registry, hostsFile } = await makeRegistry(t, fixture);

  // The `dev` case: v18 first on PATH, nvm's v22.22.2 with an npm global Pi 1.0.4, not on PATH.
  const prefix = join(fixture.home('oldpi-npm-dev'), '.nvm', 'versions', 'node', 'v22.22.2');
  const info = await registry.add('dev@oldpi-npm-dev', 'Dev');
  assert.equal(info.status, 'connected', info.message);
  assert.equal(info.steps.find((step) => step.id === 'node').note, 'Using Node.js v22.22.2 from nvm.');
  assert.equal(info.steps.find((step) => step.id === 'pi').note, `Updated Pi on dev@oldpi-npm-dev from 1.0.4 to ${FIXTURE_PI}.`);
  assert.equal(readVersion(join(prefix, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json')), FIXTURE_PI, 'updated where npm installed it');
  assert.equal(fs.readlinkSync(join(prefix, 'bin', 'pi')), '../lib/node_modules/@earendil-works/pi-coding-agent/cli.js');
  assert.equal(fs.existsSync(join(fixture.home('oldpi-npm-dev'), '.railyard', 'pi')) && fs.readdirSync(join(fixture.home('oldpi-npm-dev'), '.railyard', 'pi')).length, 0, 'no Railyard Pi, no staging left');
  // Review fix: every package comes from the pinned lockfile (npm ci, integrity-checked), laid
  // out as a global npm install: Pi's dependency at the lockfile's version, inside Pi's folder.
  const piFolder = join(prefix, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent');
  assert.equal(readVersion(join(piFolder, 'node_modules', FAKE_DEP.name, 'package.json')), FAKE_DEP.version);
  assert.deepEqual(fs.readdirSync(join(prefix, 'lib', 'node_modules', '@earendil-works')), ['pi-coding-agent'], 'no staging or old copy left in the npm prefix');
  assert.deepEqual(fs.readdirSync(join(prefix, 'lib', 'node_modules')).sort(), ['@earendil-works', 'npm'], 'nothing spread into the prefix itself');
  assert.equal(execFileSync(join(prefix, 'bin', 'pi'), ['--version'], { encoding: 'utf8', env: { ...process.env, PATH: `${join(prefix, 'bin')}:${process.env.PATH}` } }).trim(), FIXTURE_PI);
  const commands = remoteCommands(fixture);
  assert.deepEqual(piOps(commands), ['busy', 'update-npm']);
  assert.equal(commands.at(-1), connectCommand(join(prefix, 'bin', 'node'), join(prefix, 'bin', 'pi')));
  assert.deepEqual(hostsFile().hosts[0].pi, { path: join(prefix, 'bin', 'pi'), version: FIXTURE_PI, source: 'npm', railyard: false });
  assert.equal(registry.remote(info.id).ssh.runtime.version, FIXTURE_PI);
  // Pi ran with nvm's Node.js first on its PATH, not the v18 the SSH PATH has first.
  const started = fs.readFileSync(fixture.env.RAILYARD_FAKE_ARGS_LOG, 'utf8').trim().split('\n').map((entry) => JSON.parse(entry)).filter((entry) => entry.pathFirst);
  assert.ok(started.length > 0);
  for (const entry of started) assert.equal(entry.pathFirst, join(prefix, 'bin'));

  // Pi's own installer: `pi update --self`.
  const managed = await registry.add('dev@oldpi-managed', 'Managed');
  assert.equal(managed.status, 'connected', managed.message);
  assert.equal(managed.steps.find((step) => step.id === 'pi').note, `Updated Pi on dev@oldpi-managed from 1.5.0 to ${FIXTURE_PI}.`);
  assert.equal(fs.readFileSync(join(fixture.home('oldpi-managed'), '.pi', 'agent', 'install', 'current-version'), 'utf8').trim(), FIXTURE_PI);

  // Pi 1.8.0 as a plain file on PATH: not touched; Railyard's Pi is installed and used.
  const other = join(fixture.root, 'hosts', 'oldpi-other', 'bin', 'pi');
  const otherInfo = await (async () => {
    await sshHost(fixture, 'dev@oldpi-other').run('true', '');
    const hash = createHash('sha256').update(fs.readFileSync(other)).digest('hex');
    const result = await registry.add('dev@oldpi-other', 'Other');
    assert.equal(createHash('sha256').update(fs.readFileSync(other)).digest('hex'), hash, 'the other Pi is untouched');
    return result;
  })();
  assert.equal(otherInfo.status, 'connected', otherInfo.message);
  assert.equal(otherInfo.steps.find((step) => step.id === 'pi').note, `Installed Pi ${FIXTURE_PI} in ~/.railyard/pi.`);
  assert.equal(registry.remote(otherInfo.id).ssh.pi.path, railyardPi(fixture, 'oldpi-other'));
});

test('Review fix: an npm Pi update checks every package against the pinned lockfile; a bad dependency changes nothing', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const badDep = makePiDist(join(fixture.root, 'pi-dist-bad-dep'), { corruptDep: true });
  const name = 'oldpi-npm-baddep';
  await sshHost(fixture, `dev@${name}`).run('true', '');
  const prefix = join(fixture.home(name), '.nvm', 'versions', 'node', 'v22.22.2');
  const before = hashTree(join(prefix, 'lib', 'node_modules', '@earendil-works'));
  const ssh = sshHost(fixture, `dev@${name}`, { env: { ...fixture.env, RAILYARD_TEST_PI_DIST: badDep } });
  const error = await ssh.connect().then(() => null, (failure) => failure);
  ssh.close();
  // The update refused the dependency, and so did the fallback install of Railyard's Pi.
  assert.equal(error?.code, 'pi_checksum', error?.message);
  assert.equal(hashTree(join(prefix, 'lib', 'node_modules', '@earendil-works')), before, 'the npm Pi is untouched, with no staging left');
  assert.equal(readVersion(join(prefix, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json')), '1.0.4');
  assert.deepEqual(fs.readdirSync(join(fixture.home(name), '.railyard', 'pi')), [], 'no cache or staging left');
  const ops = piOps(remoteCommands(fixture));
  assert.deepEqual(ops.slice(-3), ['busy', 'update-npm', 'install']);
});

test('H3.3: an update waits while a Pi turn is running on the host, then runs', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const hold = join(fixture.root, 'release-turn');
  const env = { ...fixture.env, RAILYARD_FAKE_HOLD_FILE: hold };
  const alias = 'dev@oldpi-npm-busy';
  const prefix = join(fixture.home('oldpi-npm-busy'), '.nvm', 'versions', 'node', 'v22.22.2');
  const pkg = join(prefix, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');

  // A relay already running a turn with a supported Pi, as another Railyard would have started.
  const supported = join(fixture.root, 'supported', 'pi');
  fs.mkdirSync(join(fixture.root, 'supported'));
  // (An oldpi* fake host tells every fake Pi to say 1.8.0; this one says 1.9.1.)
  fs.writeFileSync(supported, `#!/bin/sh\nRAILYARD_FAKE_VERSION=1.9.1; export RAILYARD_FAKE_VERSION\nexec '${process.execPath}' '${join(__dirname, '..', 'tests', 'fake-pi.cjs')}' "$@"\n`, { mode: 0o755 });
  const first = sshHost(fixture, alias, { env });
  t.after(() => first.close());
  const values = await first.probe();
  first.findNode(values);
  await first.install();
  first.pi = { path: supported, version: '1.9.1', source: 'other' };
  await first.openRelay();
  fs.mkdirSync(join(fixture.home('oldpi-npm-busy'), 'work'));
  await first.request('start_session', { sessionId: 'busy-1', cwd: '~/work', modelId: MODEL, thinkingLevel: 'low' }, 15_000);
  await first.request('prompt', { sessionId: 'busy-1', turnId: 'turn-1', message: 'Long turn', modelId: MODEL, thinkingLevel: 'low' }, 15_000);
  const working = async () => (await first.request('list_sessions', {}, 15_000)).sessions.find((session) => session.id === 'busy-1')?.state;
  for (let i = 0; (await working()) !== 'working'; i++) { assert.ok(i < 200, 'the turn started'); await sleep(25); }

  // Connecting now finds Pi 1.0.4 installed by npm: the update waits for the turn.
  const second = sshHost(fixture, alias, { env });
  t.after(() => second.close());
  const reports = [];
  second.on('setup', (steps) => reports.push(steps));
  const connecting = second.connect();
  const waitingNote = `Waiting for the running Pi turn on ${alias} to finish before updating Pi.`;
  for (let i = 0; !reports.some((steps) => steps.find((step) => step.id === 'pi').note === waitingNote); i++) { assert.ok(i < 400, 'the Pi step shows the wait'); await sleep(25); }
  const waiting = reports.find((steps) => steps.find((step) => step.id === 'pi').note === waitingNote).find((step) => step.id === 'pi');
  assert.equal(waiting.status, 'running');
  await sleep(1_000);
  assert.equal(readVersion(pkg), '1.0.4', 'nothing changed while the turn ran');
  assert.equal(await working(), 'working');

  // The turn finishes; the update runs.
  fs.writeFileSync(hold, '');
  const result = await connecting;
  assert.equal(result.steps.find((step) => step.id === 'pi').note, `Updated Pi on ${alias} from 1.0.4 to ${FIXTURE_PI}.`);
  assert.equal(readVersion(pkg), FIXTURE_PI);
  const sessions = (await first.request('list_sessions', {}, 15_000).catch(() => null))?.sessions ?? (await second.request('list_sessions', {}, 15_000)).sessions;
  assert.equal(sessions.find((session) => session.id === 'busy-1').state, 'idle', 'the turn finished normally, not interrupted');
  // The running relay now starts the updated Pi.
  assert.equal(second.runtime.version, FIXTURE_PI);
  assert.ok(piOps(remoteCommands(fixture)).filter((op) => op === 'busy').length >= 2, 'it asked again until the turn was done');
});

test('H3.4: a supported Pi anywhere in the search list is used as is', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const places = {
    nvm: '.nvm/versions/node/v22.22.2/bin/pi', fnm: '.local/share/fnm/node-versions/v22.22.2/installation/bin/pi', volta: '.volta/bin/pi',
    asdf: '.asdf/installs/nodejs/22.22.2/bin/pi', mise: '.local/share/mise/installs/node/22.22.2/bin/pi', local: '.local/bin/pi',
    npmglobal: '.npm-global/bin/pi', bun: '.bun/bin/pi', railyard: '.railyard/pi/1.9.5/node_modules/.bin/pi',
  };
  for (const [where, relative] of Object.entries(places)) {
    const name = `farpi-${where}`;
    const before = fixture.sshCalls().length;
    const ssh = sshHost(fixture, `dev@${name}`);
    const result = await ssh.connect().catch((error) => assert.fail(`${where}: ${error.message}`));
    ssh.close();
    const path = join(fixture.home(name), relative);
    assert.equal(result.pi.path, path, where);
    assert.equal(result.pi.version, '1.9.5', where);
    assert.equal(result.runtime.version, '1.9.5', `${where}: the relay runs it`);
    assert.equal(result.steps.find((step) => step.id === 'pi').note, where === 'railyard' ? 'Using Pi 1.9.5 that Railyard installed.' : `Using Pi 1.9.5 at ~/${relative}${['nvm', 'fnm', 'asdf', 'mise'].includes(where) ? ' (installed with npm)' : ''}.`, where);
    const commands = remoteCommands(fixture, before);
    assert.deepEqual(piOps(commands), [], `${where}: nothing installed or updated`);
    assert.ok(commands.at(-1).includes(` '${path}' connect`), where);
  }
  // A Pi that runs only with Node.js on PATH ("#!/usr/bin/env node") on a host without any:
  // after Railyard's Node.js is installed, the Pi step looks again and finds it works.
  {
    const ssh = sshHost(fixture, 'dev@nonode-envpi');
    const result = await ssh.connect();
    ssh.close();
    assert.equal(result.node.installed, true);
    assert.equal(result.pi.path, join(fixture.root, 'hosts', 'nonode-envpi', 'bin', 'pi'));
    assert.equal(result.pi.version, '1.9.1');
  }
});

test('Final fix: on a Linux host whose home folder is a symlink, Railyard\'s Pi and Pi\'s managed install are recognized', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const { registry } = await makeRegistry(t, fixture);
  const realHome = (name) => join(fixture.root, 'hosts', name, 'disk2', 'home');

  // Railyard's own Pi, found through its real path (under the real home), is Railyard's.
  {
    const name = 'farpi-railyard-linkhome';
    const ssh = sshHost(fixture, `dev@${name}`);
    const result = await ssh.connect().catch((error) => assert.fail(error.message));
    ssh.close();
    assert.equal(fs.readlinkSync(fixture.home(name)), realHome(name), 'the host\'s $HOME is a symlink');
    assert.equal(result.pi.path, join(fixture.home(name), '.railyard', 'pi', '1.9.5', 'node_modules', '.bin', 'pi'));
    assert.equal(result.steps.find((step) => step.id === 'pi').note, 'Using Pi 1.9.5 that Railyard installed.');
  }
  // Railyard installs its Pi on such a host, and a reconnect says Railyard installed it.
  {
    const info = await registry.add('dev@nopi-linkhome', 'Linked home');
    assert.equal(info.status, 'connected', info.message);
    assert.equal(info.steps.find((step) => step.id === 'pi').note, `Installed Pi ${FIXTURE_PI} in ~/.railyard/pi.`);
    assert.equal(fs.readdirSync(join(realHome('nopi-linkhome'), '.railyard', 'pi')).join(), FIXTURE_PI);
    registry.disconnect(info.id);
    const again = await registry.connect(info.id);
    assert.equal(again.status, 'connected', again.message);
    assert.equal(again.steps.find((step) => step.id === 'pi').note, `Using Pi ${FIXTURE_PI} that Railyard installed.`);
  }
  // Pi's managed install is updated in place (`pi update --self`), not replaced by Railyard's Pi.
  {
    const fixtureCalls = fixture.sshCalls().length;
    const info = await registry.add('dev@oldpi-managed-linkhome', 'Managed, linked home');
    assert.equal(info.status, 'connected', info.message);
    assert.equal(info.steps.find((step) => step.id === 'pi').note, `Updated Pi on dev@oldpi-managed-linkhome from 1.5.0 to ${FIXTURE_PI}.`);
    assert.deepEqual(piOps(remoteCommands(fixture, fixtureCalls)), ['busy', 'update-managed']);
    assert.equal(fs.readFileSync(join(realHome('oldpi-managed-linkhome'), '.pi', 'agent', 'install', 'current-version'), 'utf8').trim(), FIXTURE_PI);
    const railyardPis = join(realHome('oldpi-managed-linkhome'), '.railyard', 'pi');
    assert.ok(!fs.existsSync(railyardPis) || fs.readdirSync(railyardPis).length === 0, 'no Railyard Pi installed');
  }
});

test('H3.5: ~/.pi is never deleted or rewritten by any of this', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  for (const name of ['nopi-keep', 'oldpi-npm-keep', 'oldpi-keep', 'farpi-nvm-keep', 'oldpi-managed-keep']) {
    await sshHost(fixture, `dev@${name}`).run('true', '');
    const home = fixture.home(name);
    writePiSetup(home);
    // Pi's own updater changes only its install area there; nothing else in ~/.pi.
    const skip = name.startsWith('oldpi-managed') ? ['./agent/install'] : [];
    const before = hashTree(join(home, '.pi'), skip);
    const checks = await sshHost(fixture, `dev@${name}`).checkSetup();
    assert.equal(hashTree(join(home, '.pi'), skip), before, `${name}: the checks`);
    const ssh = sshHost(fixture, `dev@${name}`);
    const result = await ssh.connect();
    ssh.close();
    assert.ok(result.pi, name);
    assert.equal(hashTree(join(home, '.pi'), skip), before, `${name}: setup with ${result.steps.find((step) => step.id === 'pi').note}`);
    assert.equal(checks.ok, true, name);
  }
});

test('Review fix: Pi is never installed or staged through a ~/.railyard or ~/.railyard/pi that is a link, not a folder or another user\'s', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const elsewhere = join(fixture.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const cases = [
    ['nopi-pilink', (home) => { fs.mkdirSync(join(home, '.railyard'), { mode: 0o700 }); fs.symlinkSync(elsewhere, join(home, '.railyard', 'pi')); }, '~/.railyard/pi'],
    ['nopi-toplink', (home) => fs.symlinkSync(elsewhere, join(home, '.railyard')), '~/.railyard'],
    ['nopi-pifile', (home) => { fs.mkdirSync(join(home, '.railyard'), { mode: 0o700 }); fs.writeFileSync(join(home, '.railyard', 'pi'), 'mine\n'); }, '~/.railyard/pi'],
    // An old npm Pi: the update stages in ~/.railyard/pi too.
    ['oldpi-npm-pilink', (home) => { fs.mkdirSync(join(home, '.railyard'), { mode: 0o700 }); fs.symlinkSync(elsewhere, join(home, '.railyard', 'pi')); }, '~/.railyard/pi'],
  ];
  for (const [name, prepare, folder] of cases) {
    const home = fixture.home(name);
    fs.mkdirSync(home, { recursive: true });
    prepare(home);
    const ssh = sshHost(fixture, `dev@${name}`);
    const error = await ssh.connect().then(() => null, (failure) => failure);
    ssh.close();
    assert.equal(error?.code, 'not_folder', `${name}: ${error?.message}`);
    assert.ok(error.message.includes(`${folder} on dev@${name} is not a folder (it is a link or a file)`), `${name}: ${error.message}`);
    assert.deepEqual(fs.readdirSync(elsewhere), [], `${name}: nothing written through the link`);
  }
  // Another user's folder (the host script run directly, as if its user ID were another's).
  const { piHostInput } = require('./host-pi.cjs');
  const release = piRelease(fixture.env);
  const home = join(fixture.root, 'foreign-home');
  fs.mkdirSync(home);
  const run = (op, args) => execFileSync(process.execPath, ['-', op, Buffer.from(JSON.stringify(args)).toString('base64url')], {
    input: `process.getuid = () => 4242;\n${piHostInput({ packageJson: release.packageJson, packageLock: release.packageLock })}`,
    env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
  const install = run('install', { node: process.execPath, version: release.version, packageSha256: release.packageSha256, lockSha256: release.lockSha256, remove: [] });
  assert.match(install, /^result=unsafe$/mu);
  assert.match(install, /^unsafe=foreign$/mu);
  assert.match(install, /^unsafeDir=\.railyard$/mu);
  assert.deepEqual(fs.readdirSync(join(home, '.railyard')), [], 'nothing staged');
  const update = run('update-npm', { node: process.execPath, prefix: join(home, 'prefix'), version: release.version, packageSha256: release.packageSha256, lockSha256: release.lockSha256 });
  assert.match(update, /^result=unsafe$/mu);
  assert.deepEqual(fs.readdirSync(join(home, '.railyard')), [], 'nothing staged');
});

// A relay socket that answers nonsense: whether Pi is busy there can't be known.
async function confusedRelay(t, fixture, name) {
  const relayDir = join(fixture.home(name), '.railyard', 'relay');
  fs.mkdirSync(relayDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(fixture.home(name), '.railyard'), 0o700);
  const server = require('node:net').createServer((socket) => { socket.on('error', () => {}); socket.end('not json\n'); });
  await new Promise((resolve) => server.listen(join(relayDir, 'relay.sock'), resolve));
  server.unref();
  t.after(() => server.close());
}

function within(promise, ms, what) {
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not end within ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

test('Final fix: an update gives up after a bounded wait when the host never says Pi is idle, and says why', async (t) => {
  const fixture = await makeSshFixture({ RAILYARD_PI_WAIT_MS: '100', RAILYARD_PI_WAIT_LIMIT_MS: '1500' });
  t.after(() => fixture.cleanup());
  const name = 'oldpi-npm-unknown';
  await confusedRelay(t, fixture, name);
  const ssh = sshHost(fixture, `dev@${name}`);
  t.after(() => ssh.close());
  const error = await within(ssh.connect().then(() => null, (failure) => failure), 15_000, 'the connect');
  assert.equal(error?.code, 'pi_busy', error?.message);
  assert.match(error.message, /could not update Pi on dev@oldpi-npm-unknown: Pi there was still busy, or its relay did not say, after waiting/u);
  const pkg = join(fixture.home(name), '.nvm', 'versions', 'node', 'v22.22.2', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
  assert.equal(readVersion(pkg), '1.0.4', 'nothing changed');
});

test('Final fix: the wait before an update ends at once when the connect is cancelled (the Pi setup copy path too)', async (t) => {
  const fixture = await makeSshFixture({ RAILYARD_PI_WAIT_MS: '60000' });
  t.after(() => fixture.cleanup());
  const name = 'oldpi-npm-cancel';
  await confusedRelay(t, fixture, name);
  const ssh = sshHost(fixture, `dev@${name}`);
  t.after(() => ssh.close());
  // prepareRelay is what the Pi setup copy runs: no stopIfCancelled of its own.
  const preparing = ssh.prepareRelay().then(() => null, (failure) => failure);
  for (let i = 0; !piOps(remoteCommands(fixture)).includes('busy'); i++) { assert.ok(i < 400, 'the busy check ran'); await sleep(25); }
  await sleep(500);
  const started = Date.now();
  ssh.cancel();
  const error = await within(preparing, 5_000, 'the cancelled wait');
  assert.equal(error?.code, 'cancelled');
  assert.ok(Date.now() - started < 2_000, `ended in ${Date.now() - started} ms`);
});
