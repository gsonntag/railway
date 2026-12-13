// H6.3 real end-to-end check: a fresh host through Railyard's own HostRegistry (the code the
// app's host panel calls), from "Add host" to Connected.
//   node tests/real-ssh/host-setup-e2e.cjs <container> <ip>
// The container must be new: Ubuntu 24.04 with only sshd, curl and an authorized key (no
// Node.js, no Pi; image railyard-fresh-host:24.04). This script makes its own key pair, a NEW
// throwaway ssh config and an EMPTY known_hosts in a temporary folder, so the host key starts
// unknown; it installs the public key in the container as root (docker exec), as the user
// would have before adding the host. This computer's ~/.ssh and ~/.pi are never used (hashed
// before and after). The local Pi setup is a temporary PI_CODING_AGENT_DIR holding a marker
// key for the `azure` provider, so `pi auth check` says ready but no real prompt is answered.
// The user's actions are counted: only the host-key accept and the Pi setup copy may be needed.
// Then the shell-environment fix: AZURE_OPENAI_BASE_URL exported below .bashrc's interactive
// guard reaches Pi after Reload environment, shown by Test Pi's error changing from Azure's
// "base URL is required" to a lookup failure for that (invalid) host. No environment value is
// printed. .bashrc is restored. Finally "Remove Railyard from this host" is run, and Connect
// sets the host up again from scratch.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { HostRegistry } = require('../../electron/hosts.cjs');
const { LocalServer } = require('../../electron/local-server.cjs');
const { SessionStore } = require('../../electron/session-store.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [container, ip] = process.argv.slice(2);
if (!container || !ip) throw new Error('usage: host-setup-e2e.cjs <container> <ip>');
const MARKER = `sk-RAILYARD-MARKER-${randomBytes(8).toString('hex')}`;
const BASE_URL = 'https://example.invalid';
const dockerRoot = (...args) => execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8' }).trim();
const asUser = (command) => execFileSync('docker', ['exec', '-u', 'railyard', container, 'sh', '-c', command], { encoding: 'utf8' }).trim();
const hashTree = (dir) => {
  if (!fs.existsSync(dir)) return 'missing';
  if (fs.statSync(dir).isFile()) return createHash('sha256').update(fs.readFileSync(dir)).digest('hex');
  const hash = createHash('sha256');
  const walk = (path) => {
    for (const name of fs.readdirSync(path).sort()) {
      const full = join(path, name);
      const stat = fs.lstatSync(full);
      hash.update(`${full}\0`);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) hash.update(fs.readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex');
};
const steps = (info) => (info.steps ?? []).map((step) => `${step.id}:${step.status}${step.code ? `(${step.code})` : ''}`);
const notes = (info) => (info.steps ?? []).filter((step) => step.note).map((step) => `${step.id}: ${step.note}`);
const results = { container, ip, userActions: [] };

(async () => {
  const realSsh = hashTree(join(os.homedir(), '.ssh'));
  // Pi's setup files here (its sessions may change while other Pi work runs on this computer).
  const piFiles = () => ['auth.json', 'settings.json', 'models.json'].map((name) => hashTree(join(os.homedir(), '.pi', 'agent', name))).join(' ');
  const realPi = piFiles();
  const root = fs.mkdtempSync(join(os.tmpdir(), 'ry-e2e-'));
  const identity = join(root, 'id');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'railyard-e2e', '-f', identity]);
  const knownHosts = join(root, 'known_hosts');
  fs.writeFileSync(knownHosts, '');
  const config = join(root, 'ssh_config');
  fs.writeFileSync(config, `Host ${container}\n  HostName ${ip}\n  User railyard\n  IdentityFile ${identity}\n  IdentitiesOnly yes\n  IdentityAgent none\n  UserKnownHostsFile ${knownHosts}\n  StrictHostKeyChecking yes\n  GlobalKnownHostsFile /dev/null\n`);
  // The authorized key, put there "before Railyard" (as ssh-copy-id or the host's provisioning would).
  execFileSync('docker', ['exec', '-i', container, 'sh', '-c', 'cat > /home/railyard/.ssh/authorized_keys && chown railyard:railyard /home/railyard/.ssh/authorized_keys && chmod 600 /home/railyard/.ssh/authorized_keys'], { input: fs.readFileSync(`${identity}.pub`) });
  results.freshHost = {
    os: dockerRoot('sh', '-c', '. /etc/os-release; echo "$PRETTY_NAME $(uname -m)"'),
    node: dockerRoot('sh', '-c', 'command -v node || echo none'),
    pi: dockerRoot('sh', '-c', 'command -v pi || echo none'),
    curl: dockerRoot('sh', '-c', 'command -v curl || echo none'),
    homeFiles: asUser('ls -A ~ | tr "\\n" " "'),
  };
  assert.equal(results.freshHost.node, 'none');
  assert.equal(results.freshHost.pi, 'none');

  // This computer's Pi setup: a temporary folder with a marker key, never ~/.pi.
  const localAgentDir = join(root, 'agent');
  fs.mkdirSync(localAgentDir, { mode: 0o700 });
  fs.writeFileSync(join(localAgentDir, 'auth.json'), JSON.stringify({ azure: { type: 'api_key', key: MARKER } }), { mode: 0o600 });
  // Only what the registry needs: no AZURE_* or other variables of this computer.
  const env = { PATH: process.env.PATH, HOME: root, RAILYARD_SSH_CONFIG: config, PI_CODING_AGENT_DIR: localAgentDir };
  process.env.RAILYARD_SSH_CONFIG = config;
  fs.mkdirSync(join(root, 'sessions'));
  fs.mkdirSync(join(root, 'data'));
  const store = new SessionStore({ dir: join(root, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env, executablePath: join(root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: join(root, 'data'), localServer, store, relay: buildRelay(), env, emit: () => {}, localAgentDir });
  registry.load();
  const output = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  for (const name of Object.keys(original)) console[name] = (...args) => { output.push(args.join(' ')); };
  const bashrcBackup = '/home/railyard/.bashrc.railyard-e2e';
  const started = Date.now();
  const at = () => Math.round((Date.now() - started) / 1000);
  try {
    // 1. Add the host (the user types the alias). Setup runs and stops at the host key.
    let info = await registry.add(container, 'Fresh host');
    const id = info.id;
    results.add = { seconds: at(), status: info.status, code: info.code, steps: steps(info), action: info.steps?.find((step) => step.action)?.action?.label };
    assert.equal(info.code, 'host_key');
    assert.equal(fs.readFileSync(knownHosts, 'utf8'), '', 'nothing trusted before the click');

    // 2. User action: "Check and trust the host key…" shows the fingerprints; the user compares
    // them with the host's (here: ssh-keygen -lf on the container) and clicks "Trust and connect".
    const scan = await registry.scanHostKey(id);
    const hostPrints = dockerRoot('sh', '-c', 'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done').split('\n').map((line) => line.split(' ')[1]).sort();
    assert.deepEqual(scan.keys.map((key) => key.fingerprint).sort(), hostPrints);
    results.userActions.push('Trust and connect (host key)');
    const accepted = await registry.acceptHostKey(id);
    info = accepted.host;
    results.hostKey = { shown: scan.keys.map((key) => `${key.name} ${key.fingerprint}`), accepted: accepted.fingerprint, knownHostsLines: fs.readFileSync(knownHosts, 'utf8').trim().split('\n').length };
    // Everything after the click ran by itself: Node.js and Pi installed, relay started, then
    // the Pi sign-in step (a fresh Pi has no sign-in).
    results.afterHostKey = { seconds: at(), status: info.status, code: info.code, steps: steps(info), notes: notes(info), action: info.steps?.find((step) => step.status !== 'ok' && step.action)?.action?.label };
    assert.ok(['pi_signin', 'pi_no_models'].includes(info.code), JSON.stringify(results.afterHostKey));

    // 3. User action: "Copy Pi setup from this computer…", then Copy with the rows as proposed.
    const plan = await registry.planPiSetupCopy(id, 'to_host');
    results.planRows = plan.providers.map(({ id: provider, status, checked }) => ({ provider, status, checked }));
    results.userActions.push('Copy (Pi setup from this computer)');
    const copy = await registry.applyPiSetupCopy(plan.token, { providers: plan.providers.filter((row) => row.checked).map((row) => row.id), selection: plan.selection.defaultDecision });
    results.copy = { added: copy.providers.added, refresh: copy.refresh.status };
    info = registry.list().find((host) => host.id === id);
    results.connected = { seconds: at(), status: info.status, steps: steps(info), environment: info.environment?.status };
    assert.equal(info.status, 'connected');
    results.recorded = { node: registry.remote(id).record.node, pi: registry.remote(id).record.pi };
    const nodeDir = results.recorded.node.path.replace(/\/node$/u, '');
    results.piAuthCheck = JSON.parse(asUser(`PATH=${nodeDir}:$PATH ${results.recorded.pi.path} auth check --json --provider azure`));
    assert.equal(results.piAuthCheck.status, 'ready');

    // 4. Test Pi with the marker key and no base URL: Pi's own Azure error, as on `dev`.
    results.testPiBefore = await registry.testPi(id);
    assert.equal(results.testPiBefore.ok, false);
    assert.match(results.testPiBefore.errorMessage, /base URL is required/u);

    // 5. The shell-environment fix: the variable only below .bashrc's interactive guard.
    asUser(`cp ~/.bashrc ${bashrcBackup}`);
    const bashrcBefore = asUser('sha256sum < ~/.bashrc');
    assert.match(asUser('head -12 ~/.bashrc'), /\*i\*\) ;;\n\s+\*\) return;;/u, 'Ubuntu .bashrc has the guard');
    asUser(`printf '\\nexport AZURE_OPENAI_BASE_URL=${BASE_URL}\\n' >> ~/.bashrc`);
    results.plainSshHasIt = execFileSync('ssh', ['-F', config, '-o', 'BatchMode=yes', container, 'test -n "$AZURE_OPENAI_BASE_URL" && echo yes || echo no'], { encoding: 'utf8' }).trim();
    info = await registry.reloadEnvironment(id);
    results.reload = { environment: info.environment };
    assert.equal(info.environment.status, 'ok');
    results.testPiAfter = await registry.testPi(id);
    assert.equal(results.testPiAfter.ok, false);
    assert.match(results.testPiAfter.errorMessage, /ENOTFOUND example\.invalid/u, 'Pi used the base URL from the login shell');
    asUser(`mv ${bashrcBackup} ~/.bashrc`);
    results.bashrcRestored = asUser('sha256sum < ~/.bashrc') === bashrcBefore;
    assert.ok(results.bashrcRestored);
    info = await registry.reloadEnvironment(id);
    results.testPiRestored = (await registry.testPi(id)).errorMessage;

    // 6. Nothing secret anywhere: relay.log, hosts.json, console output.
    results.secretsClean = {
      relayLog: !asUser('cat ~/.railyard/relay/relay.log 2>/dev/null || true').includes(MARKER) && !asUser('cat ~/.railyard/relay/relay.log 2>/dev/null || true').includes(BASE_URL),
      hostsJson: !fs.readFileSync(join(root, 'data', 'hosts.json'), 'utf8').includes(MARKER),
      console: !output.join('\n').includes(MARKER) && !output.join('\n').includes(BASE_URL),
    };
    assert.ok(Object.values(results.secretsClean).every(Boolean), JSON.stringify(results.secretsClean));

    // 7. Remove Railyard from this host: ~/.railyard goes, ~/.pi stays.
    const piBefore = asUser('find ~/.pi -type f | sort | xargs sha256sum | sha256sum');
    info = await registry.removeRailyard(id, { confirm: true });
    results.remove = { status: info.status, code: info.code, railyard: asUser('[ -e ~/.railyard ] && echo present || echo absent'), piUnchanged: asUser('find ~/.pi -type f | sort | xargs sha256sum | sha256sum') === piBefore, relayRunning: asUser('pgrep -f "[r]ailyard-relay" >/dev/null && echo yes || echo no') };
    assert.equal(results.remove.railyard, 'absent');
    assert.equal(results.remove.piUnchanged, true);
    assert.equal(results.remove.relayRunning, 'no');

    // 8. Connect again: set up from scratch (Node.js and Pi installed again), no click needed
    // (the host key is trusted and ~/.pi still has the copied sign-in).
    const again = Date.now();
    info = await registry.connect(id);
    results.reconnect = { seconds: Math.round((Date.now() - again) / 1000), status: info.status, notes: notes(info) };
    assert.equal(info.status, 'connected');
  } finally {
    for (const name of Object.keys(original)) console[name] = original[name];
    await registry.close();
    try { asUser(`[ -f ${bashrcBackup} ] && mv ${bashrcBackup} ~/.bashrc; true`); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
  results.totalSeconds = at();
  assert.equal(hashTree(join(os.homedir(), '.ssh')), realSsh, '~/.ssh unchanged');
  assert.equal(piFiles(), realPi, '~/.pi setup files unchanged');
  results.localSshAndPiUnchanged = true;
  assert.deepEqual(results.userActions, ['Trust and connect (host key)', 'Copy (Pi setup from this computer)']);
  console.log(JSON.stringify(results, null, 2));
})().catch((error) => {
  console.error(JSON.stringify(results, null, 2));
  console.error(error);
  process.exitCode = 1;
});
