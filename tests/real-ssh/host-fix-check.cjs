// H4 real-SSH check: the one-click fixes through Railyard's own code (SshHost), with the real
// ssh, ssh-keyscan and ssh-keygen on this computer.
//   node tests/real-ssh/host-fix-check.cjs hostkey <host name> <ip> <identity file>
//   node tests/real-ssh/host-fix-check.cjs linger <config folder> <host> <container> <expect: enabled|refused>
// hostkey: a NEW throwaway ssh config and empty known_hosts in a temporary folder (never
// ~/.ssh, which is hashed before and after), pointing at the host, so its key is unknown.
//   1. The fingerprints shown match ssh-keygen -lf of the host's own key files (docker exec).
//   2. Declining (not accepting) leaves known_hosts byte-identical.
//   3. Accepting: Railyard adds the verified key to that known_hosts, and the host's key is then trusted.
//   4. A changed key (the temporary known_hosts edited to hold another key for the host): the
//      host key step offers only the ssh-keygen -R command; scan and accept both refuse;
//      known_hosts stays byte-identical. Running the command makes it merely unknown again.
// linger: the host's logind has KillUserProcesses=yes and linger off. enableLinger either
// enables it without sudo (expect enabled) or is refused and returns the sudo command (expect
// refused), which this script then runs as root in the container, as the user would.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { SshHost } = require('../../electron/ssh-host.cjs');
const { runSetup } = require('../../electron/host-setup.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const hashFile = (path) => { try { return createHash('sha256').update(fs.readFileSync(path)).digest('hex'); } catch { return 'missing'; } };
const step = (result, id) => result.steps.find((item) => item.id === id);

async function hostKeyCheck(name, ip, identity) {
  const realKnownHosts = join(os.homedir(), '.ssh', 'known_hosts');
  const realBefore = hashFile(realKnownHosts);
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'ry-h4-hostkey-'));
  const knownHosts = join(dir, 'known_hosts');
  fs.writeFileSync(knownHosts, '');
  const config = join(dir, 'ssh_config');
  fs.writeFileSync(config, `Host ${name}\n  HostName ${ip}\n  User railyard\n  IdentityFile ${identity}\n  IdentitiesOnly yes\n  IdentityAgent none\n  UserKnownHostsFile ${knownHosts}\n  StrictHostKeyChecking yes\n  GlobalKnownHostsFile /dev/null\n`);
  const results = { dir };
  try {
    const make = () => new SshHost({ id: 'real', alias: name, relay: buildRelay(), configFile: config });
    let checks = await runSetup(make(), { checksOnly: true });
    assert.equal(step(checks, 'host_key').code, 'host_key');
    assert.equal(step(checks, 'host_key').action.id, 'accept_host_key');

    // 1. The right fingerprints.
    const scan = await make().scanHostKey();
    const hostKeys = execFileSync('docker', ['exec', name, 'sh', '-c', 'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done'], { encoding: 'utf8' })
      .trim().split('\n').map((line) => line.split(' ')[1]).sort();
    assert.deepEqual(scan.keys.map((key) => key.fingerprint).sort(), hostKeys);
    results.shown = scan.keys.map((key) => `${key.name} ${key.fingerprint}`);

    // 2. Declining writes nothing (the registry just drops the scan; nothing else ran).
    assert.equal(fs.readFileSync(knownHosts, 'utf8'), '');

    // 3. Accept.
    const accepted = await make().acceptHostKey(scan);
    assert.ok(hostKeys.includes(accepted.fingerprint));
    const added = fs.readFileSync(knownHosts, 'utf8');
    assert.equal(added.trim().split('\n').length, 1);
    assert.equal(execFileSync('ssh-keygen', ['-lf', knownHosts], { encoding: 'utf8' }).split(' ')[1], accepted.fingerprint);
    assert.equal(await make().hostKeyState(), 'trusted');
    checks = await runSetup(make(), { checksOnly: true });
    assert.equal(step(checks, 'host_key').status, 'ok');
    results.accepted = { fingerprint: accepted.fingerprint, knownHostsLine: added.trim().split(' ').slice(0, 2).join(' ') };

    // 4. A changed key: another ED25519 key listed for the host.
    const fake = join(dir, 'other');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', fake]);
    fs.writeFileSync(knownHosts, `${ip} ${fs.readFileSync(`${fake}.pub`, 'utf8').split(' ').slice(0, 2).join(' ')}\n`);
    const changedBefore = fs.readFileSync(knownHosts);
    checks = await runSetup(make(), { checksOnly: true });
    const keyStep = step(checks, 'host_key');
    assert.equal(keyStep.code, 'host_key_changed');
    assert.match(keyStep.message, /CHANGED.*attack/su);
    assert.equal(keyStep.action.id, 'remove_host_key');
    assert.equal(keyStep.action.command, `ssh-keygen -f ${knownHosts} -R ${ip}`);
    await assert.rejects(make().scanHostKey(), (error) => error.code === 'host_key_changed');
    await assert.rejects(make().acceptHostKey(scan), (error) => error.code === 'host_key_changed');
    assert.deepEqual(fs.readFileSync(knownHosts), changedBefore, 'known_hosts untouched');
    results.changed = { message: keyStep.message, command: keyStep.action.command };
    // The user runs the command; the key is then merely unknown, and accepting works again.
    execFileSync('sh', ['-c', keyStep.action.command], { stdio: 'ignore' });
    assert.equal(await make().hostKeyState(), 'unknown');
    await make().acceptHostKey(await make().scanHostKey());
    assert.equal(await make().hostKeyState(), 'trusted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(hashFile(realKnownHosts), realBefore, '~/.ssh/known_hosts unchanged');
  return results;
}

async function lingerCheck(configDir, alias, container, expect) {
  const config = join(configDir, 'ssh_config');
  const make = () => new SshHost({ id: 'real', alias, relay: buildRelay(), configFile: config });
  let checks = await runSetup(make(), { checksOnly: true });
  assert.equal(step(checks, 'linger').code, 'linger');
  assert.equal(step(checks, 'linger').action.id, 'enable_linger');
  const result = await make().enableLinger();
  if (expect === 'enabled') {
    assert.deepEqual(result, { enabled: true });
  } else {
    assert.deepEqual(result, { enabled: false, command: 'sudo loginctl enable-linger railyard' });
    // The user runs it with sudo; here, as root in the throwaway container.
    execFileSync('docker', ['exec', container, ...result.command.replace(/^sudo /u, '').split(' ')]);
  }
  checks = await runSetup(make(), { checksOnly: true });
  assert.equal(step(checks, 'linger').status, 'ok');
  return { result, linger: execFileSync('docker', ['exec', container, 'loginctl', 'show-user', 'railyard', '--property=Linger', '--value'], { encoding: 'utf8' }).trim() };
}

(async () => {
  const [mode, ...args] = process.argv.slice(2);
  const results = mode === 'hostkey' ? await hostKeyCheck(...args) : await lingerCheck(...args);
  console.log(JSON.stringify(results, null, 2));
})().catch((error) => { console.error(error); process.exit(1); });
