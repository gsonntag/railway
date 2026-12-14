// H2: Node.js on a remote host (docs/host-setup-plan.md). Fake ssh hosts (tests/fake-ssh.cjs)
// and a local fixture standing in for nodejs.org/dist (tests/ssh-helpers.cjs makeNodeDist).
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { SshHost, HostError, connectCommand } = require('./ssh-host.cjs');
const { NODE_RELEASE, nodeRelease, selectNode, nodeInstallPlan, validNodePath, relayCommand } = require('./host-node.cjs');
const { HostRegistry } = require('./hosts.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { makeSshFixture, makeNodeDist } = require('../tests/ssh-helpers.cjs');

const FIXTURE_VERSION = 'v22.99.0';
const hostDir = (fixture, name) => join(fixture.root, 'hosts', name);
// The Pi the fake hosts have on PATH, which the relay is started with (H3).
const pathPi = (fixture, name) => join(fixture.root, 'hosts', name, 'bin', 'pi');
const remoteCommands = (fixture, from = 0) => fixture.sshCalls().slice(from).map((args) => args.at(-1));
const isNodeInstall = (command) => /^sh -s -- (?:download|uploaded) v/u.test(command);
const isNodeUpload = (command) => command.includes('railyard-node-upload');
const railyardNodes = (fixture, name) => {
  try { return fs.readdirSync(join(fixture.home(name), '.railyard', 'node')).sort(); } catch { return []; }
};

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
  return { registry, userData, hostsFile: () => JSON.parse(fs.readFileSync(join(userData, 'hosts.json'), 'utf8')) };
}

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

test('H2: the pinned Node.js release is 22 LTS with a SHA-256 for every supported platform and format', () => {
  assert.match(NODE_RELEASE.version, /^v22\.(?:1[3-9]|[2-9]\d)\.\d+$/u);
  assert.equal(NODE_RELEASE.base, `https://nodejs.org/dist/${NODE_RELEASE.version}/`);
  const names = [];
  for (const platform of ['linux', 'darwin']) for (const arch of ['x64', 'arm64']) for (const ext of ['tar.xz', 'tar.gz']) names.push(`node-${NODE_RELEASE.version}-${platform}-${arch}.${ext}`);
  assert.deepEqual(Object.keys(NODE_RELEASE.sha256).sort(), names.sort());
  for (const hash of Object.values(NODE_RELEASE.sha256)) assert.match(hash, /^[0-9a-f]{64}$/u);
  assert.equal(new Set(Object.values(NODE_RELEASE.sha256)).size, names.length);
  // The test override is honored only for a local folder, never another server.
  assert.equal(nodeRelease({}), NODE_RELEASE);
  for (const value of ['https://example.com/dist/', 'http://127.0.0.1:8080/', 'file:///tmp/x', "file:///tmp/a'b/"]) {
    assert.throws(() => nodeRelease({ RAILYARD_TEST_NODE_DIST: value }), /file:\/\/ folder URL/u, value);
  }
});

test('H2: choosing a Node.js and planning an install, read-only', () => {
  const found = (...lines) => lines;
  const base = { os: 'Linux', arch: 'aarch64', tools: ' curl tar xz gzip sha256sum', freeKb: '9000000', railyardNodes: '' };
  // The SSH PATH's Node.js when it is new enough.
  assert.equal(selectNode({ ...base, node: 'v22.14.0', nodePath: '/usr/bin/node', nodeFound: found('v22.22.2 /home/u/.nvm/versions/node/v22.22.2/bin/node') }).path, '/usr/bin/node');
  // Otherwise the newest new-enough one found; on a tie, the user's before Railyard's.
  const dev = { ...base, node: 'v18.19.1', nodePath: '/usr/bin/node', nodeFound: found('v20.11.0 /h/.nvm/versions/node/v20.11.0/bin/node', 'v22.22.2 /h/.nvm/versions/node/v22.22.2/bin/node', 'v22.14.0 /h/.local/share/fnm/node-versions/v22.14.0/installation/bin/node', 'v22.22.2 /h/.railyard/node/v22.22.2/bin/node') };
  assert.deepEqual(selectNode(dev), { path: '/h/.nvm/versions/node/v22.22.2/bin/node', version: 'v22.22.2', source: 'nvm' });
  // The recorded one while it is still there and new enough.
  assert.equal(selectNode(dev, { path: '/h/.local/share/fnm/node-versions/v22.14.0/installation/bin/node' }).source, 'fnm');
  assert.equal(selectNode(dev, { path: '/h/.nvm/versions/node/v20.11.0/bin/node' }).version, 'v22.22.2');
  assert.equal(selectNode({ ...base, node: 'v20.0.0', nodePath: '/usr/bin/node', nodeFound: [] }), null);
  // Paths that could break out of the remote command's quotes are never used.
  for (const path of ["/h/it's/bin/node", '/h/$(id)/bin/node', '/h/a\\b/bin/node', '/h/../bin/node', 'node', '/h/bin/nodejs', '/h/`id`/node']) {
    assert.equal(validNodePath(path), false, path);
    assert.equal(selectNode({ ...base, nodeFound: [`v22.22.2 ${path}`] }), null, path);
  }
  assert.throws(() => relayCommand("/h/it's/node", '', ['connect']));
  assert.equal(validNodePath('/Users/me/Library/Application Support/fnm/node-versions/v22.14.0/installation/bin/node'), true);

  const release = { version: 'v22.24.0', base: NODE_RELEASE.base, sha256: NODE_RELEASE.sha256 };
  const plan = nodeInstallPlan('dev', { ...base, railyardNodes: ' v22.1.0 v22.24.0 v22.12.0 v22.2.0 junk' }, release, HostError);
  assert.equal(plan.file, 'node-v22.24.0-linux-arm64.tar.xz');
  assert.equal(plan.sha256, NODE_RELEASE.sha256['node-v22.24.0-linux-arm64.tar.xz']);
  assert.equal(plan.url, 'https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-arm64.tar.xz');
  assert.equal(plan.hostDownload, true);
  assert.deepEqual(plan.remove, ['v22.2.0', 'v22.1.0'], 'the newest other version stays');
  assert.equal(nodeInstallPlan('dev', { ...base, arch: 'x86_64', tools: 'curl tar gzip shasum' }, release, HostError).file, 'node-v22.24.0-linux-x64.tar.gz');
  assert.equal(nodeInstallPlan('dev', { ...base, os: 'Darwin', arch: 'arm64', tools: 'curl tar shasum' }, release, HostError).file, 'node-v22.24.0-darwin-arm64.tar.xz');
  assert.equal(nodeInstallPlan('dev', { ...base, tools: 'wget tar xz' }, release, HostError).hostDownload, false, 'no hash tool: this computer downloads');
  assert.equal(nodeInstallPlan('dev', { ...base, tools: 'tar xz sha256sum' }, release, HostError).hostDownload, false, 'no curl or wget');
  // What can't be installed is explained, each with its own message.
  const failures = [
    // H6: the platform cases each have their own code too.
    [{ ...base, libc: 'musl' }, 'unsupported_musl', /musl-based Linux such as Alpine.*apk add nodejs npm/u],
    [{ ...base, arch: 'riscv64' }, 'unsupported_cpu', /dev has a riscv64 processor, which Node\.js has no official build for on Linux/u],
    [{ ...base, os: 'FreeBSD', arch: 'amd64' }, 'unsupported_os', /dev runs FreeBSD, which Node\.js has no official build for/u],
    [{ ...base, tools: 'curl xz' }, 'node_unsupported', /no tar/u],
    [{ ...base, tools: 'curl tar' }, 'node_unsupported', /neither xz nor gzip/u],
    [{ ...base, freeKb: '102400' }, 'node_space', /about 300 MB free in your home folder on dev to install Node\.js, and only 100 MB is free/u],
  ];
  for (const [values, code, message] of failures) {
    assert.throws(() => nodeInstallPlan('dev', values, release, HostError), (error) => error instanceof HostError && error.code === code && message.test(error.message), message.source);
  }
});

test('H2.1: with nvm\'s v22 present and v18 first on PATH (the dev case), the host connects with no download, using nvm\'s Node.js', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const { registry, hostsFile } = await makeRegistry(t, fixture);
  const info = await registry.add('dev@nvmnode-dev', 'Dev');
  assert.equal(info.status, 'connected', info.message);
  const nvmNode = join(fixture.home('nvmnode-dev'), '.nvm', 'versions', 'node', 'v22.22.2', 'bin', 'node');
  const step = info.steps.find((entry) => entry.id === 'node');
  assert.equal(step.status, 'ok');
  assert.equal(step.note, 'Using Node.js v22.22.2 from nvm.');
  const commands = remoteCommands(fixture);
  assert.equal(commands.filter(isNodeInstall).length + commands.filter(isNodeUpload).length, 0, 'nothing downloaded or uploaded');
  assert.equal(commands.at(-1), connectCommand(nvmNode, pathPi(fixture, 'nvmnode-dev')), 'the relay runs with nvm\'s Node.js by absolute path');
  assert.ok(commands.some((command) => command.startsWith('sh -s -- ') && command.includes(` '${nvmNode}'`)), 'the relay install checks its hash with it too');
  assert.deepEqual(railyardNodes(fixture, 'nvmnode-dev'), []);
  // hosts.json records it.
  const [record] = hostsFile().hosts;
  assert.deepEqual(record.node, { path: nvmNode, version: 'v22.22.2', source: 'nvm', railyard: false });
  // The relay is started from it: the daemon's environment has the SSH PATH, which still finds v18 first.
  const host = registry.remote(info.id);
  assert.equal(host.ssh.node.path, nvmNode);
});

test('Fake hosts never see this machine\'s /opt/homebrew or /usr/local, in a remote command or an `sh -s` script', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const ssh = sshHost(fixture, 'me@nonode-hidden');
  const own = join(hostDir(fixture, 'nonode-hidden'), 'sys');
  const script = 'for d in /usr/local/bin /opt/homebrew/bin; do echo "$d"; [ -e "$d" ] && echo "$d is there"; done\necho "$HOME/usr/local"\n';
  const viaStdin = (await ssh.run('sh -s', script)).stdout;
  assert.equal(viaStdin, `${own}/usr/local/bin\n${own}/opt/homebrew/bin\n${fixture.home('nonode-hidden')}/usr/local\n`);
  const viaCommand = (await ssh.run("sh -c 'echo /usr/local/bin:/opt/homebrew/bin; [ -e /usr/local ] && echo there; true'", '')).stdout;
  assert.equal(viaCommand, `${own}/usr/local/bin:${own}/opt/homebrew/bin\n`);
  // What crossed the connection is logged as Railyard sent it.
  assert.ok(fixture.sshCalls().some((args) => args.at(-1).startsWith("sh -c 'echo /usr/local/bin:/opt/homebrew/bin")));
});

test('H2.2: a host with no Node.js gets Railyard\'s Node.js and connects; reconnecting downloads nothing', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const { registry, hostsFile } = await makeRegistry(t, fixture);
  const info = await registry.add('dev@nonode-fresh', 'Fresh');
  assert.equal(info.status, 'connected', info.message);
  assert.equal(info.steps.find((entry) => entry.id === 'node').note, `Installed Node.js ${FIXTURE_VERSION} in ~/.railyard/node.`);
  const installed = join(fixture.home('nonode-fresh'), '.railyard', 'node', FIXTURE_VERSION, 'bin', 'node');
  assert.ok(fs.statSync(installed).isFile());
  assert.deepEqual(railyardNodes(fixture, 'nonode-fresh'), [FIXTURE_VERSION], 'no archive or unpack folder left behind');
  assert.equal(fs.statSync(join(fixture.home('nonode-fresh'), '.railyard', 'node')).mode & 0o777, 0o700);
  let commands = remoteCommands(fixture);
  assert.equal(commands.filter((command) => command.startsWith('sh -s -- download ')).length, 1, 'the host downloaded it itself');
  assert.equal(commands.filter(isNodeUpload).length, 0);
  assert.equal(commands.at(-1), connectCommand(installed, pathPi(fixture, 'nonode-fresh')));
  assert.deepEqual(hostsFile().hosts[0].node, { path: installed, version: FIXTURE_VERSION, source: 'railyard', railyard: true });
  assert.equal(fs.existsSync(join(fixture.root, 'userData', 'node-cache')), false, 'this computer downloaded nothing');

  // Reconnect: found by the search, nothing downloaded or uploaded.
  const before = fixture.sshCalls().length;
  const mtime = fs.statSync(installed).mtimeMs;
  registry.disconnect(info.id);
  const again = await registry.connect(info.id);
  assert.equal(again.status, 'connected');
  assert.equal(again.steps.find((entry) => entry.id === 'node').note, `Using Node.js ${FIXTURE_VERSION} that Railyard installed.`);
  commands = remoteCommands(fixture, before);
  assert.equal(commands.filter(isNodeInstall).length + commands.filter(isNodeUpload).length, 0);
  assert.equal(fs.statSync(installed).mtimeMs, mtime);
  assert.equal(commands.at(-1), connectCommand(installed, pathPi(fixture, 'nonode-fresh')));
});

test('H2.3: a corrupted archive is deleted and reported; with downloads blocked, this computer downloads and uploads it', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const corruptDist = makeNodeDist(join(fixture.root, 'node-dist-corrupt'), { corrupt: true });
  const corruptEnv = { ...fixture.env, RAILYARD_TEST_NODE_DIST: corruptDist };

  // The host downloads an archive whose hash is wrong: deleted on the host, reported on the node step.
  const bad = sshHost(fixture, 'nonode-bad', { env: corruptEnv });
  const reports = [];
  bad.on('setup', (steps) => reports.push(steps));
  const error = await bad.connect().then(() => null, (failure) => failure);
  bad.close();
  assert.equal(error?.code, 'node_checksum', error?.message);
  assert.match(error.message, /downloaded on nonode-bad did not match Railyard's pinned checksum, so it was deleted/u);
  const step = reports.at(-1).find((entry) => entry.id === 'node');
  assert.equal(step.status, 'failed');
  assert.equal(step.message, error.message);
  assert.deepEqual(fs.readdirSync(join(fixture.home('nonode-bad'), '.railyard', 'node')), [], 'the archive was deleted and nothing was unpacked');

  // No curl or wget, and this computer's download is corrupted: nothing kept anywhere.
  const badLocal = sshHost(fixture, 'nodl-bad', { env: corruptEnv });
  const localError = await badLocal.connect().then(() => null, (failure) => failure);
  badLocal.close();
  assert.equal(localError?.code, 'node_checksum');
  assert.match(localError.message, /downloaded on this computer for nodl-bad did not match/u);
  assert.equal(fs.existsSync(join(fixture.root, 'node-cache')) && fs.readdirSync(join(fixture.root, 'node-cache')).length, false, 'nothing cached');
  assert.deepEqual(railyardNodes(fixture, 'nodl-bad'), []);

  // Downloads blocked on the host (no curl or wget; no internet): uploaded from this computer.
  for (const name of ['nodl-box', 'noinet-box']) {
    const before = fixture.sshCalls().length;
    const ssh = sshHost(fixture, name);
    const result = await ssh.connect();
    ssh.close();
    assert.equal(result.node.uploaded, true, name);
    assert.equal(result.steps.find((entry) => entry.id === 'node').note, `Installed Node.js ${FIXTURE_VERSION} in ~/.railyard/node.`);
    const commands = remoteCommands(fixture, before);
    assert.equal(commands.filter(isNodeUpload).length, 1, name);
    assert.deepEqual(commands.filter(isNodeInstall).map((command) => command.split(' ')[3]), name === 'noinet-box' ? ['download', 'uploaded'] : ['uploaded'], name);
    assert.deepEqual(railyardNodes(fixture, name), [FIXTURE_VERSION], name);
    assert.equal(commands.at(-1), connectCommand(join(fixture.home(name), '.railyard', 'node', FIXTURE_VERSION, 'bin', 'node'), pathPi(fixture, name)));
  }
  // This computer kept its checked copy, and uses it when the download is gone.
  const cached = fs.readdirSync(join(fixture.root, 'node-cache'));
  assert.equal(cached.length, 1);
  assert.match(cached[0], new RegExp(`^node-${FIXTURE_VERSION}-(?:linux|darwin)-(?:x64|arm64)\\.tar\\.xz$`, 'u'));
  const distDir = new URL(fixture.nodeDist);
  for (const name of fs.readdirSync(distDir)) if (name.includes('.tar.')) fs.rmSync(new URL(name, fixture.nodeDist));
  const fromCache = sshHost(fixture, 'nodl-cached');
  const result = await fromCache.connect();
  fromCache.close();
  assert.equal(result.node.uploaded, true);
  assert.deepEqual(railyardNodes(fixture, 'nodl-cached'), [FIXTURE_VERSION]);
});

test('H2.4: the system Node.js and the shell startup files are untouched', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const names = ['nvmnode-files', 'oldnode-files', 'nonode-files'];
  for (const name of names) {
    // Reaching the host once creates its home and its PATH folder with the "system" Node.js.
    await sshHost(fixture, name).run('true', '');
    const home = fixture.home(name);
    for (const file of ['.bashrc', '.profile', '.zshrc', '.bash_profile']) {
      fs.writeFileSync(join(home, file), `# ${file}\ncase $- in *i*) ;; *) return;; esac\nexport PATH="$HOME/.nvm/bin:$PATH"\n`);
    }
    const watched = () => ({
      bin: hashTree(join(hostDir(fixture, name), 'bin')),
      startup: ['.bashrc', '.profile', '.zshrc', '.bash_profile'].map((file) => createHash('sha256').update(fs.readFileSync(join(home, file))).digest('hex')),
      nvm: fs.existsSync(join(home, '.nvm')) ? hashTree(join(home, '.nvm')) : null,
      homeEntries: fs.readdirSync(home).filter((entry) => entry !== '.railyard').sort(),
    });
    const before = watched();
    const ssh = sshHost(fixture, name);
    const result = await ssh.connect();
    ssh.close();
    assert.ok(result.node.path.startsWith(home), name);
    assert.deepEqual(watched(), before, `${name}: nothing outside ~/.railyard changed`);
  }
});

test('H2.5: only the newest two Railyard Node.js versions are kept', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  await sshHost(fixture, 'nonode-prune').run('true', '');
  const nodeDir = join(fixture.home('nonode-prune'), '.railyard', 'node');
  // Earlier Railyard versions, all too old for the relay, so a new one is installed.
  for (const version of ['v22.1.0', 'v22.12.0', 'v22.2.0', 'v21.7.3']) {
    fs.mkdirSync(join(nodeDir, version, 'bin'), { recursive: true });
    fs.writeFileSync(join(nodeDir, version, 'bin', 'node'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  }
  fs.writeFileSync(join(nodeDir, 'notes.txt'), 'not a version\n');
  const ssh = sshHost(fixture, 'nonode-prune');
  const result = await ssh.connect();
  ssh.close();
  assert.equal(result.node.version, FIXTURE_VERSION);
  assert.deepEqual(railyardNodes(fixture, 'nonode-prune'), ['notes.txt', 'v22.12.0', FIXTURE_VERSION], 'the new one and the newest earlier one');
});

test('H2: hosts.json keeps only a valid Node.js record, and a failed later step still records the Node.js chosen', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const userData = join(fixture.root, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
  fs.writeFileSync(join(userData, 'hosts.json'), JSON.stringify({ version: 1, hosts: [
    { id: id(1), kind: 'ssh', label: 'A', alias: 'nvmnode-a', autoReconnect: false, node: { path: '/h/.nvm/versions/node/v22.22.2/bin/node', version: 'v22.22.2', source: 'nvm', railyard: false, extra: 'dropped' } },
    { id: id(2), kind: 'ssh', label: 'B', alias: 'nvmnode-b', autoReconnect: false, node: { path: "/h/x'; id; '/node", version: 'v22.22.2', source: 'nvm' } },
    { id: id(3), kind: 'ssh', label: 'C', alias: 'nosignin-c', autoReconnect: false },
  ] }));
  const { registry, hostsFile } = await makeRegistry(t, fixture);
  registry.save();
  const saved = hostsFile().hosts;
  assert.deepEqual(saved[0].node, { path: '/h/.nvm/versions/node/v22.22.2/bin/node', version: 'v22.22.2', source: 'nvm', railyard: false });
  assert.equal(saved[1].node, undefined, 'an unsafe path is dropped');
  // Pi isn't signed in there, so the run stops after the relay started: the Node.js stays recorded.
  await assert.rejects(registry.connect(id(3)), (error) => error.code === 'pi_signin');
  assert.equal(hostsFile().hosts[2].node.path, join(hostDir(fixture, 'nosignin-c'), 'bin', 'node'));
  assert.equal(hostsFile().hosts[2].node.source, 'path');
});

test('Review fix: Node.js is never installed through a ~/.railyard or ~/.railyard/node that is a link, not a folder or another user\'s', async (t) => {
  const fixture = await makeSshFixture();
  t.after(() => fixture.cleanup());
  const elsewhere = join(fixture.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const cases = [
    // [host, prepare(home), expected code, folder named in the message]
    ['nonode-toplink', (home) => fs.symlinkSync(elsewhere, join(home, '.railyard')), 'not_folder', '~/.railyard'],
    ['nodl-toplink', (home) => fs.symlinkSync(elsewhere, join(home, '.railyard')), 'not_folder', '~/.railyard'],
    ['nonode-nodelink', (home) => { fs.mkdirSync(join(home, '.railyard'), { mode: 0o700 }); fs.symlinkSync(elsewhere, join(home, '.railyard', 'node')); }, 'not_folder', '~/.railyard/node'],
    ['nodl-nodelink', (home) => { fs.mkdirSync(join(home, '.railyard'), { mode: 0o700 }); fs.symlinkSync(elsewhere, join(home, '.railyard', 'node')); }, 'not_folder', '~/.railyard/node'],
    ['nonode-nodefile', (home) => { fs.mkdirSync(join(home, '.railyard'), { mode: 0o700 }); fs.writeFileSync(join(home, '.railyard', 'node'), 'mine\n'); }, 'not_folder', '~/.railyard/node'],
    ['nonode-topfile', (home) => fs.writeFileSync(join(home, '.railyard'), 'mine\n'), 'not_folder', '~/.railyard'],
    ['nonode-foreign-one', () => {}, 'foreign_folder', '~/.railyard'],
  ];
  for (const [name, prepare, code, folder] of cases) {
    const home = fixture.home(name);
    fs.mkdirSync(home, { recursive: true });
    prepare(home);
    const ssh = sshHost(fixture, `dev@${name}`);
    const reports = [];
    ssh.on('setup', (steps) => reports.push(steps));
    const error = await ssh.connect().then(() => null, (failure) => failure);
    ssh.close();
    assert.equal(error?.code, code, `${name}: ${error?.message}`);
    assert.ok(error.message.includes(`${folder} on dev@${name}`), `${name}: ${error.message}`);
    assert.match(error.message, code === 'foreign_folder' ? /belongs to another user/u : /is not a folder \(it is a link or a file\)/u);
    const step = reports.at(-1).find((entry) => entry.id === 'node');
    assert.equal(step.status, 'failed', name);
    assert.equal(step.message, error.message, name);
    assert.deepEqual(fs.readdirSync(elsewhere), [], `${name}: nothing written through the link`);
    if (name.endsWith('file')) assert.equal(fs.readFileSync(join(home, ...(name === 'nonode-topfile' ? ['.railyard'] : ['.railyard', 'node'])), 'utf8'), 'mine\n');
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(predicate, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await sleep(50);
  }
}
const curlLog = (fixture, name) => { try { return fs.readFileSync(join(fixture.root, `curl-${name}.log`), 'utf8').split('\n').filter(Boolean); } catch { return []; } };

test('Review fix: Disconnect during a Node.js install stops it on the host; the next Connect runs one install that completes', async (t) => {
  // Default: closing ssh ends the remote command (as with a terminal). Orphan: it doesn't, as
  // with sshd and ssh -T, so the install must notice its closed output and stop itself.
  for (const orphan of [false, true]) {
    const fixture = await makeSshFixture(orphan ? { RAILYARD_FAKE_SSH_ORPHAN: '1' } : {});
    t.after(() => fixture.cleanup());
    const { registry } = await makeRegistry(t, fixture);
    const name = `nonode-slow-${orphan ? 'orphan' : 'hangup'}`;
    const adding = registry.add(`dev@${name}`, 'Slow');
    await waitUntil(() => curlLog(fixture, name).includes('start'));
    const id = registry.list().find((host) => host.alias === `dev@${name}`).id;
    registry.disconnect(id);
    const info = await registry.connect(id);
    await adding;
    assert.equal(info.status, 'connected', `${name}: ${info.message}`);
    // Long enough for anything the first install left running to finish.
    await sleep(5_000);
    assert.deepEqual(curlLog(fixture, name).filter((line) => line === 'end'), ['end'], `${name}: only one install ran to the end`);
    assert.deepEqual(railyardNodes(fixture, name), [FIXTURE_VERSION], `${name}: no archive, unpack folder or lock left`);
    assert.deepEqual(fs.readdirSync(join(fixture.home(name), '.railyard')).sort(), ['node', 'relay'], name);
    registry.disconnect(id);
  }
});

test('Review fix: removing Railyard during a Node.js install stops the install, and nothing is recreated afterwards', async (t) => {
  for (const orphan of [false, true]) {
    const fixture = await makeSshFixture(orphan ? { RAILYARD_FAKE_SSH_ORPHAN: '1' } : {});
    t.after(() => fixture.cleanup());
    const { registry } = await makeRegistry(t, fixture);
    const name = `nonode-slow-remove-${orphan ? 'orphan' : 'hangup'}`;
    const adding = registry.add(`dev@${name}`, 'Slow');
    await waitUntil(() => curlLog(fixture, name).includes('start'));
    const id = registry.list().find((host) => host.alias === `dev@${name}`).id;
    const removed = await registry.removeRailyard(id, { confirm: true });
    await adding;
    assert.equal(removed.code, 'removed', `${name}: ${removed.message}`);
    await sleep(5_000);
    assert.equal(fs.existsSync(join(fixture.home(name), '.railyard')), false, `${name}: nothing recreated`);
    assert.deepEqual(curlLog(fixture, name).filter((line) => line === 'end'), [], `${name}: the install never finished`);
  }
});

test('Review fix: one setup at a time per host, on the host too: a live lock holder makes an install wait, then report busy; a dead one\'s lock is taken over', async (t) => {
  const { execFileSync, spawn } = require('node:child_process');
  const { NODE_INSTALL_SCRIPT } = require('./host-node.cjs');
  const { piHostInput, piRelease } = require('./host-pi.cjs');
  const { makePiDist } = require('../tests/ssh-helpers.cjs');
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const lock = join(home, '.railyard', '.setup.lock');
  fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
  const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
  t.after(() => holder.kill('SIGKILL'));
  fs.writeFileSync(join(lock, 'pid'), String(holder.pid));
  const env = { HOME: home, PATH: process.env.PATH, RAILYARD_SETUP_LOCK_WAIT_S: '1' };
  const node = (op) => execFileSync('sh', ['-s', '--', op, 'v22.99.0', 'node-v22.99.0-linux-x64.tar.xz', '0'.repeat(64), 'file:///nonexistent/node-v22.99.0-linux-x64.tar.xz'], { input: NODE_INSTALL_SCRIPT, env, encoding: 'utf8' });
  const release = piRelease({ RAILYARD_TEST_PI_DIST: makePiDist(join(root, 'pi-dist')) });
  const pi = () => execFileSync(process.execPath, ['-', 'install', Buffer.from(JSON.stringify({ node: process.execPath, version: release.version, packageSha256: release.packageSha256, lockSha256: release.lockSha256, remove: [] })).toString('base64url')],
    { input: piHostInput({ packageJson: release.packageJson, packageLock: release.packageLock }), env, encoding: 'utf8' });
  assert.match(node('download'), /^result=busy$/mu);
  assert.match(pi(), /^result=busy$/mu);
  assert.equal(fs.readFileSync(join(lock, 'pid'), 'utf8'), String(holder.pid), 'the holder keeps its lock');
  assert.deepEqual(fs.readdirSync(join(home, '.railyard')).sort(), ['.setup.lock'], 'nothing else touched');
  // The holder is gone: its lock is stale and taken over, then released.
  holder.kill('SIGKILL');
  await new Promise((resolve) => holder.once('exit', resolve));
  assert.match(node('download'), /^result=download$/mu);
  assert.equal(fs.existsSync(lock), false, 'released');
  fs.mkdirSync(lock);
  fs.writeFileSync(join(lock, 'pid'), String(holder.pid));
  assert.match(pi(), /^result=ok$/mu);
  assert.equal(fs.existsSync(lock), false, 'released');
});
