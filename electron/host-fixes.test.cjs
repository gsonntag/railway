// H4: the one-click fixes (docs/host-setup-plan.md) over the fake ssh: trusting an unknown
// host key, refusing a changed one, linger, and the Pi setup copy from the Pi sign-in step.
// known_hosts is the fixture's temporary file; nothing here touches ~/.ssh.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { SshHost } = require('./ssh-host.cjs');
const { createLocalHandlers, registerLocalHandlers } = require('./ipc-handlers.cjs');
const { parseKeyscan, parseSshConfig, removeKeyCommand, hostKeyProblem, sudoLingerCommand, knownHostsName } = require('./host-fixes.cjs');
const { makeSshFixture } = require('../tests/ssh-helpers.cjs');

async function setup(t, env = {}) {
  const fixture = await makeSshFixture(env);
  const localAgentDir = join(fixture.root, 'local-agent');
  fixture.env.PI_CODING_AGENT_DIR = localAgentDir;
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  // This computer's Pi is the fake one: a Pi setup copy asks it which providers it knows.
  const localPi = join(fixture.root, 'local-pi');
  fs.copyFileSync(join(__dirname, '..', 'tests', 'fake-pi.cjs'), localPi);
  fs.chmodSync(localPi, 0o755);
  const localServer = new LocalServer({ env: fixture.env, executablePath: localPi, store, emit: () => {} });
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, idleMs: 60_000, localAgentDir });
  registry.load();
  t.after(async () => { await registry.close(); await fixture.cleanup(); });
  return { fixture, registry, localAgentDir };
}

const readText = (path) => { try { return fs.readFileSync(path); } catch { return Buffer.alloc(0); } };
const statuses = (steps) => Object.fromEntries(steps.map((step) => [step.id, step.status]));
const blocking = (info) => info.steps.find((step) => step.status === 'action' || step.status === 'failed');

// The fingerprint as OpenSSH's own ssh-keygen prints it for a keyscan line.
function keygenFingerprint(line) {
  return execFileSync('ssh-keygen', ['-lf', '-'], { input: line, encoding: 'utf8' }).split(' ')[1];
}

test('H4 helpers: ssh -G parsing, known_hosts names, failure kinds and assisted commands', () => {
  const config = parseSshConfig('user me\nhostname 10.0.0.5\nport 2222\nuserknownhostsfile /tmp/kh /tmp/kh2\nproxycommand none\n');
  assert.deepEqual(config, { hostname: '10.0.0.5', port: 2222, hostKeyAlias: null, knownHostsFiles: ['/tmp/kh', '/tmp/kh2'], hashKnownHosts: false, proxy: false });
  assert.equal(knownHostsName(config), '[10.0.0.5]:2222');
  assert.equal(removeKeyCommand(config, '/home/me'), "ssh-keygen -f /tmp/kh -R '[10.0.0.5]:2222'");
  assert.equal(removeKeyCommand({ ...config, port: 22, knownHostsFiles: ['~/.ssh/known_hosts'] }, '/home/me'), 'ssh-keygen -R 10.0.0.5');
  assert.equal(removeKeyCommand({ ...config, port: 22, knownHostsFiles: ['/tmp/my files/kh'] }, '/home/me'), "ssh-keygen -f '/tmp/my files/kh' -R 10.0.0.5");
  assert.equal(removeKeyCommand({ ...config, port: 22, knownHostsFiles: ["/tmp/it's"] }, '/home/me'), "ssh-keygen -f '/tmp/it'\\''s' -R 10.0.0.5");
  assert.equal(removeKeyCommand({ ...config, port: 22, hostname: '-oProxyCommand=x' }, '/home/me'), null);
  assert.equal(parseSshConfig('hostname h\nport 22\nproxyjump jump\n').proxy, true);
  assert.equal(hostKeyProblem('@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.'), 'changed');
  assert.equal(hostKeyProblem('No ED25519 host key is known for x and you have requested strict checking.\nHost key verification failed.'), 'unknown');
  assert.equal(hostKeyProblem('Permission denied (publickey).'), null);
  // Keys are checked: a blob whose type doesn't match its line, or bad base64, is dropped.
  const good = 'AAAAC3NzaC1lZDI1NTE5AAAAIKrQPjO4PTSZrdyy2XxrEoBHoEOgjigOU5LfvvqX6ZCo';
  const keys = parseKeyscan(`# comment\nh ssh-ed25519 ${good}\nh ssh-rsa ${good}\nh ssh-ed25519 not*base64\nh ssh-ed25519 ${good}\n`);
  assert.deepEqual(keys.map((key) => [key.type, key.fingerprint]), [['ssh-ed25519', keygenFingerprint(`h ssh-ed25519 ${good}\n`)]]);
  assert.equal(sudoLingerCommand({ user: 'me', uid: '1000' }), 'sudo loginctl enable-linger me');
  assert.equal(sudoLingerCommand({ user: 'me; rm -rf ~', uid: '1000' }), 'sudo loginctl enable-linger 1000');
  assert.equal(sudoLingerCommand({ user: '$(x)', uid: 'x' }), null);
});

test('H4.1: an unknown host key shows the right fingerprint; accepting adds it to known_hosts and connects', async (t) => {
  const { fixture, registry } = await setup(t);
  const alias = 'me@hostkey-new-one';
  const added = await registry.add(alias, 'New key');
  assert.equal(added.status, 'attention');
  const step = blocking(added);
  assert.equal(step.id, 'host_key');
  assert.equal(step.code, 'host_key');
  assert.equal(step.action.id, 'accept_host_key');
  assert.equal(step.action.available, true);
  assert.match(step.action.description, /Nothing is trusted until you compare it/u);
  assert.equal(readText(fixture.knownHosts).length, 0);

  const scan = await registry.scanHostKey(added.id);
  assert.equal(scan.hostname, 'hostkey-new-one');
  assert.equal(scan.port, 22);
  assert.equal(scan.keys.length, 1);
  assert.deepEqual(Object.keys(scan.keys[0]).sort(), ['fingerprint', 'name', 'type'], 'the window gets no key material');
  // The fingerprint matches what ssh-keygen computes from ssh-keyscan's line.
  const line = execFileSync(join(fixture.bin, 'ssh-keyscan'), ['-p', '22', '--', 'hostkey-new-one'], { env: fixture.env, encoding: 'utf8' });
  assert.equal(scan.keys[0].fingerprint, keygenFingerprint(line));
  assert.equal(readText(fixture.knownHosts).length, 0, 'scanning writes nothing');

  const result = await registry.acceptHostKey(added.id);
  assert.equal(result.fingerprint, scan.keys[0].fingerprint);
  assert.equal(result.host.status, 'connected');
  assert.ok(result.host.steps.every((item) => item.status === 'ok'));
  const known = readText(fixture.knownHosts).toString('utf8');
  assert.equal(known, `hostkey-new-one ${line.trim().split(' ').slice(1).join(' ')}\n`, 'exactly that key was added');
  // ssh never wrote it: no accept-new connection ran. The only verifying connection used a
  // temporary known_hosts file holding the shown key, with strict checking; Railyard then
  // appended the one key that connection verified to the file ssh -G names.
  assert.ok(!fixture.sshCalls().some((args) => args.some((arg) => /accept-new|StrictHostKeyChecking=no/u.test(arg))), 'ssh was never allowed to write known_hosts');
  assert.ok(fixture.sshCalls().some((args) => args.includes('StrictHostKeyChecking=yes') && args.includes('HostKeyAlias=railyard-host-key-check') && args.some((arg) => arg.startsWith('UserKnownHostsFile=') && !arg.includes(fixture.knownHosts))));
  // A second accept has nothing to accept.
  await assert.rejects(registry.acceptHostKey(added.id), (error) => error.code === 'host_key_expired');
});

test('H4.1: declining leaves known_hosts byte-identical, and a key replaced after the scan is refused', async (t) => {
  const { fixture, registry } = await setup(t);
  fs.writeFileSync(fixture.knownHosts, '# my known hosts\nother ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKrQPjO4PTSZrdyy2XxrEoBHoEOgjigOU5LfvvqX6ZCo\n');
  const before = readText(fixture.knownHosts);
  const added = await registry.add('me@hostkey-new-two', 'New key');
  await registry.scanHostKey(added.id);
  assert.deepEqual(registry.cancelHostKey(added.id), { cancelled: true });
  assert.deepEqual(readText(fixture.knownHosts), before);
  await assert.rejects(registry.acceptHostKey(added.id), (error) => error.code === 'host_key_expired');
  assert.deepEqual(readText(fixture.knownHosts), before);

  // The host's key changes between the scan the user saw and the accept: nothing is trusted.
  const scan = await registry.scanHostKey(added.id);
  fs.writeFileSync(join(fixture.root, 'rekey-hostkey-new-two'), '');
  await assert.rejects(registry.acceptHostKey(added.id), (error) => error.code === 'host_key_mismatch' && /nothing was trusted/u.test(error.message));
  assert.deepEqual(readText(fixture.knownHosts), before);
  assert.ok(!fixture.sshCalls().some((args) => args.includes('StrictHostKeyChecking=accept-new')), 'ssh was never asked to accept');
  // SshHost refuses too when handed the old scan directly.
  const ssh = new SshHost({ id: added.id, alias: 'me@hostkey-new-two', relay: fixture.relay, env: fixture.env });
  await assert.rejects(ssh.acceptHostKey({ ...scan, keys: [{ type: 'ssh-ed25519', name: 'ED25519', key: 'AAAAC3NzaC1lZDI1NTE5AAAAIKrQPjO4PTSZrdyy2XxrEoBHoEOgjigOU5LfvvqX6ZCo', fingerprint: 'SHA256:x' }] }), (error) => error.code === 'host_key_mismatch');
  assert.deepEqual(readText(fixture.knownHosts), before);
});

test('Review fix: a host key swapped at any point during the accept is never written to known_hosts', async (t) => {
  // An attacker in the middle presents the real key to ssh-keyscan and the first N ssh
  // connections, then its own. Whatever N is, known_hosts never gets a key the user wasn't
  // shown: either the shown key (it was the one verified) or nothing, with the mismatch error.
  for (const after of [1, 2, 3, 4, 5]) {
    const { fixture, registry } = await setup(t, { RAILYARD_FAKE_SSH_SWAP_AFTER: String(after) });
    fs.writeFileSync(fixture.knownHosts, '# mine\n');
    const alias = `me@hostkey-swap-${after}`;
    const added = await registry.add(alias, 'Swap');
    const name = `hostkey-swap-${after}`;
    if (added.status === 'connected') continue; // the swap came after the host was trusted: nothing to accept
    fs.rmSync(join(fixture.root, `swapcount-${name}`), { force: true });
    const scan = await registry.scanHostKey(added.id);
    assert.equal(scan.keys.length, 1);
    const shownLine = execFileSync(join(fixture.bin, 'ssh-keyscan'), ['--', name], { env: fixture.env, encoding: 'utf8' }).trim().split(' ').slice(1).join(' ');
    let accepted = null;
    let failure = null;
    try { accepted = await registry.acceptHostKey(added.id); } catch (error) { failure = error; }
    const known = readText(fixture.knownHosts).toString('utf8');
    const keys = known.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split(' ').slice(1).join(' '));
    assert.ok(keys.every((key) => key === shownLine), `swap after ${after}: only the shown key may be written, got ${JSON.stringify(keys)}`);
    if (failure) {
      assert.equal(failure.code, 'host_key_mismatch', `swap after ${after}`);
      assert.match(failure.message, /nothing was trusted/u);
      assert.equal(known, '# mine\n', `swap after ${after}: nothing written`);
    } else {
      assert.equal(accepted.fingerprint, scan.keys[0].fingerprint);
      assert.deepEqual(keys, [shownLine]);
    }
  }
  // The swap right after the check that the key is still unknown: the verifying connection sees
  // the attacker's key, refuses it, and nothing is written.
  const { fixture, registry } = await setup(t, { RAILYARD_FAKE_SSH_SWAP_AFTER: '1' });
  const added = await registry.add('me@hostkey-swap-x', 'Swap');
  fs.rmSync(join(fixture.root, 'swapcount-hostkey-swap-x'), { force: true });
  await registry.scanHostKey(added.id);
  await assert.rejects(registry.acceptHostKey(added.id), (error) => error.code === 'host_key_mismatch');
  assert.equal(readText(fixture.knownHosts).length, 0, 'nothing written');
});

test('Review fix: Railyard appends the verified key itself, hashed when HashKnownHosts is on, to the file ssh -G names', async (t) => {
  const { fixture, registry } = await setup(t, { RAILYARD_FAKE_SSH_HASH_KNOWN_HOSTS: '1' });
  // An existing file without a final newline keeps its content and its mode.
  fs.writeFileSync(fixture.knownHosts, 'other ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKrQPjO4PTSZrdyy2XxrEoBHoEOgjigOU5LfvvqX6ZCo', { mode: 0o644 });
  fs.chmodSync(fixture.knownHosts, 0o644);
  const added = await registry.add('me@hostkey-new-hashed', 'Hashed');
  await registry.scanHostKey(added.id);
  const result = await registry.acceptHostKey(added.id);
  assert.equal(result.host.status, 'connected', 'ssh trusts the hashed entry');
  const lines = readText(fixture.knownHosts).toString('utf8').split('\n');
  assert.equal(lines[0], 'other ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKrQPjO4PTSZrdyy2XxrEoBHoEOgjigOU5LfvvqX6ZCo');
  assert.match(lines[1], /^\|1\|[A-Za-z0-9+/]{27}=\|[A-Za-z0-9+/]{27}= ssh-ed25519 [A-Za-z0-9+/=]+$/u);
  assert.ok(!lines[1].includes('hostkey-new-hashed'), 'the host name is not readable');
  assert.equal(lines[2], '');
  assert.equal(lines.length, 3);
  // ssh-keygen -F finds it, as ssh does.
  assert.match(execFileSync('ssh-keygen', ['-F', 'hostkey-new-hashed', '-f', fixture.knownHosts], { encoding: 'utf8' }), /ssh-ed25519/u);
  assert.equal(fs.statSync(fixture.knownHosts).mode & 0o777, 0o644, 'the mode is kept');

  // A known_hosts file (and folder) that doesn't exist yet is created owner-only.
  const dir = join(fixture.root, 'new-ssh-dir');
  const file = join(dir, 'known_hosts');
  const config = join(fixture.root, 'ssh_config');
  fs.writeFileSync(config, `Host *\n  UserKnownHostsFile ${file}\n`);
  const ssh = new SshHost({ id: 'x', alias: 'me@hostkey-new-fresh', relay: fixture.relay, env: fixture.env, configFile: config });
  const scan = await ssh.scanHostKey();
  const accepted = await ssh.acceptHostKey(scan);
  assert.equal(accepted.fingerprint, scan.keys[0].fingerprint);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(await ssh.hostKeyState(), 'trusted');
});

test('H4.2: a changed host key is never accepted; only the assisted ssh-keygen -R is offered, with the warning', async (t) => {
  const { fixture, registry } = await setup(t);
  const alias = 'me@hostkey-changed-one';
  const added = await registry.add(alias, 'Changed key');
  const before = readText(fixture.knownHosts);
  assert.match(before.toString('utf8'), /^hostkey-changed-one ssh-ed25519 /u, 'this computer knew an older key');
  const step = blocking(added);
  assert.equal(step.id, 'host_key');
  assert.equal(step.code, 'host_key_changed');
  assert.match(step.message, /CHANGED/u);
  assert.match(step.message, /attack/u);
  assert.match(step.message, /never accepts a changed host key/u);
  assert.deepEqual({ ...step.action, description: undefined }, { id: 'remove_host_key', kind: 'assisted', label: 'Remove the old host key', available: true,
    command: `ssh-keygen -f ${fixture.knownHosts} -R hostkey-changed-one`, description: undefined });
  assert.equal(added.message, step.message);

  // No path through main accepts it: scanning refuses, so there is nothing to accept, and an
  // accept with a forged scan of the new key is refused by SshHost before ssh runs accept-new.
  await assert.rejects(registry.scanHostKey(added.id), (error) => error.code === 'host_key_changed');
  await assert.rejects(registry.acceptHostKey(added.id), (error) => error.code === 'host_key_expired');
  const line = execFileSync(join(fixture.bin, 'ssh-keyscan'), ['--', 'hostkey-changed-one'], { env: fixture.env, encoding: 'utf8' });
  const ssh = new SshHost({ id: added.id, alias, relay: fixture.relay, env: fixture.env });
  await assert.rejects(ssh.acceptHostKey({ hostname: 'hostkey-changed-one', port: 22, keys: parseKeyscan(line) }), (error) => error.code === 'host_key_changed');
  assert.deepEqual(readText(fixture.knownHosts), before, 'known_hosts untouched');
  assert.ok(!fixture.sshCalls().some((args) => args.includes('StrictHostKeyChecking=accept-new')));

  // After the user runs the command (here: ssh-keygen itself, on the temporary file), the key
  // is merely unknown, and only now is the one-click accept offered.
  execFileSync('ssh-keygen', ['-f', fixture.knownHosts, '-R', 'hostkey-changed-one'], { stdio: 'ignore' });
  const retried = await registry.connect(added.id).then(() => null, () => registry.list().find((host) => host.id === added.id));
  assert.equal(blocking(retried).code, 'host_key');
  assert.equal(blocking(retried).action.id, 'accept_host_key');
  const fresh = await registry.scanHostKey(added.id);
  assert.equal(fresh.keys[0].fingerprint, keygenFingerprint(line));
  assert.equal((await registry.acceptHostKey(added.id)).host.status, 'connected');
});

test('H4.3: linger is enabled with one click, and a refusal offers the assisted sudo command', async (t) => {
  const { fixture, registry } = await setup(t);
  const added = await registry.add('me@lingerfix-one', 'Linger');
  const step = blocking(added);
  assert.equal(step.id, 'linger');
  assert.deepEqual([step.action.id, step.action.kind, step.action.label, step.action.available], ['enable_linger', 'one-click', 'Keep work running after you log out of me@lingerfix-one', true]);
  assert.match(step.action.description, /loginctl enable-linger/u);
  const result = await registry.enableLinger(added.id);
  assert.equal(result.enabled, true);
  assert.equal(result.host.status, 'connected');
  assert.equal(statuses(result.host.steps).linger, 'ok');
  assert.ok(fs.existsSync(join(fixture.home('lingerfix-one'), '.linger-enabled')));

  for (const name of ['linger-refused-one', 'linger-noop']) {
    const host = await registry.add(`me@${name}`, name);
    const refused = await registry.enableLinger(host.id);
    const user = require('node:os').userInfo().username;
    // H5: the sudo command runs on the host, from a terminal here: ssh -t <alias> sudo ...
    assert.deepEqual(refused, { enabled: false, command: `ssh -t -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=20 -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o SetEnv=RAILYARD=1 me@${name} sudo loginctl enable-linger ${user}` }, name);
    assert.equal(registry.list().find((item) => item.id === host.id).status, 'attention');
  }
  // Nothing the linger fix ran used sudo.
  assert.ok(!fixture.sshCalls().some((args) => args.join(' ').includes('sudo')));
});

test('H4.4: a host whose Pi is not signed in reaches Connected after the Pi setup copy, with no other step', async (t) => {
  const { registry, localAgentDir } = await setup(t, { RAILYARD_FAKE_AUTH_FROM_FILES: '1' });
  fs.mkdirSync(localAgentDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(join(localAgentDir, 'auth.json'), `${JSON.stringify({ test: { type: 'api_key', key: 'sk-test-h4' } })}\n`, { mode: 0o600 });
  fs.writeFileSync(join(localAgentDir, 'settings.json'), `${JSON.stringify({ enabledModels: ['test/test-model'], defaultProvider: 'test', defaultModel: 'test-model' })}\n`);
  const added = await registry.add('me@nosignin-h4', 'Fresh');
  const before = statuses(added.steps);
  assert.deepEqual(Object.entries(before).filter(([, status]) => status !== 'ok'), [['pi_signin', 'action']]);
  assert.equal(blocking(added).action.id, 'copy_pi_setup');
  assert.match(blocking(added).action.description, /Nothing is copied until you choose/u);
  const plan = await registry.planPiSetupCopy(added.id, 'to_host');
  const result = await registry.applyPiSetupCopy(plan.token, { providers: plan.providers.filter((row) => row.checked).map((row) => row.id), selection: plan.selection.defaultDecision });
  assert.equal(result.refresh.status, 'connected');
  const after = registry.list().find((host) => host.id === added.id);
  assert.equal(after.status, 'connected');
  assert.ok(after.steps.every((item) => item.status === 'ok'), 'every step passed, none needs anything else');
});

test('H4: the new IPC handlers take a host ID only, validate it, and refuse other frames', async () => {
  const calls = [];
  const hosts = new Proxy({}, { get: (_, name) => (...args) => { calls.push([name, ...args]); return { ok: true }; } });
  const handlers = createLocalHandlers({ hosts, store: null, chooseFolder: async () => null });
  const id = '11111111-1111-4111-8111-111111111111';
  for (const channel of ['hosts:scan-host-key', 'hosts:accept-host-key', 'hosts:cancel-host-key', 'hosts:enable-linger']) {
    for (const bad of [undefined, '', 'x', `${id} `, { id }, ['a']]) await assert.rejects(handlers[channel](bad), /Invalid host identifier/u, channel);
    await handlers[channel](id, 'ignored', { extra: true });
  }
  assert.deepEqual(calls, [['scanHostKey', id], ['acceptHostKey', id], ['cancelHostKey', id], ['enableLinger', id]]);
  const registered = new Map();
  registerLocalHandlers({ handle: (channel, listener) => registered.set(channel, listener) }, handlers, () => null);
  for (const channel of ['hosts:scan-host-key', 'hosts:accept-host-key', 'hosts:cancel-host-key', 'hosts:enable-linger']) {
    await assert.rejects(registered.get(channel)({ sender: {}, senderFrame: { url: 'https://example.com/' } }, id), /not available/u);
  }
  assert.equal(calls.length, 4);
});
