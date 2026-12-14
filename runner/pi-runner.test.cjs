const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { chmod, mkdtemp, readFile, rm, writeFile, mkdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

// Runs in a separate plain Node process. Any attempt to load Electron fails loudly.
const script = `
const Module = require('node:module');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron' || request.startsWith('electron/')) throw new Error('runner/ loaded Electron');
  return load.call(this, request, ...rest);
};
const { PiRunner } = require(${JSON.stringify(join(__dirname, 'pi-runner.cjs'))});
const events = [];
const runner = new PiRunner({ executablePath: process.argv[1], emit: (event) => events.push(event) });
(async () => {
  const runtime = await runner.inspect();
  await runner.startSession({ sessionId: 'plain-node-session', cwd: process.argv[2], modelId: 'test/test-model', thinkingLevel: 'low' });
  const result = await runner.prompt({ sessionId: 'plain-node-session', turnId: 'turn-1', message: 'Hello from plain Node', modelId: 'test/test-model', thinkingLevel: 'low' });
  const started = Date.now();
  while (!events.some((event) => event.type === 'settled') && Date.now() - started < 5000) await new Promise((r) => setTimeout(r, 10));
  await runner.close();
  process.stdout.write(JSON.stringify({ electron: typeof process.versions.electron, runtime, result, events }));
})().catch((error) => { console.error(error); process.exit(1); });
`;

test('runner/ loads in plain Node without Electron and drives a fake Pi session to settlement', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'railyard-runner-plain-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pi = join(root, 'pi');
  const project = join(root, 'project');
  await mkdir(project);
  await writeFile(pi, await readFile(join(__dirname, '..', 'tests', 'fake-pi.cjs')));
  await chmod(pi, 0o755);
  const { stdout } = await execFileAsync(process.execPath, ['-e', script, pi, project], { env: { ...process.env, RAILYARD_FAKE_DELAY_MS: '20' } });
  const output = JSON.parse(stdout);
  assert.equal(output.electron, 'undefined');
  assert.equal(output.runtime.status, 'ready');
  assert.deepEqual(output.result, { accepted: true });
  assert.deepEqual(output.events.map((event) => event.type), ['activity', 'text', 'settled']);
  assert.equal(output.events[1].text, 'Fake Pi completed: Hello from plain Node (turn 1)');
  assert.deepEqual(output.events[2], { type: 'settled', sessionId: 'plain-node-session', turnId: 'turn-1', aborted: false, failed: false });
  assert.equal(await readFile(join(project, 'fake-pi.txt'), 'utf8'), 'Hello from plain Node\n');
});

test('H0: a turn Pi fails carries Pi\'s own error, cleaned and cut to 500 characters', async (t) => {
  const { cleanErrorMessage, MAX_ERROR_MESSAGE } = require('../relay/protocol.cjs');
  const { PiRunner } = require('./pi-runner.cjs');
  const root = await mkdtemp(join(tmpdir(), 'railyard-runner-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pi = join(root, 'pi');
  const project = join(root, 'project');
  await mkdir(project);
  await writeFile(pi, await readFile(join(__dirname, '..', 'tests', 'fake-pi.cjs')));
  await chmod(pi, 0o755);
  const run = async (message, env = {}) => {
    const events = [];
    const runner = new PiRunner({ executablePath: pi, env: { ...process.env, RAILYARD_FAKE_DELAY_MS: '20', ...env }, emit: (event) => events.push(event) });
    t.after(() => runner.close());
    await runner.inspect();
    await runner.startSession({ sessionId: 'error-session', cwd: project, modelId: 'test/test-model', thinkingLevel: 'low' });
    await runner.prompt({ sessionId: 'error-session', turnId: 'turn-1', message, modelId: 'test/test-model', thinkingLevel: 'low' });
    const started = Date.now();
    while (!events.some((event) => event.type === 'settled') && Date.now() - started < 5000) await new Promise((r) => setTimeout(r, 10));
    await runner.close();
    return events.find((event) => event.type === 'settled');
  };

  // Pi 1.9.1's message_end for a provider error: { role: 'assistant', stopReason: 'error', errorMessage }.
  assert.deepEqual(await run('simulate provider error'), {
    type: 'settled', sessionId: 'error-session', turnId: 'turn-1', aborted: false, failed: true,
    errorMessage: 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.',
  });
  // Control characters, colour codes and bidirectional overrides go; long text is cut.
  const hostile = `\u001b[31mBad\u001b[0m\nrequest:\t‮evil\u0007 ${'x'.repeat(1000)}`;
  const settled = await run('simulate provider error', { RAILYARD_FAKE_ERROR_MESSAGE: hostile });
  assert.equal(settled.failed, true);
  assert.equal(settled.errorMessage.length, MAX_ERROR_MESSAGE);
  assert.ok(settled.errorMessage.startsWith('Bad request: evil xxx'));
  assert.ok(settled.errorMessage.endsWith('…'));
  assert.doesNotMatch(settled.errorMessage, /[\u0000-\u001f\u007f-\u009f‮]/u);
  // A failure without a message, or one that cleans to nothing, has no errorMessage field.
  assert.deepEqual(await run('simulate failure'), { type: 'settled', sessionId: 'error-session', turnId: 'turn-1', aborted: false, failed: true });
  assert.equal('errorMessage' in await run('simulate provider error', { RAILYARD_FAKE_ERROR_MESSAGE: ' \n\t ' }), false);

  assert.equal(cleanErrorMessage(42), undefined);
  assert.equal(cleanErrorMessage('  fine  '), 'fine');
  // Never cut inside an emoji.
  const emoji = cleanErrorMessage(`${'a'.repeat(498)}😀${'b'.repeat(10)}`);
  assert.ok(emoji.length <= MAX_ERROR_MESSAGE && !/[\ud800-\udbff]…$/u.test(emoji));
});
