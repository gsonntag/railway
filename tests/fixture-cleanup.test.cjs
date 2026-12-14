// A fake-ssh fixture leaves nothing running: not the fake host's relay daemon, not a terminal's
// `script` and shell, even when the test using it fails part-way.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { processesUnder } = require('./ssh-helpers.cjs');

const CHILD = join(__dirname, 'fixtures', 'leaky-terminal-child.cjs');
// A nested `node --test` with NODE_TEST_CONTEXT set reports to this runner instead of running.
const withoutTestContext = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'NODE_TEST_CONTEXT'));

const MODES = { fails: 'fails', 'close-throws': 'fails and an earlier cleanup step throws', killed: 'is killed', 'group-term': 'is stopped with its process group (as `timeout` does)' };
for (const [mode, what] of Object.entries(MODES)) {
  test(`nothing a fake-ssh fixture started keeps running when its test ${what}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'railyard-leak-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const out = join(dir, 'root');
    // In its own process group, so a child that signals its group never reaches this runner.
    const run = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['--test', CHILD], { env: { ...withoutTestContext(process.env), RAILYARD_LEAK_ROOT_OUT: out, RAILYARD_LEAK_MODE: mode }, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 60_000);
      child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout }); });
    });
    assert.notEqual(run.status, 0, 'the child test fails on purpose');
    if (mode === 'fails' || mode === 'close-throws') assert.match(run.stdout, /deliberate failure with a terminal open/u);
    const root = fs.readFileSync(out, 'utf8');
    // Give anything that is going away a moment, then nothing of the fixture may remain.
    let left = [];
    for (let i = 0; i < 100; i += 1) {
      left = processesUnder(root);
      if (!left.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const pid of left) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    assert.deepEqual(left, [], `processes of ${root} still running`);
  });
}
