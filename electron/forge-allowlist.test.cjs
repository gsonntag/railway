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
const RUNTIME_FILES = ['package.json', 'electron/preload.cjs', 'dist/index.html', 'dist-relay/railyard-relay.cjs', 'dist-relay/railyard-relay.json'];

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
  for (const expected of ['electron/main.cjs', 'electron/hosts.cjs', 'electron/ssh-host.cjs', 'runner/pi-runner.cjs', 'relay/client.cjs', 'relay/protocol.cjs']) {
    assert.ok(files.includes(expected), `${expected} is found by following require()`);
  }
  const missing = files.filter((file) => !packaged(file));
  assert.deepEqual(missing, [], `forge.config.cjs leaves out files the packaged app needs: ${missing.join(', ')}`);
});

test('the allowlist still leaves out development files', () => {
  for (const file of ['electron/smoke.mjs', 'electron/hosts.test.cjs', 'relay/daemon.cjs', 'tests/fake-pi.cjs', 'src/local.tsx', 'docs/remote-hosts-plan.md', 'node_modules/electron/package.json']) {
    assert.equal(packaged(file), false, `${file} is not packaged`);
  }
});
