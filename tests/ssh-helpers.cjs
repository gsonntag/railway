// Test helpers for Railyard's SSH transport: the fake ssh first on PATH, a root folder
// holding each fake host's home, and freshly built relay bundles.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { buildRelay } = require('../scripts/build-relay.cjs');

const NODE_PLATFORMS = { linux: 'linux', darwin: 'darwin' };
const NODE_ARCHES = { x64: 'x64', arm64: 'arm64' };

// A stand-in for nodejs.org/dist (H2): a folder with SHASUMS256.txt and a tiny "Node.js"
// archive in both formats for this machine, whose bin/node prints `version` and otherwise runs
// this machine's Node.js. corrupt: the listed hashes don't match the archives. Returns the
// file:// URL for RAILYARD_TEST_NODE_DIST.
function makeNodeDist(dir, { version = 'v22.99.0', corrupt = false } = {}) {
  const name = `node-${version}-${NODE_PLATFORMS[process.platform]}-${NODE_ARCHES[process.arch]}`;
  const work = join(dir, `.${name}-work`);
  fs.mkdirSync(join(work, name, 'bin'), { recursive: true });
  fs.writeFileSync(join(work, name, 'bin', 'node'), `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(dir, { recursive: true });
  const sums = [];
  for (const [ext, flag] of [['tar.xz', '-cJf'], ['tar.gz', '-czf']]) {
    const file = join(dir, `${name}.${ext}`);
    execFileSync('tar', [flag, file, '-C', work, name]);
    const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    sums.push(`${corrupt ? createHash('sha256').update(hash).digest('hex') : hash}  ${name}.${ext}`);
  }
  fs.writeFileSync(join(dir, 'SHASUMS256.txt'), `${sums.join('\n')}\n`);
  fs.rmSync(work, { recursive: true, force: true });
  return pathToFileURL(dir).href.replace(/\/?$/u, '/');
}

async function makeSshFixture(extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'railyard-ssh-'));
  const bin = join(root, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(join(__dirname, 'fake-ssh.cjs'), join(bin, 'ssh'));
  fs.chmodSync(join(bin, 'ssh'), 0o755);
  // Never the real nodejs.org: a host that needs Node.js gets the fixture archive.
  const nodeDist = makeNodeDist(join(root, 'node-dist'));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RAILYARD_FAKE_SSH_ROOT: root, RAILYARD_FAKE_SSH_PI: join(__dirname, 'fake-pi.cjs'), RAILYARD_FAKE_DELAY_MS: '50', RAILYARD_TEST_NODE_DIST: nodeDist, ...extraEnv };
  const relay = buildRelay();
  return {
    root, bin, env, relay, nodeDist,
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

module.exports = { makeSshFixture, makeNodeDist, buildRelay };
