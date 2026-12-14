const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { makeHome, connectLocal, waitFor, alive, readLog } = require('../tests/relay-helpers.cjs');
const { createLogger } = require('./files.cjs');

const MODEL = 'test/test-model';

function processInfo(pid) {
  if (process.platform === 'linux') {
    // Fields after the command name: state ppid pgrp session tty_nr ...
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { session: Number(fields[3]), tty: Number(fields[4]) };
  }
  // macOS ps reports 0 as every process's session ID, so use the STAT flag "s" (session
  // leader) instead: a leader's session ID is its own PID; otherwise compare process groups.
  const [stat, pgid, tty] = execFileSync('ps', ['-o', 'stat=,pgid=,tty=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/u);
  return { session: stat.includes('s') ? pid : `group ${pgid}`, tty: tty === '??' ? 0 : tty };
}

test('connect starts the daemon fully detached, with its output in relay.log', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const connection = await connectLocal(fixture, { env: { RAILYARD_FAKE_DELAY_MS: '800', RAILYARD_FAKE_SESSION_FILES: '1' } });
  const daemon = processInfo(connection.hello.pid);
  const bridge = processInfo(connection.child.pid);
  assert.notEqual(daemon.session, bridge.session, 'the daemon has its own session ID');
  assert.equal(daemon.session, connection.hello.pid, 'the daemon leads its session');
  assert.equal(daemon.tty, 0, 'no controlling terminal');
  if (process.platform === 'linux') {
    for (const fd of ['1', '2']) assert.equal(fs.readlinkSync(`/proc/${connection.hello.pid}/fd/${fd}`), join(fixture.home, '.railyard', 'relay', 'relay.log'));
  }

  // Closing the connection mid-turn (and the bridge's whole process group) leaves the work running.
  await connection.client.request('start_session', { sessionId: 'detached', cwd: fixture.project, modelId: MODEL, thinkingLevel: 'low' });
  await connection.client.request('prompt', { sessionId: 'detached', turnId: 'turn-1', message: 'Survive the disconnect', modelId: MODEL, thinkingLevel: 'low' });
  await connection.close();
  await waitFor(() => readLog(fixture.home, 'detached').some((record) => record.event.type === 'settled'));
  assert.equal(alive(connection.hello.pid), true);
  const sessionFile = join(fixture.home, '.pi', 'agent', 'sessions', 'railyard-fake', 'detached.jsonl');
  // The messages, without the session_info entry that names the session (as Pi writes it).
  assert.deepEqual(fs.readFileSync(sessionFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.role), [
    { role: 'user', content: 'Survive the disconnect' },
    { role: 'assistant', content: 'Fake Pi completed: Survive the disconnect (turn 1)' },
  ]);
});

test('relay.log is rotated when it passes its size limit', (t) => {
  const dir = fs.mkdtempSync(join(require('node:os').tmpdir(), 'railyard-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'relay.log');
  const log = createLogger(path, 200);
  for (let index = 0; index < 10; index++) log(`lifecycle note ${index}`);
  assert.ok(fs.existsSync(`${path}.1`));
  assert.ok(fs.statSync(path).size <= 200 + 80);
  assert.ok(fs.statSync(`${path}.1`).size <= 200 + 80);
});

test('hello reports when logind would stop the relay at logout', { skip: process.platform !== 'linux' }, async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const tools = join(fixture.root, 'logind-tools');
  fs.mkdirSync(tools);
  fs.writeFileSync(join(tools, 'busctl'), '#!/bin/sh\necho "b true"\n', { mode: 0o755 });
  fs.writeFileSync(join(tools, 'loginctl'), '#!/bin/sh\necho no\n', { mode: 0o755 });
  const connection = await connectLocal(fixture, { env: { PATH: `${tools}:${process.env.PATH}` } });
  t.after(connection.close);
  assert.deepEqual(connection.hello.login, { killUserProcesses: true, linger: false });
});

test('the daemon, and Pi under it, get only an allowlisted environment', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const piLog = join(fixture.root, 'pi-env.log');
  const connection = await connectLocal(fixture, { env: {
    SSH_AUTH_SOCK: '/tmp/forwarded-agent.sock', SSH_CONNECTION: '10.0.0.1 5000 10.0.0.2 22', DISPLAY: 'localhost:10.0',
    SOME_SECRET_TOKEN: 'sk-should-not-pass', RAILYARD_FAKE_ARGS_LOG: piLog, RAILYARD_FAKE_LOG_ENV: '1',
  } });
  t.after(connection.close);
  await connection.client.request('inspect');
  const records = fs.readFileSync(piLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(records.length > 0, 'Pi ran under the daemon');
  for (const { envNames } of records) {
    for (const name of ['SSH_AUTH_SOCK', 'SSH_CONNECTION', 'DISPLAY', 'SOME_SECRET_TOKEN']) assert.ok(!envNames.includes(name), `${name} does not reach Pi`);
    for (const name of ['PATH', 'HOME']) assert.ok(envNames.includes(name), `${name} reaches Pi`);
  }
});

test('after relay.log rotates, the daemon’s stdout and stderr go to the new relay.log', async (t) => {
  const fixture = await makeHome();
  t.after(() => fixture.cleanup());
  const relayDir = join(fixture.home, '.railyard', 'relay');
  fs.mkdirSync(relayDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(fixture.home, '.railyard'), 0o700);
  const logPath = join(relayDir, 'relay.log');
  const trigger = join(fixture.root, 'write-now');
  const preload = join(fixture.root, 'output.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(trigger)})) return;
  clearInterval(timer);
  process.stdout.write('STDOUT-AFTER-ROTATION\\n');
  process.stderr.write('STDERR-AFTER-ROTATION\\n');
}, 50);
timer.unref();\n`);
  // Started as connect starts it: detached, standard streams appended to relay.log.
  const out = fs.openSync(logPath, 'a', 0o600);
  const daemon = spawn(process.execPath, ['--require', preload, fixture.script, 'daemon'], { env: fixture.env(), stdio: ['ignore', out, out], detached: true });
  fs.closeSync(out);
  fixture.track(daemon.pid);
  await waitFor(() => fs.existsSync(join(relayDir, 'relay.sock')));

  // Rotation, as any relay process does it when the log passes its limit.
  fs.renameSync(logPath, `${logPath}.1`);
  const connection = await connectLocal(fixture);
  t.after(connection.close);
  assert.equal(connection.hello.pid, daemon.pid);
  fs.writeFileSync(trigger, '');
  await waitFor(() => fs.existsSync(logPath) && /STDERR-AFTER-ROTATION/u.test(fs.readFileSync(logPath, 'utf8')), { message: 'output lands in the current relay.log' });
  assert.match(fs.readFileSync(logPath, 'utf8'), /STDOUT-AFTER-ROTATION/u);
  assert.doesNotMatch(fs.readFileSync(`${logPath}.1`, 'utf8'), /AFTER-ROTATION/u);
  assert.equal((fs.statSync(logPath).mode & 0o777), 0o600);
});
