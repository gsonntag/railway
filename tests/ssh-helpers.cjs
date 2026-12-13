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

// A stand-in for Pi's release (H3): a folder with release.json ({ version, integrity, tarball }),
// the installer's package.json and package-lock.json, and a tiny "Pi" package tarball whose
// pi runs the fake Pi reporting `version`. The lockfile points at the tarball with a file://
// URL, so npm installs it without a network. corrupt: the pinned integrity is wrong. Returns
// the file:// URL for RAILYARD_TEST_PI_DIST.
function makePiDist(dir, { version = '1.99.0', corrupt = false } = {}) {
  const work = join(dir, '.pi-work');
  const pkg = join(work, 'package');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: '@earendil-works/pi-coding-agent', version, bin: { pi: 'cli.js' }, engines: { node: '>=22.19.0' } }, null, '\t')}\n`);
  fs.copyFileSync(join(__dirname, 'fake-pi.cjs'), join(pkg, 'fake-pi.cjs'));
  fs.writeFileSync(join(pkg, 'cli.js'), "#!/usr/bin/env node\nprocess.env.RAILYARD_FAKE_VERSION = require('./package.json').version;\nrequire('./fake-pi.cjs');\n", { mode: 0o755 });
  const tarball = `pi-coding-agent-${version}.tgz`;
  execFileSync('tar', ['-czf', join(dir, tarball), '-C', work, 'package']);
  fs.rmSync(work, { recursive: true, force: true });
  const real = `sha512-${createHash('sha512').update(fs.readFileSync(join(dir, tarball))).digest('base64')}`;
  const integrity = corrupt ? `sha512-${createHash('sha512').update(real).digest('base64')}` : real;
  const root = { name: '@earendil-works/pi-coding-agent-install', version, private: true, dependencies: { '@earendil-works/pi-coding-agent': version } };
  fs.writeFileSync(join(dir, 'package.json'), `${JSON.stringify(root, null, '\t')}\n`);
  const lock = { name: root.name, version, lockfileVersion: 3, requires: true, packages: {
    '': { name: root.name, version, dependencies: root.dependencies },
    'node_modules/@earendil-works/pi-coding-agent': { version, resolved: pathToFileURL(join(dir, tarball)).href, integrity, bin: { pi: 'cli.js' } },
  } };
  fs.writeFileSync(join(dir, 'package-lock.json'), `${JSON.stringify(lock, null, '\t')}\n`);
  fs.writeFileSync(join(dir, 'release.json'), `${JSON.stringify({ version, integrity, tarball })}\n`);
  return pathToFileURL(dir).href.replace(/\/?$/u, '/');
}

async function makeSshFixture(extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'railyard-ssh-'));
  const bin = join(root, 'bin');
  fs.mkdirSync(bin);
  fs.copyFileSync(join(__dirname, 'fake-ssh.cjs'), join(bin, 'ssh'));
  fs.chmodSync(join(bin, 'ssh'), 0o755);
  // The same script answers as ssh-keyscan (H4), with the fake hosts' keys.
  fs.copyFileSync(join(__dirname, 'fake-ssh.cjs'), join(bin, 'ssh-keyscan'));
  fs.chmodSync(join(bin, 'ssh-keyscan'), 0o755);
  // H5: and as ssh-copy-id and ssh-add. ssh -G names keys/id_ed25519 as this computer's key.
  for (const program of ['ssh-copy-id', 'ssh-add']) {
    fs.copyFileSync(join(__dirname, 'fake-ssh.cjs'), join(bin, program));
    fs.chmodSync(join(bin, program), 0o755);
  }
  fs.mkdirSync(join(root, 'keys'));
  fs.writeFileSync(join(root, 'keys', 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake me@here\n');
  // Never the real nodejs.org: a host that needs Node.js gets the fixture archive.
  const nodeDist = makeNodeDist(join(root, 'node-dist'));
  // Never the real npm registry: a host that needs Pi gets the fixture package.
  const piDist = makePiDist(join(root, 'pi-dist'));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RAILYARD_FAKE_SSH_ROOT: root, RAILYARD_FAKE_SSH_PI: join(__dirname, 'fake-pi.cjs'), RAILYARD_FAKE_DELAY_MS: '50', RAILYARD_TEST_NODE_DIST: nodeDist, RAILYARD_TEST_PI_DIST: piDist, RAILYARD_PI_WAIT_MS: '200', ...extraEnv };
  const relay = buildRelay();
  return {
    root, bin, env, relay, nodeDist, piDist,
    knownHosts: join(root, 'known_hosts'),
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

module.exports = { makeSshFixture, makeNodeDist, makePiDist, buildRelay };
