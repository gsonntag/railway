// The packaged app contains only what forge.config.cjs's ignore function lets through. This
// test follows every relative require() from the main process and the preload script, adds
// the files the app reads at runtime, and fails if the allowlist would leave any of them out.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dirname, join, relative, resolve } = require('node:path');
const { test } = require('node:test');
const { packagerConfig } = require('../forge.config.cjs');

const repo = resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(join(repo, 'package.json'), 'utf8'));
// Read by path at runtime rather than through require().
// dist-relay/node-pty: the node-pty files macOS hosts get with the relay (electron/relay-pty.cjs).
const RELAY_PTY_FILES = ['lib/index.js', 'lib/interfaces.js', 'lib/types.js', 'lib/terminal.js', 'lib/unixTerminal.js', 'lib/utils.js', 'lib/eventEmitter2.js', 'package.json',
  'prebuilds/darwin-arm64/pty.node', 'prebuilds/darwin-arm64/spawn-helper', 'prebuilds/darwin-x64/pty.node', 'prebuilds/darwin-x64/spawn-helper'].map((file) => `dist-relay/node-pty/${file}`);
const RUNTIME_FILES = ['package.json', 'electron/preload.cjs', 'electron/pi-release.json', 'dist/index.html', 'dist-relay/railyard-relay.cjs', 'dist-relay/railyard-relay.json', ...RELAY_PTY_FILES];

function requiredFiles(entries) {
  const seen = new Set();
  const queue = entries.map((entry) => join(repo, entry));
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || !file.endsWith('.cjs') && !file.endsWith('.js')) continue;
    seen.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const [, target] of source.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gu)) {
      let path = resolve(dirname(file), target);
      if (!fs.existsSync(path) && fs.existsSync(`${path}.cjs`)) path = `${path}.cjs`;
      assert.ok(fs.existsSync(path), `${relative(repo, file)} requires ${target}, which does not exist`);
      queue.push(path);
    }
  }
  return [...seen].map((file) => relative(repo, file));
}

// Electron's packager calls ignore() with paths relative to the app folder, starting with "/",
// for every folder on the way down as well as the file itself.
function packaged(path) {
  const parts = path.split('/');
  return parts.every((_, index) => !packagerConfig.ignore(`/${parts.slice(0, index + 1).join('/')}`));
}

test('every file the packaged app loads is in the forge allowlist', () => {
  const files = [...new Set([...requiredFiles([packageJson.main, 'electron/preload.cjs']), ...RUNTIME_FILES])];
  for (const expected of ['electron/main.cjs', 'electron/relay-pty.cjs', 'electron/hosts.cjs', 'electron/ssh-host.cjs', 'electron/terminal-handlers.cjs', 'runner/pi-runner.cjs', 'runner/terminal.cjs', 'runner/commit-message.cjs', 'relay/client.cjs', 'relay/protocol.cjs']) {
    assert.ok(files.includes(expected), `${expected} is found by following require()`);
  }
  const missing = files.filter((file) => !packaged(file));
  assert.deepEqual(missing, [], `forge.config.cjs leaves out files the packaged app needs: ${missing.join(', ')}`);
});

// node-pty is loaded by package name, so require() following does not see it. Its runtime:
// the JavaScript the Unix side loads and the native module rebuilt for Electron.
test('node-pty ships only what it needs at runtime', () => {
  const lib = join(repo, 'node_modules', 'node-pty', 'lib');
  const loaded = new Set(['index.js']);
  const queue = ['index.js'];
  while (queue.length) {
    const source = fs.readFileSync(join(lib, queue.shift()), 'utf8');
    for (const [, target] of source.matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/gu)) {
      const file = target.endsWith('.js') ? target : `${target}.js`;
      // Windows-only modules are never loaded on macOS or Linux.
      if (file.startsWith('windows') || file.startsWith('conpty') || loaded.has(file)) continue;
      loaded.add(file);
      queue.push(file);
    }
  }
  for (const file of [...loaded].map((name) => `node_modules/node-pty/lib/${name}`).concat(['node_modules/node-pty/package.json', 'node_modules/node-pty/build/Release/pty.node', 'node_modules/node-pty/build/Release/spawn-helper'])) {
    assert.ok(packaged(file), `${file} is packaged`);
  }
  for (const file of ['node_modules/node-pty/binding.gyp', 'node_modules/node-pty/src/unix/pty.cc', 'node_modules/node-pty/lib/unixTerminal.test.js', 'node_modules/node-pty/lib/windowsTerminal.js',
    'node_modules/node-pty/prebuilds/darwin-arm64/pty.node', 'node_modules/node-pty/build/Makefile', 'node_modules/node-pty/build/Release/obj.target/pty/src/unix/pty.o', 'node_modules/node-addon-api/package.json', 'node_modules/@xterm/xterm/lib/xterm.js']) {
    assert.equal(packaged(file), false, `${file} is not packaged`);
  }
});

test('the relay\'s node-pty for macOS hosts ships exactly what the relay build lists', () => {
  const { manifest } = require('../scripts/build-relay.cjs').buildRelay().nodePty;
  assert.deepEqual(manifest.map((file) => `dist-relay/node-pty/${file.path}`).sort(), [...RELAY_PTY_FILES].sort());
  for (const file of ['dist-relay/node-pty/prebuilds/linux-arm64/pty.node', 'dist-relay/node-pty/prebuilds/win32-x64/pty.node', 'dist-relay/node-pty/lib/windowsTerminal.js',
    'dist-relay/node-pty/lib/unixTerminal.test.js', 'dist-relay/node-pty/binding.gyp', 'dist-relay/railyard-relay.cjs.sha256', 'node_modules/node-pty/prebuilds/darwin-x64/pty.node']) {
    assert.equal(packaged(file), false, `${file} is not packaged`);
  }
});

test('the allowlist still leaves out development files', () => {
  for (const file of ['electron/smoke.mjs', 'electron/hosts.test.cjs', 'relay/daemon.cjs', 'tests/fake-pi.cjs', 'src/local.tsx', 'docs/remote-hosts-plan.md', 'node_modules/electron/package.json']) {
    assert.equal(packaged(file), false, `${file} is not packaged`);
  }
});
