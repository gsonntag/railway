// Terminal service tests: real login shells in real PTYs (node-pty), in temporary folders
// with a temporary HOME, plus a fake backend for the flow-control rules.
const assert = require('node:assert/strict');
const { mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { TerminalService, scriptBackend, terminalProcesses, loginShell, shellEnvironment, HIGH_WATER, LOW_WATER } = require('./terminal.cjs');
const { relayTerminalBackend } = require('../relay/terminals.cjs');

const BASH = '/bin/bash';

function fixture(t, backend) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'railyard-terminal-')));
  const home = join(root, 'home');
  require('node:fs').mkdirSync(home);
  // A quiet, predictable prompt; history off so nothing typed lands in HOME.
  // set +H: bash 3.2 (macOS) history-expands the "!" in `echo $!`.
  writeFileSync(join(home, '.bash_profile'), "PS1='$ '\nunset HISTFILE\nset +H\n");
  const output = new Map();
  const exits = new Map();
  const waiters = new Set();
  const service = new TerminalService({
    ...(backend ? { backend } : {}),
    env: { PATH: process.env.PATH, HOME: home, SHELL: BASH, LANG: 'C.UTF-8' },
    emit: (owner, event) => {
      if (event.type === 'data') {
        output.set(event.terminalId, (output.get(event.terminalId) ?? '') + event.data);
        service.ack(owner, event.terminalId, event.data.length);
      } else if (event.type === 'exit') exits.set(event.terminalId, event);
      for (const check of waiters) check();
    },
  });
  t.after(async () => {
    await service.closeAll();
    rmSync(root, { recursive: true, force: true });
  });
  const waitFor = (predicate, what, timeout = 10_000) => new Promise((resolve, reject) => {
    const check = () => {
      const value = predicate();
      if (value) { waiters.delete(check); clearTimeout(timer); resolve(value); }
    };
    const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`Timed out waiting for ${what}`)); }, timeout);
    waiters.add(check);
    check();
  });
  // Runs a command and resolves with the lines it printed between two markers.
  let counter = 0;
  const run = async (owner, id, command) => {
    const mark = `M${++counter}X`;
    const start = (output.get(id) ?? '').length;
    // The quotes keep the typed command (echoed back) from matching the markers.
    service.write(owner, id, `echo "${mark}"-start; ${command}; echo "${mark}"-end\r`);
    const text = await waitFor(() => {
      const seen = (output.get(id) ?? '').slice(start);
      const match = seen.match(new RegExp(`${mark}-start\\r\\n([\\s\\S]*?)${mark}-end\\r\\n`));
      return match ? [match[1]] : null;
    }, command);
    // macOS's bash 3.2 can warn "child setpgid (…): Operation not permitted" when it starts a
    // job under heavy load. The command still runs; the warning is not its output.
    return text[0].replace(/^bash: child setpgid \([^)]*\): Operation not permitted\r\n/gmu, '').replace(/\r\n$/u, '');
  };
  return { root, home, service, output, exits, waitFor, run };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test('criterion 1: a terminal starts the login shell in the folder', async (t) => {
  const { root, service, run } = fixture(t);
  const owner = {};
  const project = join(root, 'my project');
  require('node:fs').mkdirSync(project);
  const { terminalId } = await service.open({ owner, cwd: project, cols: 100, rows: 30 });
  assert.match(terminalId, /^[A-Za-z0-9_-]{22}$/u);
  assert.equal(await run(owner, terminalId, 'pwd'), project);
  assert.equal(await run(owner, terminalId, 'echo $SHELL'), BASH);
  assert.equal(await run(owner, terminalId, 'echo $TERM'), 'xterm-256color');
  assert.equal(await run(owner, terminalId, 'shopt -q login_shell && echo login'), 'login');
  assert.equal(await run(owner, terminalId, 'tput cols'), '100');
  service.resize(owner, terminalId, 57, 20);
  assert.equal(await run(owner, terminalId, 'tput cols'), '57');
});

test('criterion 2: Ctrl-C interrupts the foreground program, colors pass through, a full-screen program runs and quits', async (t) => {
  const { root, service, output, waitFor, run } = fixture(t);
  const owner = {};
  const { terminalId } = await service.open({ owner, cwd: root });
  await run(owner, terminalId, 'true');
  service.write(owner, terminalId, 'sleep 100\r');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await service.busy(owner, terminalId), true, 'sleep is in the foreground');
  service.write(owner, terminalId, '\x03');
  assert.equal(await run(owner, terminalId, 'echo after'), 'after');
  assert.equal(await service.busy(owner, terminalId), false);
  assert.equal(await run(owner, terminalId, "printf '\\033[31mred\\033[0m'"), '\x1b[31mred\x1b[0m');
  // vi switches to the alternate screen, then quits back to the shell.
  const before = output.get(terminalId).length;
  service.write(owner, terminalId, 'vi -u NONE\r');
  await waitFor(() => output.get(terminalId).slice(before).includes('\x1b[?1049h'), 'the alternate screen');
  service.write(owner, terminalId, ':q!\r');
  await waitFor(() => output.get(terminalId).slice(before).includes('\x1b[?1049l'), 'the normal screen');
  assert.equal(await run(owner, terminalId, 'echo back'), 'back');
});

test('criterion 3: terminals are independent, and closing one ends its whole process group', async (t) => {
  const { root, service, run } = fixture(t);
  const owner = {};
  const ids = [];
  for (let index = 0; index < 3; index++) ids.push((await service.open({ owner, cwd: root })).terminalId);
  const shells = [];
  for (const id of ids) shells.push(Number(await run(owner, id, 'echo $$')));
  assert.equal(new Set(shells).size, 3, 'three shells');
  await run(owner, ids[0], 'cd /; export ONLY_HERE=1');
  assert.equal(await run(owner, ids[1], 'pwd; echo "x$ONLY_HERE"'), `${root}\r\nx`);

  // Interactive bash also prints the job number ("[1] 1234"), so take the last line.
  const background = Number((await run(owner, ids[0], 'sleep 1000 & echo $!')).split('\r\n').at(-1));
  const nested = Number(await run(owner, ids[0], "bash -c 'sleep 1001 >/dev/null 2>&1 & echo $!'"));
  assert.ok(alive(background) && alive(nested));
  service.write(owner, ids[0], 'sleep 1002\r');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await service.busy(owner, ids[0]), true);
  assert.deepEqual(await service.close(owner, ids[0]), { closed: true });
  assert.ok(await gone(shells[0]), 'the shell ended');
  assert.ok(await gone(background), 'sleep 1000 & ended');
  assert.ok(await gone(nested), 'a nested background child ended');
  assert.ok(alive(shells[1]) && alive(shells[2]), 'the other terminals still run');
  assert.equal(await run(owner, ids[1], 'echo still'), 'still');
  assert.throws(() => service.write(owner, ids[0], 'x'), /closed/);
});

test('criterion 3: a window reaches only its own terminals; closeAll leaves no shell behind', async (t) => {
  const { root, service, run } = fixture(t);
  const first = {};
  const second = {};
  const mine = (await service.open({ owner: first, cwd: root })).terminalId;
  const theirs = (await service.open({ owner: second, cwd: root })).terminalId;
  assert.throws(() => service.write(first, theirs, 'x'), /closed/);
  assert.throws(() => service.resize(first, theirs, 10, 10), /closed/);
  await assert.rejects(service.busy(first, theirs), /closed/);
  assert.deepEqual(await service.close(first, theirs), { closed: false });
  assert.throws(() => service.write(first, '../../etc', 'x'), /Invalid terminal/);
  const shells = [Number(await run(first, mine, 'echo $$')), Number(await run(second, theirs, 'echo $$'))];
  const child = Number((await run(second, theirs, 'sleep 1000 & echo $!')).split('\r\n').at(-1));
  await service.closeOwner(first);
  assert.ok(await gone(shells[0]));
  assert.ok(alive(shells[1]));
  await service.closeAll();
  assert.ok(await gone(shells[1]));
  assert.ok(await gone(child));
  assert.equal(service.size, 0);
  await assert.rejects(service.open({ owner: first, cwd: root }), /closing/);
});

test('a shell that exits reports it', async (t) => {
  const { root, service, exits, waitFor } = fixture(t);
  const owner = {};
  const { terminalId } = await service.open({ owner, cwd: root });
  service.write(owner, terminalId, 'exit 3\r');
  const exit = await waitFor(() => exits.get(terminalId), 'exit');
  assert.equal(exit.exitCode, 3);
  assert.equal(service.size, 0);
});

test('criterion 5: a flood pauses the PTY until the viewer acknowledges, and arrives complete', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'railyard-terminal-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let received = 0;
  let lines = 0;
  let tail = '';
  let acking = false;
  let maxInFlight = 0;
  let finished;
  const done = new Promise((resolve) => { finished = resolve; });
  const service = new TerminalService({
    env: { PATH: process.env.PATH, HOME: root, SHELL: '/bin/sh' },
    shell: '/bin/sh',
    emit: (owner, event) => {
      if (event.type !== 'data') return;
      received += event.data.length;
      // Without "\r": a macOS terminal sometimes shows a line as "y\r\r\n".
      const text = (tail + event.data).replace(/\r/gu, '');
      lines += text.split('y\n').length - 1;
      // Keep the last characters so a line or the marker split across batches still counts.
      tail = text.slice(text.lastIndexOf('\n') + 1).slice(-20);
      if (text.includes('FLOOD-DONE')) finished();
      const terminal = service.terminals.get(event.terminalId);
      maxInFlight = Math.max(maxInFlight, terminal?.unacked ?? 0);
      // The viewer acknowledges each batch after it has "drawn" it, as xterm's write callback does.
      if (acking) setImmediate(() => service.ack(owner, event.terminalId, event.data.length));
      else pendingAcks.push([owner, event.terminalId, event.data.length]);
    },
  });
  const pendingAcks = [];
  t.after(() => service.closeAll());
  const owner = {};
  const { terminalId } = await service.open({ owner, cwd: root });
  const terminal = service.terminals.get(terminalId);
  service.write(owner, terminalId, 'yes | head -c 50000000; echo; echo "FLOOD"-DONE\r');
  // Nobody acknowledges: output stops at the high-water mark plus one batch.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(terminal.paused, true, 'the PTY is paused');
  const stalled = received;
  assert.ok(stalled <= HIGH_WATER + 64 * 1024 + 4096, `held at ${stalled}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(received - stalled < 64 * 1024, 'still held');
  // The viewer catches up; everything arrives.
  acking = true;
  for (const ack of pendingAcks.splice(0)) service.ack(...ack);
  const timeout = setTimeout(finished, 60_000);
  await done;
  clearTimeout(timeout);
  // yes prints "y\n", which the terminal shows as "y\r\n" (counted without the "\r").
  assert.equal(lines, 25_000_000, `every line arrived (${received} characters)`);
  assert.ok(maxInFlight <= HIGH_WATER + 64 * 1024 + 4096, `never more than the window in flight (${maxInFlight})`);
});

test('flow control with a fake backend: batches, pause above the high-water mark, resume below the low one', async () => {
  const calls = [];
  let onData;
  const backend = {
    spawn: (file, args, options) => {
      calls.push(['spawn', file, args, options.cwd, options.env.TERM]);
      return {
        pid: 999_999_999, ttyName: '', write: () => {}, resize: () => {},
        pause: () => calls.push(['pause']), resume: () => calls.push(['resume']), kill: () => {},
        onData: (listener) => { onData = listener; }, onExit: () => {},
      };
    },
  };
  const sent = [];
  const service = new TerminalService({ backend, shell: '/bin/zsh', env: { ELECTRON_RUN_AS_NODE: '1', KEEP: 'yes' }, emit: (_owner, event) => sent.push(event), ps: async () => '' });
  const owner = {};
  const { terminalId } = await service.open({ owner, cwd: '/tmp' });
  assert.deepEqual(calls[0], ['spawn', '/bin/zsh', ['-l'], '/tmp', 'xterm-256color']);
  onData('a');
  onData('b');
  assert.equal(sent.length, 0, 'small output waits for the batch timer');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(sent, [{ type: 'data', terminalId, data: 'ab' }]);
  const chunk = 'x'.repeat(32 * 1024);
  for (let index = 0; index < 7; index++) onData(chunk);
  assert.equal(sent.length, 8, 'a full batch is sent at once');
  assert.ok(!calls.some(([name]) => name === 'pause'));
  onData(chunk);
  assert.deepEqual(calls.at(-1), ['pause']);
  service.ack(owner, terminalId, HIGH_WATER - LOW_WATER);
  assert.deepEqual(calls.at(-1), ['pause'], 'still above the low-water mark');
  service.ack(owner, terminalId, 64 * 1024);
  assert.deepEqual(calls.at(-1), ['resume']);
  service.ack({}, terminalId, 10 ** 9);
  assert.equal(service.terminals.get(terminalId).unacked > 0, true, 'another owner cannot acknowledge');
  service.terminals.clear();
});

test('criterion 6: the service logs nothing it carries', async (t) => {
  const { root, service, run } = fixture(t);
  const logged = [];
  const originals = {};
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    originals[name] = console[name];
    console[name] = (...args) => logged.push(args.join(' '));
  }
  const writes = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = function (chunk, ...rest) { writes.push(String(chunk)); return stdout.call(this, chunk, ...rest); };
  process.stderr.write = function (chunk, ...rest) { writes.push(String(chunk)); return stderr.call(this, chunk, ...rest); };
  try {
    const owner = {};
    const { terminalId } = await service.open({ owner, cwd: root });
    assert.equal(await run(owner, terminalId, 'echo secret-terminal-marker'), 'secret-terminal-marker');
    await service.close(owner, terminalId);
  } finally {
    Object.assign(console, originals);
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  assert.ok(!logged.some((line) => line.includes('secret-terminal-marker')));
  assert.ok(!writes.some((line) => line.includes('secret-terminal-marker')));
  const source = require('node:fs').readFileSync(join(__dirname, 'terminal.cjs'), 'utf8');
  assert.doesNotMatch(source, /console\.|writeFile|appendFile|createWriteStream/u, 'the service has no logging or file output');
});

test('the shell and its environment', () => {
  assert.equal(loginShell({ SHELL: BASH }), BASH);
  assert.notEqual(loginShell({ SHELL: 'relative/sh' }), 'relative/sh');
  assert.notEqual(loginShell({ SHELL: '/does/not/exist' }), '/does/not/exist');
  const env = shellEnvironment({ ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', PATH: '/bin', TERM: 'dumb' }, '/bin/sh');
  assert.deepEqual(env, { PATH: '/bin', TERM: 'xterm-256color', COLORTERM: 'truecolor', SHELL: '/bin/sh' });
});

test('terminalProcesses follows descendants, process groups and the terminal device', async () => {
  const table = [
    '  10   1  10 pts/3', '  11  10  11 pts/3', '  12  11  11 ?', '  13   1  13 ?', '  14   1  11 ?', '  15   1  15 pts/3', '  16   1  16 pts/4', `  ${process.pid} 1 ${process.pid} ?`,
  ].join('\n');
  const result = await terminalProcesses(10, '/dev/pts/3', async () => table);
  assert.deepEqual(result.pids.sort((a, b) => a - b), [10, 11, 12, 14, 15]);
  assert.deepEqual(result.groups.sort((a, b) => a - b), [10, 11, 15]);
});

// The relay's backend (T6) for this platform: on Linux the system `script` command as the PTY,
// `stty` for resizes; on macOS, where BSD `script` refuses a pipe as its input, the node-pty the
// relay build puts next to the relay (dist-relay/node-pty, the same files a Mac host gets).
let relayBundle;
function relayBackend(t) {
  if (process.platform !== 'darwin') return scriptBackend();
  if (!relayBundle) {
    relayBundle = mkdtempSync(join(tmpdir(), 'railyard-relay-pty-'));
    require('../scripts/build-relay.cjs').writeRelay(relayBundle);
    process.on('exit', () => rmSync(relayBundle, { recursive: true, force: true }));
  }
  const backend = relayTerminalBackend({ platform: 'darwin', script: join(relayBundle, 'railyard-relay.cjs') });
  assert.equal(backend.name, 'node-pty');
  return backend;
}

test('relay backend: the login shell starts in the folder, and resizing reaches tput and the shell', async (t) => {
  const { root, service, output, waitFor, run } = fixture(t, relayBackend(t));
  const owner = 'session-a';
  const project = join(root, 'my project');
  require('node:fs').mkdirSync(project);
  const { terminalId } = await service.open({ owner, cwd: project, cols: 100, rows: 30 });
  assert.equal(await run(owner, terminalId, 'pwd'), project);
  assert.equal(await run(owner, terminalId, 'echo $SHELL'), BASH);
  assert.equal(await run(owner, terminalId, 'echo $TERM'), 'xterm-256color');
  assert.equal(await run(owner, terminalId, 'shopt -q login_shell && echo login'), 'login');
  assert.equal(await run(owner, terminalId, 'echo "x$RAILYARD_PTY_SHELL"'), 'x', 'the bootstrap variables are gone');
  assert.equal(await run(owner, terminalId, 'tput cols; tput lines'), '100\r\n30');
  await run(owner, terminalId, "trap 'echo WINCH-SEEN' WINCH");
  const before = output.get(terminalId).length;
  service.resize(owner, terminalId, 57, 20);
  await waitFor(() => output.get(terminalId).slice(before).includes('WINCH-SEEN'), 'SIGWINCH');
  assert.equal(await run(owner, terminalId, 'tput cols; tput lines'), '57\r\n20');
  const terminal = service.terminals.get(terminalId);
  assert.match(terminal.child.ttyName, /^\/dev\/(?:pts\/\d+|ttys\d+)$/u);
  assert.equal(Number(await run(owner, terminalId, 'echo $$')), terminal.child.pid, 'pid is the shell, not script');
});

test('relay backend: Ctrl-C, colors, a full-screen program, closing ends the process group, exit codes', async (t) => {
  const { root, service, output, exits, waitFor, run } = fixture(t, relayBackend(t));
  const owner = 'session-b';
  const { terminalId } = await service.open({ owner, cwd: root });
  await run(owner, terminalId, 'true');
  service.write(owner, terminalId, 'sleep 100\r');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await service.busy(owner, terminalId), true, 'sleep is in the foreground');
  service.write(owner, terminalId, '\x03');
  assert.equal(await run(owner, terminalId, 'echo after'), 'after');
  assert.equal(await service.busy(owner, terminalId), false);
  assert.equal(await run(owner, terminalId, "printf '\\033[31mred\\033[0m'"), '\x1b[31mred\x1b[0m');
  const before = output.get(terminalId).length;
  service.write(owner, terminalId, 'vi -u NONE\r');
  await waitFor(() => output.get(terminalId).slice(before).includes('\x1b[?1049h'), 'the alternate screen');
  service.write(owner, terminalId, ':q!\r');
  await waitFor(() => output.get(terminalId).slice(before).includes('\x1b[?1049l'), 'the normal screen');
  const shell = Number(await run(owner, terminalId, 'echo $$'));
  const background = Number((await run(owner, terminalId, 'sleep 1000 & echo $!')).split('\r\n').at(-1));
  const script = service.terminals.get(terminalId).child.scriptPid;
  assert.deepEqual(await service.close(owner, terminalId), { closed: true });
  assert.ok(await gone(shell) && await gone(background) && (!script || await gone(script)), 'shell, its children and script ended');
  const second = (await service.open({ owner, cwd: root })).terminalId;
  service.write(owner, second, 'exit 3\r');
  assert.equal((await waitFor(() => exits.get(second), 'exit')).exitCode, 3);
});

test('relay backend: a flood pauses at the high-water mark and arrives complete', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'railyard-terminal-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let received = 0;
  let lines = 0;
  let tail = '';
  let acking = false;
  let finished;
  const done = new Promise((resolve) => { finished = resolve; });
  const pendingAcks = [];
  const service = new TerminalService({
    backend: relayBackend(t),
    env: { PATH: process.env.PATH, HOME: root, SHELL: '/bin/sh' },
    shell: '/bin/sh',
    emit: (owner, event) => {
      if (event.type !== 'data') return;
      received += event.data.length;
      // Without "\r": a macOS terminal sometimes shows a line as "y\r\r\n".
      const text = (tail + event.data).replace(/\r/gu, '');
      lines += text.split('y\n').length - 1;
      tail = text.slice(text.lastIndexOf('\n') + 1).slice(-20);
      if (text.includes('FLOOD-DONE')) finished();
      if (acking) setImmediate(() => service.ack(owner, event.terminalId, event.data.length));
      else pendingAcks.push([owner, event.terminalId, event.data.length]);
    },
  });
  t.after(() => service.closeAll());
  const owner = 'session-c';
  const { terminalId } = await service.open({ owner, cwd: root });
  service.write(owner, terminalId, 'yes | head -c 10000000; echo; echo "FLOOD"-DONE\r');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(service.terminals.get(terminalId).paused, true, 'paused');
  const stalled = received;
  await new Promise((resolve) => setTimeout(resolve, 300));
  // Only what script had already read from the PTY can still arrive.
  assert.ok(received - stalled < 128 * 1024, 'still held');
  acking = true;
  for (const ack of pendingAcks.splice(0)) service.ack(...ack);
  const timeout = setTimeout(finished, 60_000);
  await done;
  clearTimeout(timeout);
  assert.equal(lines, 5_000_000, `every line arrived (${received} characters)`);
});

test('no output reaches the viewer once closing starts, not even output already batched', async () => {
  let onData;
  let onExit;
  const backend = {
    spawn: () => ({
      pid: 999_999_998, ttyName: '', write: () => {}, resize: () => {}, pause: () => {}, resume: () => {}, kill: () => {},
      onData: (listener) => { onData = listener; }, onExit: (listener) => { onExit = listener; },
    }),
  };
  const sent = [];
  const service = new TerminalService({ backend, shell: '/bin/sh', env: {}, emit: (_owner, event) => sent.push(event), ps: async () => '', killGraceMs: 10 });
  const owner = {};
  const { terminalId } = await service.open({ owner, cwd: '/tmp' });
  onData('before');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(sent, [{ type: 'data', terminalId, data: 'before' }]);
  onData('batched, not yet sent');
  const closing = service.close(owner, terminalId);
  onData('while closing');
  onData('x'.repeat(64 * 1024));
  onExit({ exitCode: 0, signal: null });
  await closing;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(sent.filter((event) => event.type === 'data'), [{ type: 'data', terminalId, data: 'before' }]);
});

// C1: a tab closes when its shell ends with 0 and keeps showing a non-zero code, so the exit
// code must come through as the shell's own, from node-pty here and from `script` on a host.
for (const [name, makeBackend] of [['node-pty', () => undefined], ['relay backend', (t) => relayBackend(t)]]) {
  test(`C1 (${name}): exit and Ctrl-D report code 0, a failed exit its own code`, async (t) => {
    const { root, service, exits, waitFor, run } = fixture(t, makeBackend(t));
    const owner = {};
    const opened = async () => {
      const { terminalId } = await service.open({ owner, cwd: root });
      await run(owner, terminalId, 'true');
      return terminalId;
    };
    const first = await opened();
    service.write(owner, first, 'exit\r');
    assert.equal((await waitFor(() => exits.get(first), 'exit')).exitCode, 0);
    const second = await opened();
    service.write(owner, second, '\x04');
    assert.equal((await waitFor(() => exits.get(second), 'Ctrl-D')).exitCode, 0);
    const third = await opened();
    service.write(owner, third, 'exit 7\r');
    assert.equal((await waitFor(() => exits.get(third), 'exit 7')).exitCode, 7);
    assert.equal(service.size, 0);
  });
}

test('script backend: a host without ps is told so at once, before any shell starts', () => {
  // Linux hosts without procps (minimal containers) have script and stty but no ps.
  const backend = scriptBackend({ platform: 'linux', find: (name) => (name === 'ps' ? null : `/usr/bin/${name}`) });
  const started = Date.now();
  assert.throws(() => backend.spawn('/bin/sh', ['-l'], { cwd: tmpdir(), env: { PATH: '/nowhere' }, cols: 80, rows: 24 }),
    /^Error: Terminals need the ps command on this host \(procps on Linux\)/u);
  assert.ok(Date.now() - started < 1000);
});
