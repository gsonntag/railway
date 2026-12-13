const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { SshHost, HostError, validateAlias, SSH_OPTIONS, connectCommand } = require('./ssh-host.cjs');
const { makeSshFixture, buildRelay } = require('../tests/ssh-helpers.cjs');

const MODEL = 'test/test-model';
const uploads = (calls) => calls.filter((args) => args.at(-1).includes('railyard-upload'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (check, timeout = 8_000) => {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('Timed out.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

function host(fixture, alias, relay = fixture.relay) {
  return new SshHost({ id: 'host-1', alias, relay, env: fixture.env });
}

test('R4.1: adding a fresh host installs the relay and reaches ready, with exact non-interactive ssh options', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const ssh = host(fixture, 'dev@fresh-box');
  t.after(() => ssh.close());
  const result = await ssh.connect();
  assert.equal(result.uploaded, true);
  assert.equal(result.hello.relayVersion, fixture.relay.version);
  assert.equal(result.runtime.status, 'ready');
  assert.equal(result.facts.os, process.platform === 'darwin' ? 'Darwin' : 'Linux');
  assert.equal(result.facts.node, process.version);
  assert.equal(ssh.connected, true);

  const calls = fixture.sshCalls();
  for (const args of calls) {
    assert.deepEqual(args.slice(0, SSH_OPTIONS.length), ['-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=20',
      '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes', '-o', 'SetEnv=RAILYARD=1']);
    assert.deepEqual(args.slice(SSH_OPTIONS.length, SSH_OPTIONS.length + 2), ['--', 'dev@fresh-box'], 'the alias follows --, as one argument');
    assert.equal(args.length, SSH_OPTIONS.length + 3, 'one fixed remote command');
  }
  assert.deepEqual(calls.map((args) => args.at(-1).split(' ')[0] === 'sh' ? args.at(-1).split(' ').slice(0, 2).join(' ') : args.at(-1)), [
    'sh -s', 'sh -c', 'sh -s', 'sh -c',
  ]);
  // The relay runs with the absolute path of the Node.js the check found (H2), not "node".
  assert.equal(calls.at(-1).at(-1), connectCommand(join(fixture.root, 'hosts', 'fresh-box', 'bin', 'node'), join(fixture.root, 'hosts', 'fresh-box', 'bin', 'pi')));
  assert.equal(result.node.path, join(fixture.root, 'hosts', 'fresh-box', 'bin', 'node'));
  const relayDir = fixture.relayDir('fresh-box');
  assert.equal(fs.readlinkSync(join(relayDir, 'current')), fixture.relay.version);
  assert.equal(fs.statSync(relayDir).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(join(relayDir, fixture.relay.version, 'railyard-relay.cjs'), 'utf8'), fixture.relay.source);
  assert.equal(fs.existsSync(join(relayDir, fixture.relay.version, 'railyard-relay.cjs.partial')), false);
  assert.equal(fs.statSync(join(relayDir, fixture.relay.version, 'railyard-relay.cjs')).mode & 0o077, 0, 'owner-only');

  // The connection works end to end.
  const directories = await ssh.request('list_directories', {});
  assert.equal(directories.path, fs.realpathSync(fixture.home('fresh-box')));
});

test('R4.2: reconnecting to a host with the current relay version uploads nothing', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const first = host(fixture, 'steady');
  await first.connect();
  first.close();
  const before = uploads(fixture.sshCalls()).length;
  const second = host(fixture, 'steady');
  t.after(() => second.close());
  const result = await second.connect();
  assert.equal(result.uploaded, false);
  assert.equal(before, 1);
  assert.equal(uploads(fixture.sshCalls()).length, 1, 'no second upload');
});

test('R4.3: a corrupted upload is deleted and reported, and the previous current stays', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const old = buildRelay({ version: '0.0.1-aaaaaaaaaaaa' });
  const first = host(fixture, 'damaged', old);
  await first.connect();
  first.close();

  const uploadsBefore = uploads(fixture.sshCalls()).length;
  const corrupt = new SshHost({ id: 'host-1', alias: 'damaged', relay: fixture.relay, env: { ...fixture.env, RAILYARD_FAKE_SSH_CORRUPT: '1' } });
  await assert.rejects(corrupt.connect(), (error) => {
    assert.equal(error.code, 'checksum');
    // H6: copied once more by itself, then explained.
    assert.match(error.message, /damaged in transfer twice, so Railyard deleted it there and kept the previous relay/u);
    return true;
  });
  assert.equal(uploads(fixture.sshCalls()).length - uploadsBefore, 2, 'the upload was retried once');
  const relayDir = fixture.relayDir('damaged');
  assert.equal(fs.readlinkSync(join(relayDir, 'current')), old.version);
  assert.equal(fs.existsSync(join(relayDir, fixture.relay.version, 'railyard-relay.cjs.partial')), false);
  assert.equal(fs.existsSync(join(relayDir, fixture.relay.version, 'railyard-relay.cjs')), false);
});

test('H6: a relay upload damaged once is copied again by itself and the host connects', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const ssh = new SshHost({ id: 'host-1', alias: 'damaged-once', relay: fixture.relay, env: { ...fixture.env, RAILYARD_FAKE_SSH_CORRUPT: 'once' } });
  t.after(() => ssh.close());
  const result = await ssh.connect();
  assert.equal(result.uploaded, true);
  assert.equal(uploads(fixture.sshCalls()).length, 2, 'one damaged copy, one good one');
  assert.equal(fs.readlinkSync(join(fixture.relayDir('damaged-once'), 'current')), fixture.relay.version);
});

test('R4.4: a busy relay of an older version is not stopped by an update; an idle one is replaced', async (t) => {
  // The turn stays open until the test writes `release`, however long the update takes.
  const release = join(fs.mkdtempSync(join(tmpdir(), 'railyard-hold-')), 'release');
  t.after(() => fs.rmSync(dirname(release), { recursive: true, force: true }));
  const fixture = await makeSshFixture({ RAILYARD_FAKE_DELAY_MS: '500', RAILYARD_FAKE_HOLD_FILE: release });
  t.after(() => fixture.cleanup());
  const old = buildRelay({ version: '0.0.1-bbbbbbbbbbbb' });
  const first = host(fixture, 'updating', old);
  const { hello: oldHello } = await first.connect();
  await first.request('start_session', { sessionId: 'busy-one', cwd: '~', modelId: MODEL, thinkingLevel: 'low' });
  await first.request('prompt', { sessionId: 'busy-one', turnId: 'turn-1', message: 'Long work', modelId: MODEL, thinkingLevel: 'low' });
  first.close();

  const second = host(fixture, 'updating');
  const result = await second.connect();
  assert.equal(result.uploaded, true, 'the new version is installed');
  assert.equal(fs.readlinkSync(join(fixture.relayDir('updating'), 'current')), fixture.relay.version);
  assert.equal(result.hello.pid, oldHello.pid, 'the busy old daemon keeps running');
  assert.equal(result.hello.relayVersion, old.version, 'Railyard talks to the old daemon while it works');
  const subscribed = await second.request('subscribe', { sessionId: 'busy-one', afterSeq: 0 });
  assert.equal(subscribed.state, 'working');
  const events = [];
  second.on('event', (event) => events.push(event));
  fs.writeFileSync(release, '');
  await waitFor(() => events.some((event) => event.event.type === 'settled'), 8_000);
  assert.equal(events.find((event) => event.event.type === 'settled').event.aborted, false, 'the work finished, not stopped');
  second.close();

  // Now idle with no clients: the next connection replaces it with the installed version.
  const third = host(fixture, 'updating');
  t.after(() => third.close());
  const replaced = await third.connect();
  assert.equal(replaced.hello.relayVersion, fixture.relay.version);
  assert.notEqual(replaced.hello.pid, oldHello.pid);
  await waitFor(() => !alive(oldHello.pid));
});

test('R4.5: each failure gives its own message and never raw ssh output', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const cases = {
    unreachable: 'unreachable', 'refused-key': 'auth', 'hostkey-new': 'host_key', nospace: 'node_space',
    nosignin: 'pi_signin', linger: 'linger',
  };
  // The host check always looks in Homebrew's and /usr/local's bin folders, so a fake host on
  // a machine with Node in one of them (a Mac with Homebrew) cannot lack Node.
  if (['/opt/homebrew/bin/node', '/usr/local/bin/node'].some((path) => fs.existsSync(path))) delete cases.nospace;
  const messages = new Map();
  for (const [alias, code] of Object.entries(cases)) {
    const ssh = host(fixture, `me@${alias}`);
    await assert.rejects(ssh.connect(), (error) => {
      assert.ok(error instanceof HostError, `${alias}: ${error.message}`);
      assert.equal(error.code, code, `${alias}: ${error.message}`);
      assert.doesNotMatch(error.message, /Name or service not known|\(publickey\)|strict checking|\r/u, 'no raw ssh output');
      assert.match(error.message, /me@|"ssh |loginctl/u, 'says what to run');
      return true;
    });
    ssh.close();
    messages.set(code, (await ssh.connect().catch((error) => error)).message);
  }
  assert.equal(new Set(messages.values()).size, Object.keys(cases).length, 'every failure has its own message');
  assert.match(messages.get('linger'), /loginctl enable-linger/u);
  if (messages.has('node_space')) assert.match(messages.get('node_space'), /about 300 MB free in your home folder on me@nospace.*only 10 MB is free/u);
});

test('R4.6: an alias with shell metacharacters is rejected before ssh runs', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  for (const alias of ['a;rm -rf ~', 'host && id', '$(id)', '`id`', 'a b', '-oProxyCommand=id', 'host|id', 'x'.repeat(254), '', 'h\nid']) {
    assert.throws(() => validateAlias(alias), (error) => error.code === 'invalid_alias', JSON.stringify(alias));
    assert.throws(() => new SshHost({ id: 'h', alias, relay: fixture.relay, env: fixture.env }), (error) => error.code === 'invalid_alias');
  }
  assert.deepEqual(fixture.sshCalls(), [], 'ssh never ran');
  for (const alias of ['dev-box', 'me@example.com', 'build.internal', 'me@10.0.0.2', 'me@::1']) assert.equal(validateAlias(alias), alias);
});

test('ssh runs with a minimal environment, so SendEnv in ssh_config has nothing to send', async (t) => {
  const fixture = await makeSshFixture({ ANTHROPIC_API_KEY: 'sk-local-secret', AWS_SECRET_ACCESS_KEY: 'local-secret', SSH_AUTH_SOCK: '/tmp/agent.sock' });
  t.after(fixture.cleanup);
  const host = new SshHost({ id: 'env', alias: 'dev@env-box', relay: fixture.relay, env: fixture.env });
  t.after(() => host.close());
  await host.connect();
  const logged = fs.readFileSync(join(fixture.root, 'ssh-args.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(logged.length > 0);
  for (const { envNames } of logged) {
    assert.ok(!envNames.includes('ANTHROPIC_API_KEY') && !envNames.includes('AWS_SECRET_ACCESS_KEY'), 'local credentials are not in ssh’s environment');
    assert.ok(envNames.includes('SSH_AUTH_SOCK') && envNames.includes('HOME') && envNames.includes('PATH'), 'what ssh needs to sign in is kept');
  }
});
