// "Let AI write it" (runner/commit-message.cjs): the prompt and its 64 KiB cap, cleaning the
// reply, and one Pi call with the fake Pi over a temporary repository. Pi gets a temporary
// PI_CODING_AGENT_DIR and HOME, so the real ~/.pi is never read or written.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { writeCommitMessage, buildPrompt, cleanMessage, trimSubject, pickThinkingLevel, COMMIT_ARGS, INSTRUCTION, DIFF_LIMIT } = require('./commit-message.cjs');

const MODEL = 'test/test-model';

function setup(t, extraEnv = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'railyard-commit-message-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const agentDir = join(root, 'agent');
  fs.mkdirSync(home);
  fs.mkdirSync(agentDir);
  const globalConfig = join(root, 'gitconfig');
  fs.writeFileSync(globalConfig, '[user]\n\tname = Test User\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  const gitEnv = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig, LANG: 'C.UTF-8' };
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const work = join(root, 'work');
  fs.mkdirSync(work);
  run(work, 'init', '-q');
  fs.writeFileSync(join(work, 'a.txt'), 'one\n');
  run(work, 'add', '-A');
  run(work, 'commit', '-q', '-m', 'Initial commit');
  const pi = join(root, 'pi');
  fs.copyFileSync(join(__dirname, '..', 'tests', 'fake-pi.cjs'), pi);
  fs.chmodSync(pi, 0o755);
  const log = join(root, 'pi.log');
  const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, RAILYARD_FAKE_ARGS_LOG: log, RAILYARD_FAKE_LOG_REQUESTS: '1', ...extraEnv };
  const records = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { root, home, agentDir, work, pi, env, run, records, gitOptions: { env: gitEnv } };
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test('the prompt lists the files and carries the diff, cut at 64 KiB with a note', () => {
  const file = (path, lines, extra = {}) => ({ status: 'modified', path, oldPath: null, additions: lines.length, deletions: 0, binary: false, truncated: false, omitted: false,
    hunks: [{ header: `@@ -1,0 +1,${lines.length} @@`, lines: lines.map((text) => ({ type: 'add', text })) }], ...extra });
  const small = buildPrompt({ files: [file('src/app.ts', ['const x = 1;']), { ...file('logo.png', []), status: 'added', binary: true, hunks: [] }, { ...file('new.md', ['# hi']), status: 'renamed', oldPath: 'old.md' }], notes: [] });
  assert.equal(small.truncated, false);
  assert.ok(small.prompt.startsWith(INSTRUCTION));
  assert.match(small.prompt, /^Changed files \(3\):$/mu);
  assert.match(small.prompt, /^- modified: src\/app\.ts \(\+1 -0\)$/mu);
  assert.match(small.prompt, /^- new file: logo\.png \(binary\)$/mu);
  assert.match(small.prompt, /^- renamed: old\.md -> new\.md/mu);
  assert.match(small.prompt, /^diff --git a\/src\/app\.ts b\/src\/app\.ts\n@@ -1,0 \+1,1 @@\n\+const x = 1;$/mu);
  assert.match(small.prompt, /^Binary file, not shown$/mu);
  assert.doesNotMatch(small.prompt, /64 KiB/u);

  // 3,000 lines of 40 bytes: about 120 KiB of diff.
  const big = buildPrompt({ files: [file('big.txt', Array.from({ length: 3000 }, (_, index) => `line ${String(index).padStart(5, '0')} ${'x'.repeat(28)}`)), file('last.txt', ['tail'])], notes: [] });
  assert.equal(big.truncated, true);
  assert.match(big.prompt, /^Note: The diff below was cut at 64 KiB/mu);
  assert.match(big.prompt, /^- modified: last\.txt/mu, 'the file list still names every file');
  const diffText = big.prompt.slice(big.prompt.indexOf('<diff>\n') + 7, big.prompt.lastIndexOf('\n</diff>'));
  assert.ok(Buffer.byteLength(diffText) <= DIFF_LIMIT, 'the diff part fits in 64 KiB');
  assert.ok(Buffer.byteLength(diffText) > DIFF_LIMIT - 100, 'and fills it');
  assert.doesNotMatch(diffText, /tail/u);
});

test('replies are cleaned: fences, quotes and labels go, the subject is at most 72 characters', () => {
  assert.equal(cleanMessage('```\nfeat: add x\n\nBody text.\n```'), 'feat: add x\n\nBody text.');
  assert.equal(cleanMessage('Here you go:\n```text\nfix(api): handle nulls\n```\nHope it helps!'), 'fix(api): handle nulls');
  assert.equal(cleanMessage('Commit message: "docs: update readme"'), 'docs: update readme');
  assert.equal(cleanMessage('**Commit message:**\n\nchore: bump deps'), 'chore: bump deps');
  assert.equal(cleanMessage("'refactor: split module'"), 'refactor: split module');
  assert.equal(cleanMessage('feat: subject\nbody right after\r\n\r\n\r\n\r\nmore'), 'feat: subject\n\nbody right after\n\nmore');
  assert.equal(cleanMessage('   \n```\n```'), '');
  assert.equal(cleanMessage(''), '');
  const long = `feat: ${'word '.repeat(30)}`;
  const cleaned = cleanMessage(`${long}\n\nBody.`);
  const [subject, blank, body] = cleaned.split('\n');
  assert.ok(subject.length <= 72 && subject.length > 60, subject);
  assert.equal(blank, '');
  assert.equal(body, 'Body.');
  assert.equal(trimSubject('x'.repeat(100)).length, 72);
  assert.equal(trimSubject('short'), 'short');
  assert.equal([...trimSubject(`feat: ${'é'.repeat(100)}`)].length, 72);
  assert.equal(pickThinkingLevel(['off', 'minimal', 'low', 'high']), 'low');
  assert.equal(pickThinkingLevel(['off', 'minimal', 'high']), 'minimal');
  assert.equal(pickThinkingLevel(['high']), null);
});

test('one Pi call, no session and no tools, with the model, low thinking and the diff on stdin', async (t) => {
  const { agentDir, work, pi, env, records, gitOptions } = setup(t);
  fs.writeFileSync(join(work, 'a.txt'), 'one\nsecret-marker-changed\n');
  fs.writeFileSync(join(work, 'untracked.txt'), 'secret-marker-untracked\n');
  // A private temp folder, so other test files running at the same time can't add or remove
  // their own railyard-commit-* folders in between.
  const privateTmp = fs.mkdtempSync(join(tmpdir(), 'railyard-commit-tmp-'));
  const savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = privateTmp;
  t.after(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
    fs.rmSync(privateTmp, { recursive: true, force: true });
  });
  const message = await writeCommitMessage({ cwd: work, executable: pi, env, modelId: MODEL, gitOptions });
  assert.equal(message, 'feat: update the project files\n\nWritten by the fake Pi from 2 changed files.', 'untracked files count');

  const logged = records();
  const started = logged.filter((record) => Array.isArray(record.args));
  assert.equal(started.length, 1, 'Pi ran once');
  assert.deepEqual(started[0].args, COMMIT_ARGS);
  for (const flag of ['--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-context-files']) assert.ok(started[0].args.includes(flag), flag);
  assert.ok(!started[0].args.includes('--session-id') && !started[0].args.includes('--tools'));
  assert.doesNotMatch(JSON.stringify(started[0].args), /secret-marker|a\.txt|untracked/u, 'no diff in argv');
  assert.notEqual(started[0].cwd, work, 'Pi does not run in the project');
  assert.match(started[0].cwd, /railyard-commit-/u);
  assert.equal(fs.existsSync(started[0].cwd), false, 'its private folder is removed');
  const requests = logged.filter((record) => record.request).map((record) => record.request);
  assert.deepEqual(requests, [
    { type: 'set_model', provider: 'test', modelId: 'test-model' },
    { type: 'get_available_thinking_levels' },
    { type: 'set_thinking_level', level: 'low' },
    { type: 'prompt' },
  ]);
  assert.equal(logged.find((record) => record.commitPrompt)?.commitPrompt.cut, false);
  assert.equal(fs.existsSync(join(agentDir, 'sessions')), false, 'no Pi session file');
  assert.deepEqual(fs.readdirSync(privateTmp), [], 'its temporary folder is removed');
  assert.equal(alive(started[0].pid), false, 'Pi has exited');
});

test('the fake Pi would save a session without --no-session, so the check above means something', async (t) => {
  const { agentDir, work, pi, env } = setup(t);
  fs.writeFileSync(join(work, 'a.txt'), 'two\n');
  const { spawn } = require('node:child_process');
  const child = spawn(pi, ['--mode', 'rpc', '--no-tools'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.write(`${JSON.stringify({ id: '1', type: 'prompt', message: `${INSTRUCTION}\nChanged files (1):` })}\n`);
  await new Promise((resolve) => child.stdout.on('data', (chunk) => { if (String(chunk).includes('agent_settled')) resolve(); }));
  child.kill();
  assert.equal(fs.readdirSync(join(agentDir, 'sessions')).length, 1);
});

test('a large diff reaches Pi cut at 64 KiB with the note', async (t) => {
  const { work, pi, env, records, gitOptions } = setup(t);
  fs.writeFileSync(join(work, 'big.txt'), Array.from({ length: 4000 }, (_, index) => `big line ${index} ${'y'.repeat(30)}`).join('\n'));
  await writeCommitMessage({ cwd: work, executable: pi, env, modelId: MODEL, gitOptions });
  const prompt = records().find((record) => record.commitPrompt).commitPrompt;
  assert.equal(prompt.cut, true);
  assert.ok(prompt.bytes < DIFF_LIMIT + 4096, `prompt is ${prompt.bytes} bytes`);
});

test('cancel kills the Pi process', async (t) => {
  const { work, pi, env, gitOptions } = setup(t, { RAILYARD_FAKE_COMMIT_DELAY_MS: '30000' });
  fs.writeFileSync(join(work, 'a.txt'), 'changed\n');
  const controller = new AbortController();
  let pid;
  const started = Date.now();
  const pending = writeCommitMessage({ cwd: work, executable: pi, env, modelId: MODEL, gitOptions, signal: controller.signal, onSpawn: (value) => { pid = value; } });
  while (!pid && Date.now() - started < 5000) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(pid && alive(pid), 'Pi is running');
  await new Promise((resolve) => setTimeout(resolve, 200));
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'cancelled');
  assert.ok(Date.now() - started < 5000, 'without waiting for the reply');
  assert.equal(alive(pid), false, 'the Pi process is gone');
});

test('a cancel that lands while Pi is being started still stops it at once', async (t) => {
  const { work, pi, env, gitOptions } = setup(t, { RAILYARD_FAKE_COMMIT_DELAY_MS: '30000' });
  fs.writeFileSync(join(work, 'a.txt'), 'changed\n');
  const controller = new AbortController();
  // The cancel arrives while the call makes Pi's empty working folder, before Pi starts.
  const promises = require('node:fs/promises');
  const original = promises.mkdtemp;
  promises.mkdtemp = async (...args) => {
    if (String(args[0]).includes('railyard-commit-')) controller.abort();
    return original(...args);
  };
  const modulePath = require.resolve('./commit-message.cjs');
  delete require.cache[modulePath];
  const fresh = require('./commit-message.cjs');
  promises.mkdtemp = original;
  t.after(() => { delete require.cache[modulePath]; });
  let pid;
  const started = Date.now();
  await assert.rejects(fresh.writeCommitMessage({ cwd: work, executable: pi, env, modelId: MODEL, gitOptions, signal: controller.signal, timeoutMs: 20_000, onSpawn: (value) => { pid = value; } }),
    (error) => error.code === 'cancelled');
  assert.ok(Date.now() - started < 5000, `cancelled without waiting for Pi (${Date.now() - started} ms)`);
  assert.ok(!pid || !alive(pid), 'no Pi process is left');
});

test('failures: a provider error, an empty reply, a timeout, nothing to describe, a missing Pi', async (t) => {
  const { work, pi, env, gitOptions } = setup(t);
  await assert.rejects(writeCommitMessage({ cwd: work, executable: pi, env, modelId: MODEL, gitOptions }), (error) => error.code === 'nothing_to_describe');
  fs.writeFileSync(join(work, 'a.txt'), 'changed\n');
  await assert.rejects(writeCommitMessage({ cwd: work, executable: pi, env: { ...env, RAILYARD_FAKE_COMMIT_FAIL: '1' }, modelId: MODEL, gitOptions }), (error) => error.code === 'pi_failed' && /sign-in/u.test(error.message));
  await assert.rejects(writeCommitMessage({ cwd: work, executable: pi, env: { ...env, RAILYARD_FAKE_COMMIT_MESSAGE: '```\n```' }, modelId: MODEL, gitOptions }), (error) => error.code === 'empty_reply');
  await assert.rejects(writeCommitMessage({ cwd: work, executable: pi, env: { ...env, RAILYARD_FAKE_COMMIT_DELAY_MS: '30000' }, modelId: MODEL, gitOptions, timeoutMs: 300 }), (error) => error.code === 'timeout');
  await assert.rejects(writeCommitMessage({ cwd: work, executable: null, env, modelId: MODEL, gitOptions }), (error) => error.code === 'pi_missing');
  await assert.rejects(writeCommitMessage({ cwd: work, executable: pi, env, modelId: 'no-slash', gitOptions }), (error) => error.code === 'invalid_model');
});
