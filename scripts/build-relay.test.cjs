// The relay build: node-pty for macOS hosts is copied next to the relay (dist-relay/node-pty),
// listed with SHA-256s in railyard-relay.json, and covered by the relay's version.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { buildRelay, writeRelay } = require('./build-relay.cjs');
const { readNodePty, PACK_FORMAT } = require('../electron/relay-pty.cjs');

const repo = join(__dirname, '..');
const nodePtyDir = join(repo, 'node_modules', 'node-pty');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// Railyard's minimum Node.js is 22.13 (package.json engines), which supports N-API 9.
const MIN_NODE_NAPI = 9;

const EXPECTED = [
  'lib/eventEmitter2.js', 'lib/index.js', 'lib/interfaces.js', 'lib/terminal.js', 'lib/types.js', 'lib/unixTerminal.js', 'lib/utils.js', 'package.json',
  'prebuilds/darwin-arm64/pty.node', 'prebuilds/darwin-arm64/spawn-helper', 'prebuilds/darwin-x64/pty.node', 'prebuilds/darwin-x64/spawn-helper',
];

test('the relay carries node-pty for macOS hosts: exactly its runtime files and both macOS prebuilds, with their SHA-256s', () => {
  const { nodePty } = buildRelay();
  assert.deepEqual(nodePty.manifest.map((file) => file.path).sort(), EXPECTED);
  for (const file of nodePty.manifest) {
    const source = fs.readFileSync(join(nodePtyDir, file.path));
    assert.equal(file.sha256, sha256(source), file.path);
    assert.equal(file.size, source.length, file.path);
    // spawn-helper is run by node-pty, whatever mode npm left it with.
    assert.equal(file.mode, file.path.endsWith('/spawn-helper') ? 0o755 : 0o644, file.path);
  }
  // The pack: one header line naming the files, then their bytes in that order.
  const end = nodePty.pack.indexOf(10);
  const header = JSON.parse(nodePty.pack.subarray(0, end).toString('utf8'));
  assert.equal(header.format, PACK_FORMAT);
  assert.deepEqual(header.files, nodePty.manifest);
  assert.equal(nodePty.pack.length, end + 1 + nodePty.manifest.reduce((sum, file) => sum + file.size, 0));
  assert.equal(nodePty.sha256, sha256(nodePty.pack));
});

test('the node-pty JavaScript shipped is everything lib/index.js loads on macOS', () => {
  const shipped = new Set(buildRelay().nodePty.manifest.map((file) => file.path));
  const queue = ['index.js'];
  const seen = new Set(queue);
  while (queue.length) {
    const name = queue.shift();
    assert.ok(shipped.has(`lib/${name}`), `lib/${name} is shipped`);
    const source = fs.readFileSync(join(nodePtyDir, 'lib', name), 'utf8');
    for (const [, target] of source.matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/gu)) {
      const file = target.endsWith('.js') ? target : `${target}.js`;
      if (file.startsWith('windows') || file.startsWith('conpty') || seen.has(file)) continue;
      seen.add(file);
      queue.push(file);
    }
  }
  assert.equal(JSON.parse(fs.readFileSync(join(nodePtyDir, 'package.json'), 'utf8')).main, './lib/index.js');
});

// Reads the N-API version a Mach-O pty.node was built for: the value its
// node_api_module_get_api_version_v1 returns (a constant, "mov w0, #n" or "mov eax, n").
function machoNapiVersion(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.readUInt32LE(0), 0xfeedfacf, `${file} is a 64-bit Mach-O file`);
  const cpu = b.readUInt32LE(4);
  let offset = 32;
  let symtab;
  const segments = [];
  for (let i = 0; i < b.readUInt32LE(16); i++) {
    const cmd = b.readUInt32LE(offset);
    if (cmd === 0x2) symtab = { symoff: b.readUInt32LE(offset + 8), nsyms: b.readUInt32LE(offset + 12), stroff: b.readUInt32LE(offset + 16) };
    if (cmd === 0x19) segments.push({ vmaddr: Number(b.readBigUInt64LE(offset + 24)), vmsize: Number(b.readBigUInt64LE(offset + 32)), fileoff: Number(b.readBigUInt64LE(offset + 40)) });
    offset += b.readUInt32LE(offset + 4);
  }
  for (let i = 0; i < symtab.nsyms; i++) {
    const entry = symtab.symoff + i * 16;
    const start = symtab.stroff + b.readUInt32LE(entry);
    if (b.toString('latin1', start, b.indexOf(0, start)) !== '_node_api_module_get_api_version_v1') continue;
    const address = Number(b.readBigUInt64LE(entry + 8));
    const segment = segments.find((s) => address >= s.vmaddr && address < s.vmaddr + s.vmsize);
    const code = b.subarray(address - segment.vmaddr + segment.fileoff, address - segment.vmaddr + segment.fileoff + 16);
    if (cpu === 0x0100000c) {
      const instruction = code.readUInt32LE(0);
      assert.equal(instruction & 0xffe0001f, 0x52800000, 'arm64: mov w0, #imm');
      return (instruction >> 5) & 0xffff;
    }
    assert.equal(cpu, 0x01000007, 'x86_64');
    const mov = code.indexOf(0xb8);
    assert.ok(mov >= 0 && mov < 8, 'x86_64: mov eax, imm32');
    return code.readUInt32LE(mov + 1);
  }
  throw new Error(`${file} has no node_api_module_get_api_version_v1`);
}

test('the macOS prebuilds need no newer N-API than Railyard\'s minimum Node.js (22.13) has', () => {
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    const file = join(nodePtyDir, 'prebuilds', arch, 'pty.node');
    const version = machoNapiVersion(file);
    assert.equal(version, 8, `${arch}: node-pty 1.1.0 is built for N-API 8`);
    assert.ok(version <= MIN_NODE_NAPI, `${arch} needs N-API ${version}`);
    // Pure N-API: no V8 or libnode C++ symbols, so it doesn't depend on the Node.js version.
    assert.doesNotMatch(fs.readFileSync(file).toString('latin1'), /__ZN2v8|__ZN4node/u, `${arch} uses N-API only`);
  }
});

test('writeRelay copies node-pty next to the relay with a manifest, and the version covers node-pty', () => {
  const out = fs.mkdtempSync(join(tmpdir(), 'railyard-build-'));
  try {
    const built = writeRelay(out);
    const meta = JSON.parse(fs.readFileSync(join(out, 'railyard-relay.json'), 'utf8'));
    assert.equal(meta.version, built.version);
    assert.equal(meta.nodePty.sha256, built.nodePty.sha256);
    assert.deepEqual(meta.nodePty.files, built.nodePty.manifest);
    for (const file of meta.nodePty.files) {
      const path = join(out, 'node-pty', file.path);
      assert.equal(sha256(fs.readFileSync(path)), file.sha256, file.path);
      assert.equal(fs.statSync(path).mode & 0o777, file.mode, file.path);
    }
    // What the app reads back is the same pack, and a changed file is noticed.
    const read = readNodePty(join(out, 'node-pty'), meta.nodePty);
    assert.equal(read.sha256, built.nodePty.sha256);
    assert.ok(read.pack.equals(built.nodePty.pack));
    fs.appendFileSync(join(out, 'node-pty', 'lib', 'index.js'), '\n// changed\n');
    assert.equal(readNodePty(join(out, 'node-pty'), meta.nodePty), null);
    assert.equal(readNodePty(join(out, 'node-pty'), undefined), null, 'an older build without node-pty');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  // Another node-pty pack gives another relay version, so a host is updated when it changes.
  const linux = join(nodePtyDir, 'build', 'Release');
  if (fs.existsSync(join(linux, 'pty.node'))) {
    assert.notEqual(buildRelay({ extraPrebuilds: { 'linux-x64': linux } }).version, buildRelay().version);
  }
  assert.equal(buildRelay().version, buildRelay().version, 'the build is reproducible');
});
