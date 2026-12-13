// scripts/fix-spawn-helper.cjs: after npm installs node-pty, its prebuilt spawn-helper must be
// executable (node-pty 1.1.0's package has it 0644).
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const SCRIPT = join(__dirname, 'fix-spawn-helper.cjs');
const tempRoot = (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'railyard-spawn-helper-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const mode = (file) => fs.statSync(file).mode & 0o777;

test('every prebuilt spawn-helper becomes 0755; other files are left alone', (t) => {
  const root = tempRoot(t);
  const prebuilds = join(root, 'node_modules', 'node-pty', 'prebuilds');
  for (const platform of ['darwin-arm64', 'darwin-x64']) {
    fs.mkdirSync(join(prebuilds, platform), { recursive: true });
    fs.writeFileSync(join(prebuilds, platform, 'spawn-helper'), 'binary', { mode: 0o644 });
    fs.writeFileSync(join(prebuilds, platform, 'pty.node'), 'binary', { mode: 0o644 });
  }
  fs.mkdirSync(join(prebuilds, 'win32-x64'));
  fs.writeFileSync(join(prebuilds, 'win32-x64', 'conpty.node'), 'binary', { mode: 0o644 });
  execFileSync(process.execPath, [SCRIPT, root], { stdio: 'pipe' });
  for (const platform of ['darwin-arm64', 'darwin-x64']) {
    assert.equal(mode(join(prebuilds, platform, 'spawn-helper')), 0o755, platform);
    assert.equal(mode(join(prebuilds, platform, 'pty.node')), 0o644, `${platform}: only spawn-helper changes`);
  }
  assert.equal(mode(join(prebuilds, 'win32-x64', 'conpty.node')), 0o644);
  // Running it again changes nothing and still succeeds.
  execFileSync(process.execPath, [SCRIPT, root], { stdio: 'pipe' });
  assert.equal(mode(join(prebuilds, 'darwin-arm64', 'spawn-helper')), 0o755);
});

test('no node-pty, or no prebuilds, is not an error', (t) => {
  const root = tempRoot(t);
  execFileSync(process.execPath, [SCRIPT, root], { stdio: 'pipe' });
  fs.mkdirSync(join(root, 'node_modules', 'node-pty'), { recursive: true });
  execFileSync(process.execPath, [SCRIPT, root], { stdio: 'pipe' });
  fs.mkdirSync(join(root, 'node_modules', 'node-pty', 'prebuilds', 'linux-arm64'), { recursive: true });
  execFileSync(process.execPath, [SCRIPT, root], { stdio: 'pipe' });
});
