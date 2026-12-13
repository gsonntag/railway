// Review fix, real-SSH check: a host key swapped by someone in the middle while the user accepts
// it is never written to known_hosts. Runs this computer's real sshd (unprivileged, on
// 127.0.0.1) twice, with host keys A and B made here, behind a TCP proxy that sends the scan's
// connections (ssh and ssh-keyscan) and the first N connections of the accept to A, and every
// later one to B. For each N, Railyard's own
// SshHost scans (the user is shown A's fingerprint) and accepts. known_hosts is a temporary
// file in a temporary ssh config; ~/.ssh is never read or written (its hash is checked).
//   node tests/real-ssh/host-key-race-check.cjs
// Passes when, for every N, known_hosts holds A's key or nothing (with the mismatch error),
// and never B's.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { join } = require('node:path');
const { SshHost } = require('../../electron/ssh-host.cjs');

const hashFile = (path) => { try { return createHash('sha256').update(fs.readFileSync(path)).digest('hex'); } catch { return 'missing'; } };
const freePort = () => new Promise((resolve) => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startSshd(dir, name) {
  const key = join(dir, `key${name}`);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const port = await freePort();
  const config = join(dir, `sshd_${name}.conf`);
  fs.writeFileSync(config, [`Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${key}`, `PidFile ${join(dir, `sshd_${name}.pid`)}`, 'UsePAM no', 'StrictModes no',
    'PasswordAuthentication no', 'KbdInteractiveAuthentication no', ''].join('\n'));
  const child = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.resume();
  for (let i = 0; i < 50; i++) {
    if (await new Promise((resolve) => { const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false)); })) break;
    await sleep(100);
  }
  return { child, port, publicKey: fs.readFileSync(`${key}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ') };
}

async function main() {
  const realKnownHosts = join(os.userInfo().homedir, '.ssh', 'known_hosts');
  const before = hashFile(realKnownHosts);
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'railyard-key-race-'));
  const a = await startSshd(dir, 'A');
  const b = await startSshd(dir, 'B');
  let connections = 0;
  let swapAfter = 0;
  const proxy = net.createServer((client) => {
    connections++;
    const upstream = net.connect(connections > swapAfter ? b.port : a.port, '127.0.0.1');
    client.pipe(upstream); upstream.pipe(client);
    client.on('error', () => {}); upstream.on('error', () => {});
  });
  const proxyPort = await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(proxy.address().port)));
  const results = [];
  try {
    for (const n of [0, 1, 2, 3, 4]) {
      const knownHosts = join(dir, `known_hosts_${n}`);
      fs.writeFileSync(knownHosts, '');
      const config = join(dir, `ssh_config_${n}`);
      fs.writeFileSync(config, ['Host racehost', '  HostName 127.0.0.1', `  Port ${proxyPort}`, '  User railyard-nobody', `  UserKnownHostsFile ${knownHosts}`,
        '  GlobalKnownHostsFile /dev/null', `  IdentityFile ${join(dir, 'no-such-key')}`, '  IdentitiesOnly yes', '  IdentityAgent none', ''].join('\n'));
      connections = 0;
      swapAfter = Infinity;
      const host = new SshHost({ id: 'race', alias: 'racehost', relay: null, configFile: config, env: { PATH: process.env.PATH, HOME: dir } });
      const scan = await host.scanHostKey();
      const shownA = scan.keys.map((key) => `${key.type} ${key.key}`);
      assert.deepEqual(shownA, [a.publicKey], `N=${n}: the user was shown A's key`);
      connections = 0;
      swapAfter = n;
      let outcome;
      try { outcome = `accepted ${(await host.acceptHostKey(scan)).fingerprint}`; } catch (error) { outcome = `refused ${error.code}`; }
      const written = fs.readFileSync(knownHosts, 'utf8').split('\n').filter(Boolean).map((line) => line.split(' ').slice(1).join(' '));
      assert.ok(!written.includes(b.publicKey), `N=${n}: B's key must never be written`);
      assert.ok(written.every((key) => key === a.publicKey), `N=${n}: only A's key`);
      if (outcome.startsWith('refused')) {
        assert.equal(outcome, 'refused host_key_mismatch', `N=${n}`);
        assert.deepEqual(written, [], `N=${n}: nothing written`);
      } else assert.deepEqual(written, [a.publicKey], `N=${n}`);
      results.push(`N=${n} (${connections} connections): ${outcome}; known_hosts: ${written.length ? 'A' : 'empty'}`);
    }
  } finally {
    proxy.close();
    a.child.kill();
    b.child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(hashFile(realKnownHosts), before, '~/.ssh/known_hosts untouched');
  for (const line of results) console.log(line);
  assert.ok(results.some((line) => line.includes('refused')), 'some swap point was refused');
  console.log('host-key-race-check: passed');
}

main().catch((error) => { console.error(error); process.exit(1); });
