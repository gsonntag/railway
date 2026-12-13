// Test helpers for Railyard's SSH transport: the fake ssh first on PATH, a root folder
// holding each fake host's home, and freshly built relay bundles.
const fs = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildRelay } = require('../scripts/build-relay.cjs');

async function makeSshFixture(extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'railyard-ssh-'));
  const bin = join(root, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(join(__dirname, 'fake-ssh.cjs'), join(bin, 'ssh'));
  fs.chmodSync(join(bin, 'ssh'), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RAILYARD_FAKE_SSH_ROOT: root, RAILYARD_FAKE_SSH_PI: join(__dirname, 'fake-pi.cjs'), RAILYARD_FAKE_DELAY_MS: '50', ...extraEnv };
  const relay = buildRelay();
  return {
    root, bin, env, relay,
    home: (alias) => join(root, 'hosts', alias.replace(/^[^@]*@/u, ''), 'home'),
    relayDir: (alias) => join(root, 'hosts', alias.replace(/^[^@]*@/u, ''), 'home', '.railyard', 'relay'),
    sshCalls() {
      try { return fs.readFileSync(join(root, 'ssh-args.log'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).args); } catch { return []; }
    },
    async cleanup() {
      for (const pidFile of findPidFiles(join(root, 'hosts'))) {
        try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch {}
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

function findPidFiles(dir) {
  const found = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return found; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) found.push(...findPidFiles(path));
    else if (entry.name === 'relay.pid') found.push(path);
  }
  return found;
}

module.exports = { makeSshFixture, buildRelay };
