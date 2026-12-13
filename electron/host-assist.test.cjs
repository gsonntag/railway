// H5: assisted fixes (docs/host-setup-plan.md). Each command is built from validated values only
// and shown exactly as it runs; a refused key opens ssh-copy-id in a real local terminal (a PTY)
// over the fake ssh, and after the user types the password there the host connects. Railyard
// never writes to that terminal and never gets its output, only the exit code.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { TerminalService } = require('../runner/terminal.cjs');
const { createTerminalHandlers, registerTerminalHandlers } = require('./terminal-handlers.cjs');
const { assistedCommand, createAssistHandlers, authMethods, signInPlan, installGitWords, ASSIST_FIXES } = require('./host-assist.cjs');
const { makeSshFixture } = require('../tests/ssh-helpers.cjs');

async function setup(t, env = {}) {
  const fixture = await makeSshFixture(env);
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(join(userData, 'sessions'), { recursive: true });
  const store = new SessionStore({ dir: join(userData, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env: fixture.env, executablePath: join(fixture.root, 'no-local-pi'), store, emit: () => {} });
  const events = [];
  const registry = new HostRegistry({ dir: userData, localServer, store, relay: fixture.relay, env: fixture.env, idleMs: 60_000, localAgentDir: join(fixture.root, 'local-agent'), emit: (event) => events.push(event) });
  registry.load();
  t.after(async () => { await registry.close(); await fixture.cleanup(); });
  return { fixture, registry, events };
}

// Railyard's ssh options for a terminal: no agent, X11 or port forwarding (as for its own ssh),
// but interactive (no -T, no BatchMode), since a human types a password there.
const T = 'ssh -t -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=20 -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o SetEnv=RAILYARD=1';
const blocking = (info) => info.steps.find((step) => step.status === 'action' || step.status === 'failed');
// What a POSIX shell makes of the displayed command line: its words, as an argument array.
const shellWords = (line) => execFileSync('sh', ['-c', `eval "set -- $1"; for a; do printf '%s\\0' "$a"; done`, 'sh', line], { encoding: 'utf8' }).split('\0').slice(0, -1);
const waitFor = async (predicate, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out');
};

test('H5.2: every assisted command is built from validated values and shown exactly as it runs', () => {
  const base = { alias: 'me@dev-box', configFile: null, platform: 'linux' };
  const cases = [
    ['copy_ssh_key', {}, 'ssh-copy-id me@dev-box'],
    ['copy_ssh_key', { configFile: '/tmp/my ssh/config' }, "ssh-copy-id -F '/tmp/my ssh/config' me@dev-box"],
    ['add_ssh_key', {}, 'ssh-add'],
    ['add_ssh_key', { platform: 'darwin' }, 'ssh-add --apple-use-keychain'],
    ['create_ssh_key', {}, 'ssh-keygen -t ed25519'],
    ['remove_host_key', { knownHostsName: 'dev-box', knownHostsFile: null }, 'ssh-keygen -R dev-box'],
    ['remove_host_key', { knownHostsName: '[10.0.0.5]:2222', knownHostsFile: "/tmp/it's/known_hosts" }, "ssh-keygen -f '/tmp/it'\\''s/known_hosts' -R '[10.0.0.5]:2222'"],
    ['sudo_linger', { user: 'me' }, `${T} me@dev-box sudo loginctl enable-linger me`],
    ['sudo_linger', { user: '1000', configFile: '/tmp/cfg' }, `${T} -F /tmp/cfg me@dev-box sudo loginctl enable-linger 1000`],
    ['pi_login', { provider: 'openai-codex' }, `${T} me@dev-box pi auth login openai-codex`],
    ['pi_login', { provider: 'anthropic', piPath: '/home/me/.railyard/pi/1.10.0/node_modules/.bin/pi', nodePath: '/home/me/.railyard/node/v22.24.0/bin/node' },
      `${T} me@dev-box env PATH=/home/me/.railyard/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin /home/me/.railyard/pi/1.10.0/node_modules/.bin/pi auth login anthropic`],
    ['install_git', { os: 'Linux', osVersion: 'Ubuntu 24.04.1 LTS' }, `${T} me@dev-box sudo apt-get install git`],
    ['install_git', { os: 'Linux', osVersion: 'Fedora Linux 40 (Workstation Edition)' }, `${T} me@dev-box sudo dnf install git`],
    ['install_git', { os: 'Linux', osVersion: 'Arch Linux' }, `${T} me@dev-box sudo pacman -S git`],
    ['install_git', { os: 'Darwin', osVersion: 'macOS 15.1' }, `${T} me@dev-box xcode-select --install`],
  ];
  const kinds = new Set();
  for (const [fix, values, display] of cases) {
    const command = assistedCommand(fix, { ...base, ...values });
    kinds.add(fix);
    assert.equal(command.display, display, fix);
    // The line shown is the argument array that runs: a shell reading it gets the same words.
    assert.deepEqual(shellWords(command.display), [command.file, ...command.args], fix);
    // Nothing runs a shell here: the program is the command's own.
    assert.ok(!['sh', 'bash', 'zsh'].includes(command.file) && !command.args.includes('-c'), fix);
  }
  assert.deepEqual([...kinds].sort(), [...ASSIST_FIXES].sort(), 'every kind is covered');
});

test('Review fix: assisted ssh -t commands forward nothing of this computer, like Railyard\'s own ssh', () => {
  const { SSH_OPTIONS } = require('./ssh-host.cjs');
  const values = { alias: 'me@dev-box', configFile: '/tmp/cfg', platform: 'linux', user: 'me', provider: 'openai', os: 'Linux', osVersion: 'Ubuntu 24.04.1 LTS' };
  for (const fix of ['sudo_linger', 'pi_login', 'install_git']) {
    const { file, args } = assistedCommand(fix, values);
    assert.equal(file, 'ssh');
    const options = args.slice(0, args.indexOf('me@dev-box'));
    for (const option of ['ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes']) assert.ok(options.includes(option), `${fix} ${option}`);
    // Every Railyard option but the ones a terminal can't have.
    assert.deepEqual(options.filter((word) => word !== '-t' && word !== '-F' && word !== '/tmp/cfg'),
      SSH_OPTIONS.filter((word, i) => word !== '-T' && word !== 'BatchMode=yes' && SSH_OPTIONS[i + 1] !== 'BatchMode=yes'), fix);
    assert.ok(!args.includes('BatchMode=yes') && !args.includes('-T'), `${fix} stays interactive`);
  }
});

test('H5.2: hostile values are refused, never quoted into a command', () => {
  const base = { alias: 'dev', platform: 'linux' };
  const hostileAliases = ['-oProxyCommand=touch /tmp/x', 'dev;id', 'dev box', '$(id)', '`id`', 'dev\nid', '', 'dev|id', "dev'", 'a'.repeat(300), undefined, 42];
  for (const alias of hostileAliases) {
    for (const fix of ['copy_ssh_key', 'sudo_linger', 'pi_login', 'install_git']) {
      assert.throws(() => assistedCommand(fix, { ...base, alias, user: 'me', provider: 'openai', os: 'Linux', osVersion: 'Ubuntu 24.04' }), undefined, `${fix} ${String(alias)}`);
    }
  }
  for (const user of ['root;id', '$(id)', '-x', 'me me', '', null, 'a'.repeat(40)]) assert.throws(() => assistedCommand('sudo_linger', { ...base, user }), undefined, String(user));
  for (const provider of ['--api-key', 'x;id', '$(id)', 'a b', '', 'x'.repeat(80), null]) assert.throws(() => assistedCommand('pi_login', { ...base, provider }), undefined, String(provider));
  for (const piPath of ['relative/pi', '/home/me/my pi/pi', '/home/$USER/pi', '/home/me/../pi', '/home/me/node', '/x/pi;id']) {
    assert.throws(() => assistedCommand('pi_login', { ...base, provider: 'openai', piPath }), undefined, piPath);
  }
  for (const nodePath of ['/home/me/node dir/node', '/home/me/bin/nodejs', '~/node', '/a/../node']) {
    assert.throws(() => assistedCommand('pi_login', { ...base, provider: 'openai', nodePath }), undefined, nodePath);
  }
  for (const configFile of ['relative/config', '/tmp/a\nb', '/tmp/\0']) assert.throws(() => assistedCommand('copy_ssh_key', { ...base, configFile }), undefined, configFile);
  for (const knownHostsName of ['-oX', 'a b', '$(id)', '', '[a]:x']) assert.throws(() => assistedCommand('remove_host_key', { ...base, knownHostsName }), undefined, knownHostsName);
  assert.throws(() => assistedCommand('remove_host_key', { ...base, knownHostsName: 'dev', knownHostsFile: 'known_hosts' }));
  assert.throws(() => assistedCommand('install_git', { ...base, os: 'Linux', osVersion: 'Plan 9' }), /package manager/u);
  assert.throws(() => assistedCommand('install_git', { ...base, os: 'Windows_NT' }));
  for (const fix of ['rm -rf ~', 'copy_pi_setup', 'enable_linger', '', null, {}]) assert.throws(() => assistedCommand(fix, base), /Invalid fix/u);
  assert.deepEqual(installGitWords('Linux', 'Debian GNU/Linux 12 (bookworm)'), ['sudo', 'apt-get', 'install', 'git']);
  assert.deepEqual(installGitWords('Linux', 'Amazon Linux 2'), ['sudo', 'yum', 'install', 'git']);
  assert.deepEqual(installGitWords('Linux', 'Amazon Linux 2023'), ['sudo', 'dnf', 'install', 'git']);
});

test('H5: a refused key: the methods the host lists pick the fix', () => {
  assert.deepEqual(authMethods('me@dev: Permission denied (publickey,password).\r\n'), ['publickey', 'password']);
  assert.equal(authMethods('ssh: connect to host dev port 22: Connection refused'), null);
  assert.deepEqual(signInPlan({ methods: ['publickey', 'password'], keys: true, agent: 'none' }), { primary: 'copy_ssh_key', secondary: null, explain: null });
  assert.deepEqual(signInPlan({ methods: ['publickey'], keys: true, agent: 'empty' }), { primary: 'copy_ssh_key', secondary: 'add_ssh_key', explain: null });
  assert.deepEqual(signInPlan({ methods: null, keys: false, agent: 'keys' }), { primary: 'copy_ssh_key', secondary: null, explain: null });
  assert.deepEqual(signInPlan({ methods: ['publickey'], keys: false, agent: 'empty' }), { primary: 'create_ssh_key', secondary: null, explain: null });
  assert.deepEqual(signInPlan({ methods: ['password', 'keyboard-interactive'], keys: true, agent: 'keys' }), { primary: null, secondary: null, explain: 'no_keys_accepted' });
});

test('H5.1 and H5.3: a refused key opens ssh-copy-id in a terminal; after the user types the password there, the host connects. Railyard never writes to the terminal or reads its output', async (t) => {
  const { fixture, registry, events } = await setup(t);
  const alias = 'me@password-only-one';
  const added = await registry.add(alias, 'Password box');
  const step = blocking(added);
  assert.equal(step.id, 'sign_in');
  assert.equal(step.status, 'action');
  assert.deepEqual([step.action.id, step.action.kind, step.action.available, step.action.command], ['copy_ssh_key', 'assisted', true, `ssh-copy-id ${alias}`]);
  assert.match(step.action.description, /asks for your password on me@password-only-one once/u);
  assert.equal(step.action.secondary, undefined, 'no agent: nothing to add to it');

  // The window's terminal service: its output goes only to the window (owner) that opened it.
  const owner = { id: 'window' };
  const windowEvents = [];
  const terminals = new TerminalService({ emit: (to, event) => { assert.equal(to, owner); windowEvents.push(event); }, env: fixture.env });
  t.after(() => terminals.closeAll());
  // What host setup's code does with the service: recorded. It may only open.
  const used = [];
  const spy = new Proxy(terminals, { get: (target, name) => {
    const value = target[name];
    if (typeof value !== 'function') return value;
    return (...args) => { used.push([name, args[0] && typeof args[0] === 'object' ? Object.keys(args[0]).sort() : args[0]]); return value.apply(target, args); };
  } });
  const assist = createAssistHandlers({ terminals: spy, hosts: registry, home: fixture.root });
  const opened = await assist['hosts:open-fix-terminal'](owner, added.id, 'copy_ssh_key', 80, 24);
  assert.equal(opened.command, `ssh-copy-id ${alias}`);
  assert.deepEqual(used, [['open', ['cols', 'command', 'cwd', 'onExit', 'owner', 'rows']]], 'host setup only opened the terminal');
  const copyArgs = () => { try { return fs.readFileSync(join(fixture.root, 'ssh-copy-id-args.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).args); } catch { return []; } };
  await waitFor(() => windowEvents.some((event) => event.type === 'data' && event.data.includes("password: ")));
  // Exactly the argument array shown, no shell: ssh-copy-id itself got the alias.
  assert.deepEqual(copyArgs(), [[alias]]);

  // The user types the password in the window's terminal (terminals:input, as the window does).
  const windowHandlers = createTerminalHandlers({ terminals, store: null, server: null });
  await windowHandlers['terminals:input'](owner, opened.terminalId, 'secret\r');
  await waitFor(() => windowEvents.some((event) => event.type === 'exit'));
  assert.equal(windowEvents.find((event) => event.type === 'exit').exitCode, 0);
  // Railyard then checks the host again, and it connects with the key ssh-copy-id added.
  await waitFor(() => registry.list().find((host) => host.id === added.id).status === 'connected');
  assert.ok(fs.existsSync(join(fixture.home('password-only-one'), '.ssh', 'authorized_keys')));
  const after = registry.list().find((host) => host.id === added.id);
  assert.ok(after.steps.every((item) => item.status === 'ok'));

  // Host setup never wrote to the terminal, resized, acknowledged or read it: one open, no more.
  assert.deepEqual(used.map(([name]) => name), ['open']);
  // Main heard only the exit code; nothing typed or printed reached its events, or ssh.
  assert.deepEqual(events.filter((event) => event.type === 'host-fix'), [{ type: 'host-fix', hostId: added.id, fix: 'copy_ssh_key', exitCode: 0 }]);
  const everything = JSON.stringify(events) + fs.readFileSync(join(fixture.root, 'ssh-args.log'), 'utf8') + fs.readFileSync(join(fixture.root, 'ssh-copy-id-args.log'), 'utf8');
  assert.ok(!everything.includes('secret'), 'the password is nowhere but the terminal');
  assert.ok(!everything.includes('Number of key(s) added'), 'the terminal output is nowhere but the window');
});

test('H5.3: TerminalService runs a command without a shell; onExit gets only the exit code', async () => {
  const spawned = [];
  let dataListener = null;
  let exitListener = null;
  const backend = { spawn(file, args, options) {
    spawned.push({ file, args, cwd: options.cwd });
    return { pid: 1, ttyName: '', write: () => { throw new Error('nothing may write'); }, resize() {}, pause() {}, resume() {}, kill() {},
      onData: (listener) => { dataListener = listener; }, onExit: (listener) => { exitListener = listener; } };
  } };
  const emitted = [];
  const service = new TerminalService({ emit: (owner, event) => emitted.push([owner, event]), backend, env: { PATH: '/usr/bin:/bin', HOME: '/tmp' }, batchMs: 1 });
  const exits = [];
  const { terminalId } = await service.open({ owner: 'w', cwd: '/tmp', command: { file: 'ssh-keygen', args: ['-R', 'dev; rm -rf ~'] }, onExit: (...args) => exits.push(args) });
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].file, /\/ssh-keygen$/u, 'the program itself, found on PATH');
  assert.deepEqual(spawned[0].args, ['-R', 'dev; rm -rf ~'], 'one argument each, never parsed by a shell');
  assert.equal(await service.busy('w', terminalId), true, 'closing it asks first: it is the program');
  dataListener('Host dev found\r\n');
  await new Promise((resolve) => setTimeout(resolve, 20));
  exitListener({ exitCode: 3, signal: null });
  assert.deepEqual(exits, [[{ exitCode: 3, signal: null }]]);
  assert.deepEqual(emitted.map(([owner, event]) => [owner, event.type]), [['w', 'data'], ['w', 'exit']]);
  await assert.rejects(service.open({ owner: 'w', cwd: '/tmp', command: { file: 'no-such-program-railyard', args: [] } }), /not found/u);
  await assert.rejects(service.open({ owner: 'w', cwd: '/tmp', command: { file: 'ssh', args: ['a\0b'] } }), /Invalid terminal command/u);
});

test('H5: sign-in variants: an empty agent adds ssh-add, no key offers ssh-keygen, a host that takes no keys is explained', async (t) => {
  const { fixture, registry } = await setup(t, { RAILYARD_FAKE_SSH_AGENT: 'empty' });
  const empty = blocking(await registry.add('me@password-only-agent', 'Agent'));
  assert.equal(empty.action.id, 'copy_ssh_key');
  assert.deepEqual([empty.action.secondary.id, empty.action.secondary.command], ['add_ssh_key', process.platform === 'darwin' ? 'ssh-add --apple-use-keychain' : 'ssh-add']);
  assert.match(empty.action.secondary.description, /agent has no keys loaded/u);

  fs.rmSync(join(fixture.root, 'keys'), { recursive: true });
  const none = blocking(await registry.add('me@password-only-nokey', 'No key'));
  assert.deepEqual([none.action.id, none.action.command], ['create_ssh_key', 'ssh-keygen -t ed25519']);

  const twofactor = await registry.add('me@twofactor-one', 'Codes');
  const step = blocking(twofactor);
  assert.equal(step.id, 'sign_in');
  assert.equal(step.status, 'failed', 'explain only');
  assert.equal(step.action, undefined);
  assert.match(step.message, /asks for a password or a code at every sign-in/u);
  assert.equal(twofactor.message, step.message);
  // No fix is opened for it: main builds a command only for a fix the host needs.
  await assert.rejects(registry.assistedCommand(twofactor.id, 'pi_login'), /doesn't need this fix/u);
});

test('H5: Pi account sign-in and git are assisted with the recorded Pi and the host OS', async (t) => {
  const { registry } = await setup(t);
  const added = await registry.add('me@nosignin-h5', 'Signin');
  const step = blocking(added);
  assert.equal(step.id, 'pi_signin');
  assert.equal(step.action.id, 'copy_pi_setup', 'the one-click copy stays first');
  const login = step.action.secondary;
  assert.equal(login.id, 'pi_login');
  const record = JSON.parse(fs.readFileSync(join(registry.dir, 'hosts.json'), 'utf8')).hosts.find((host) => host.id === added.id);
  const nodeDir = record.node.path.replace(/\/node$/u, '');
  assert.equal(login.command, `${T} me@nosignin-h5 env PATH=${nodeDir}:/usr/local/bin:/usr/bin:/bin ${record.pi.path} auth login test`);
  assert.equal((await registry.assistedCommand(added.id, 'pi_login')).display, login.command);
  // git: only for a host Railyard has connected to (it knows its OS).
  await assert.rejects(registry.assistedCommand(added.id, 'install_git'), /doesn't need this fix/u);
  const plain = await registry.add('me@plain-h5', 'Plain');
  assert.equal(plain.status, 'connected');
  // The fake host is this machine, so its OS is this machine's.
  if (process.platform === 'darwin') {
    assert.equal((await registry.assistedCommand(plain.id, 'install_git')).display, `${T} me@plain-h5 xcode-select --install`);
  } else if (/^ID(?:_LIKE)?=.*(?:ubuntu|debian)/mu.test(fs.readFileSync('/etc/os-release', 'utf8'))) {
    assert.equal((await registry.assistedCommand(plain.id, 'install_git')).display, `${T} me@plain-h5 sudo apt-get install git`);
  }
  await assert.rejects(registry.assistedCommand(plain.id, 'copy_ssh_key'), /doesn't need this fix/u);
});

test('H5: the bridge handler takes a host ID and a fix ID only, validates them, and refuses other frames', async () => {
  const calls = [];
  const hosts = { assistedCommand: async (...args) => { calls.push(['command', ...args]); return { file: 'ssh-add', args: [], display: 'ssh-add' }; }, afterAssist: (...args) => calls.push(['after', ...args]) };
  const terminals = { open: async (options) => { calls.push(['open', options.command, options.cwd]); options.onExit({ exitCode: 0, signal: null }); return { terminalId: 'T'.repeat(22) }; } };
  const handlers = createAssistHandlers({ terminals, hosts, home: '/home/me' });
  const open = handlers['hosts:open-fix-terminal'];
  const id = '11111111-1111-4111-8111-111111111111';
  for (const bad of [undefined, '', 'x', `${id} `, { id }]) await assert.rejects(open({}, bad, 'add_ssh_key', 80, 24), /Invalid host identifier/u);
  for (const bad of ['ssh-add', 'copy_pi_setup', 'add_ssh_key;id', '', null, ['add_ssh_key']]) await assert.rejects(open({}, id, bad, 80, 24), /Invalid fix/u);
  for (const [cols, rows] of [[0, 24], [80, 1001], ['80', 24], [80.5, 24]]) await assert.rejects(open({}, id, 'add_ssh_key', cols, rows), /Invalid terminal size/u);
  assert.deepEqual(calls, []);
  assert.deepEqual(await open({}, id, 'add_ssh_key', 80, 24), { terminalId: 'T'.repeat(22), command: 'ssh-add' });
  assert.deepEqual(calls, [['command', id, 'add_ssh_key'], ['open', { file: 'ssh-add', args: [] }, '/home/me'], ['after', id, 'add_ssh_key', 0]]);
  const registered = new Map();
  registerTerminalHandlers({ handle: (channel, listener) => registered.set(channel, listener) }, handlers, () => null);
  await assert.rejects(registered.get('hosts:open-fix-terminal')({ sender: {}, senderFrame: { url: 'https://example.com/' } }, id, 'add_ssh_key', 80, 24), /not available/u);
  assert.equal(calls.length, 3);
});
