// T6 real-SSH check: terminals and the Diff tab on a real Linux host over real ssh, through
// Railyard's own HostRegistry, RemoteTerminals and terminals:*/git:* handlers.
//   node tests/real-ssh/side-panel-check.cjs <config folder> <host>
// The host is a throwaway container from tests/real-ssh/host.sh with git installed
// (docker exec <host> apt-get install -y git). It gets a temporary repository and a bare origin
// in the test user's home, reached over ssh to itself with a key made for this check, so push
// uses the host's own credentials. Everything is removed afterwards. ~/.ssh and ~/.pi on this
// computer are never used. Pi on the host is this checkout's fake Pi (copied next to the
// repository and named by RAILYARD_PI_PATH in the relay's environment), since the container's
// real Pi is not signed in; terminals and git are the host's own. Prints the results as JSON.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HostRegistry } = require('../../electron/hosts.cjs');
const { LocalServer } = require('../../electron/local-server.cjs');
const { SessionStore } = require('../../electron/session-store.cjs');
const { RemoteTerminals } = require('../../electron/remote-terminals.cjs');
const { createTerminalHandlers } = require('../../electron/terminal-handlers.cjs');
const { createGitHandlers, createCommitMessageHandlers } = require('../../electron/git-handlers.cjs');
const { createLocalHandlers } = require('../../electron/ipc-handlers.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [configDir, alias] = process.argv.slice(2);
const config = join(configDir, 'ssh_config');
process.env.RAILYARD_SSH_CONFIG = config;
const MODEL = 'test/test-model';
const tag = randomBytes(4).toString('hex');
const WORK = `t6-work-${tag}`;
const ORIGIN = `t6-origin-${tag}.git`;
const IDLE_MS = 5_000;
const FAKE_PI = `/home/railyard/t6-fake-pi-${tag}`;
const docker = (command) => execFileSync('docker', ['exec', '-u', 'railyard', alias, 'sh', '-c', command], { encoding: 'utf8' }).trim();
const ssh = (command) => execFileSync('ssh', ['-F', config, '-T', '-o', 'BatchMode=yes', alias, command], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = {};
const relay = buildRelay();

async function waitFor(check, timeout = 20_000, what = 'the condition') {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

// One "Railyard": a registry with its own cache folder, and windows that draw and acknowledge.
function launch(root) {
  fs.mkdirSync(join(root, 'sessions'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: root, RAILYARD_SSH_CONFIG: config };
  const store = new SessionStore({ dir: join(root, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env, executablePath: join(root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: root, localServer, store, relay, env, emit: () => {} });
  registry.load();
  const inbox = new Map();
  const remote = new RemoteTerminals({ hosts: registry, emit: (owner, event) => inbox.get(owner)?.push(event) });
  const handlers = createTerminalHandlers({ terminals: { open() { throw new Error('local'); } }, store, server: localServer, remote });
  const git = createGitHandlers({ store, server: localServer, hosts: registry });
  const messages = createCommitMessageHandlers({ store, server: localServer, hosts: registry });
  const ipc = createLocalHandlers({ hosts: registry, store, chooseFolder: async () => null });
  const window = () => {
    const owner = {};
    const events = [];
    inbox.set(owner, events);
    let text = '';
    const timer = setInterval(() => {
      for (const event of events.splice(0)) {
        if (event.type === 'data') { text += event.data; handlers['terminals:ack'](owner, event.terminalId, event.data.length).catch(() => {}); }
        if (event.type === 'replay') text = event.data;
      }
    }, 5);
    return { owner, text: () => text, mark: () => text.length, since: (mark) => text.slice(mark), stop: () => clearInterval(timer) };
  };
  return { registry, remote, handlers, git, messages, ipc, window, store };
}

let marks = 0;
async function run(rail, win, terminalId, command, timeout = 20_000) {
  const mark = `M${++marks}X`;
  const start = win.mark();
  await rail.handlers['terminals:input'](win.owner, terminalId, `echo "${mark}"-start; ${command}; echo "${mark}"-end\r`);
  const match = await waitFor(() => win.since(start).match(new RegExp(`${mark}-start\\r\\n([\\s\\S]*?)${mark}-end\\r\\n`)), timeout, command);
  return match[1].replace(/\r\n$/u, '');
}

const daemonPids = () => docker('pgrep -f "[r]ailyard-relay.cjs daemon" || true').split('\n').filter(Boolean);
const lastTick = (text) => Math.max(0, ...[...text.matchAll(/tick-(\d+)/gu)].map((match) => Number(match[1])));

(async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'railyard-t6-real-'));
  const output = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  for (const name of Object.keys(original)) console[name] = (...args) => { output.push(args.join(' ')); };
  let first;
  let second;
  try {
    // A fresh relay, started once by hand with a short idle timeout so idle shutdown can be seen.
    docker('pkill -f "[r]ailyard-relay"; rm -rf ~/.railyard; true');
    results.host = { uname: ssh('uname -sm'), git: ssh('git --version'), script: ssh('script --version'), shell: docker('getent passwd railyard | cut -d: -f7') };
    first = launch(join(root, 'railyard-1'));
    // Installs the relay (Pi is checked later, against the fake Pi).
    await first.registry.add(alias, 'Container');
    const hostId = first.registry.list()[0].id;
    first.registry.disconnect(hostId);
    docker('pkill -f "[r]ailyard-relay.cjs daemon"; true');
    await waitFor(() => !daemonPids().length, 10_000, 'the default relay to stop');
    execFileSync('docker', ['cp', join(__dirname, '..', 'fake-pi.cjs'), `${alias}:${FAKE_PI}`]);
    execFileSync('docker', ['exec', alias, 'sh', '-c', `chown railyard:railyard ${FAKE_PI} && chmod 700 ${FAKE_PI}`]);
    ssh(`env RAILYARD_RELAY_IDLE_EXIT_MS=${IDLE_MS} RAILYARD_PI_PATH=${FAKE_PI} ~/.railyard/relay/current/railyard-relay connect </dev/null >/dev/null`);
    const [relayPid] = await waitFor(() => { const pids = daemonPids(); return pids.length ? pids : null; }, 10_000, 'the relay');
    await first.registry.connect(hostId);
    results.features = first.registry.remote(hostId).ssh.hello.features;

    // A repository with a bare origin reached over ssh to the host itself, with the host's key.
    docker(`set -e; cd ~; umask 077; mkdir -p .ssh; [ -f .ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C t6-check -f .ssh/id_ed25519;
      grep -q t6-check .ssh/authorized_keys 2>/dev/null || cat .ssh/id_ed25519.pub >> .ssh/authorized_keys;
      touch .ssh/known_hosts; ssh-keyscan -t ed25519 localhost >> .ssh/known_hosts 2>/dev/null;
      git init -q --bare ${ORIGIN}; git init -q -b main ${WORK}; cd ${WORK};
      git config user.name 'Host User'; git config user.email host@example.com;
      echo hello > README.md; git add -A; git commit -q -m Initial;
      git remote add origin railyard@localhost:${ORIGIN}; git push -q -u origin main`);
    const work = docker(`cd ~/${WORK} && pwd -P`);
    await first.registry.startSession({ sessionId: `t6-${tag}`, hostId, cwd: `~/${WORK}`, modelId: MODEL, thinkingLevel: 'low' });
    const sessionId = `t6-${tag}`;
    const win = first.window();
    const { terminalId } = await first.handlers['terminals:open'](win.owner, sessionId, 100, 30);

    // T2 criterion 1 on the host: the login shell in the session's folder.
    results.c1_pwd = await run(first, win, terminalId, 'pwd -P') === work;
    results.c1_shell = await run(first, win, terminalId, 'echo $SHELL') === results.host.shell;
    results.c1_login = await run(first, win, terminalId, 'shopt -q login_shell && echo login') === 'login';
    // T2 criterion 2: typing, Ctrl-C, colors, a full-screen program, resize and tput cols.
    await first.handlers['terminals:input'](win.owner, terminalId, 'sleep 100\r');
    await waitFor(() => first.handlers['terminals:busy'](win.owner, terminalId), 10_000, 'sleep in the foreground');
    await first.handlers['terminals:input'](win.owner, terminalId, '\x03');
    results.c2_ctrlc = await run(first, win, terminalId, 'echo after-ctrl-c') === 'after-ctrl-c' && !(await first.handlers['terminals:busy'](win.owner, terminalId));
    results.c2_colors = await run(first, win, terminalId, "printf '\\033[31mred\\033[0m'") === '\x1b[31mred\x1b[0m';
    const before = win.mark();
    await first.handlers['terminals:input'](win.owner, terminalId, 'top\r');
    await waitFor(() => /\x1b\[\?1049h|load average/u.test(win.since(before)), 10_000, 'top');
    await first.handlers['terminals:input'](win.owner, terminalId, 'q');
    results.c2_fullscreen = await run(first, win, terminalId, 'echo back-from-top') === 'back-from-top';
    results.c2_cols_initial = await run(first, win, terminalId, 'tput cols');
    await first.handlers['terminals:resize'](win.owner, terminalId, 57, 20);
    await sleep(300);
    results.c2_cols_resized = await run(first, win, terminalId, 'tput cols; tput lines');
    results.c2_resize = results.c2_cols_initial === '100' && results.c2_cols_resized === '57\r\n20';
    // T2 criterion 5: a 50 MB flood streams to the window, all of it, and the shell answers after.
    const floodStart = Date.now();
    const floodMark = win.mark();
    await first.handlers['terminals:input'](win.owner, terminalId, 'yes | head -c 50000000; echo "FLOOD"-DONE\r');
    await waitFor(() => win.since(floodMark).includes('FLOOD-DONE'), 300_000, 'the flood');
    const flood = win.since(floodMark);
    results.c5_flood = { lines: flood.split('y\r\n').length - 1, seconds: Math.round((Date.now() - floodStart) / 100) / 10 };
    results.c5_after = await run(first, win, terminalId, 'echo after-flood') === 'after-flood';

    // T6 criterion 2 and 3: quit with a counter running; the relay keeps going past its idle
    // timeout because a terminal is open; a minute later the tab comes back, still counting.
    await first.handlers['terminals:input'](win.owner, terminalId, 'clear; for i in $(seq 1000); do echo "tick-$i"; sleep 1; done\r');
    await waitFor(() => lastTick(win.text()) >= 3, 15_000, 'ticks');
    const tickAtQuit = lastTick(win.text());
    win.stop();
    await first.registry.close();
    await sleep(65_000);
    results.c3_idleHeld = daemonPids().includes(relayPid);
    const relaunched = launch(join(root, 'railyard-1'));
    // The session had no Pi turn, so the cache has no entry for it yet: add the one a turn makes.
    relaunched.store.createSession({ id: sessionId, host: { kind: 'ssh', id: hostId }, title: 'T6', cwd: work, modelId: MODEL, effort: 'low', state: 'idle' });
    await relaunched.registry.connect(hostId);
    const listed = await relaunched.handlers['terminals:list']({}, sessionId);
    results.c2_listed = listed.terminals.map((entry) => entry.terminalId).includes(terminalId);
    const back = relaunched.window();
    const attached = await relaunched.handlers['terminals:attach'](back.owner, sessionId, terminalId);
    const replayedTick = lastTick(attached.data);
    results.c2_replay = { tickAtQuit, replayedTick, replayBytes: attached.data.length };
    await waitFor(() => lastTick(back.text()) > replayedTick + 1, 10_000, 'more ticks');
    results.c2_stillCounting = replayedTick >= tickAtQuit + 55;
    const hostList = await relaunched.ipc['hosts:terminals'](hostId);
    results.c3_hostPanel = hostList.terminals.some((entry) => entry.terminalId === terminalId && entry.sessionId === sessionId);

    // T6 criterion 6: a second Railyard on the same terminal: both see output, either types.
    second = launch(join(root, 'railyard-2'));
    const otherHost = (await second.registry.add(alias, 'Container')).id;
    await second.registry.connect(otherHost);
    second.store.createSession({ id: sessionId, host: { kind: 'ssh', id: otherHost }, title: 'T6', cwd: work, modelId: MODEL, effort: 'low', state: 'idle' });
    const otherWin = second.window();
    await second.handlers['terminals:attach'](otherWin.owner, sessionId, terminalId);
    await relaunched.handlers['terminals:input'](back.owner, terminalId, '\x03');
    const m1 = otherWin.mark();
    const m2 = back.mark();
    await second.handlers['terminals:input'](otherWin.owner, terminalId, 'echo "from"-second\r');
    await relaunched.handlers['terminals:input'](back.owner, terminalId, 'echo "from"-first\r');
    await waitFor(() => ['from-second\r\n', 'from-first\r\n'].every((text) => otherWin.since(m1).includes(text) && back.since(m2).includes(text)), 10_000, 'both windows');
    results.c6_twoClients = true;
    otherWin.stop();
    await second.registry.close();

    // T6 criterion 4 (T3 on the host): status, diff, commit and push with the host's git.
    const MARKER = `T6-DIFF-MARKER-${tag}`;
    docker(`cd ~/${WORK} && printf '%s\\n' ${MARKER} >> README.md && echo new > new.txt && printf 'ignored.txt\\n' > .gitignore && echo x > ignored.txt`);
    const status = await relaunched.git['git:status'](sessionId);
    const diff = await relaunched.git['git:diff'](sessionId, 'uncommitted');
    results.c4_status = status.repo && status.branch === 'main' && status.upstream === 'origin/main' && status.changes === 3;
    results.c4_diff = diff.files.map((file) => file.path).sort().join(',') === '.gitignore,README.md,new.txt' && JSON.stringify(diff).includes(MARKER);
    const { message: aiMessage } = await relaunched.messages['git:commit-message']({}, sessionId, `request-${tag}`);
    results.c4_aiMessage = /^feat: update the project files/u.test(aiMessage);
    const message = `T6 on the host: "quotes" $(not run) ${tag}-MESSAGE\n\nBody line.`;
    results.c4_commit = (await relaunched.git['git:commit'](sessionId, message)).result === 'committed'
      && docker(`cd ~/${WORK} && git log -1 --format=%B`) === message && docker(`cd ~/${WORK} && git ls-files ignored.txt`) === '';
    const unpushed = await relaunched.git['git:diff'](sessionId, 'unpushed');
    const pushed = await relaunched.git['git:push'](sessionId);
    results.c4_push = unpushed.commits.length === 1 && pushed.result === 'pushed'
      && docker(`git -C ~/${ORIGIN} rev-parse main`) === docker(`cd ~/${WORK} && git rev-parse HEAD`);
    results.c4_pushOverSsh = docker(`cd ~/${WORK} && git remote get-url origin`).startsWith('railyard@localhost:');
    await relaunched.git['git:branches'](sessionId);
    await assert.rejects(relaunched.git['git:diff'](sessionId, 'branch', '--upload-pack=x'), /not a valid branch/u);
    results.c4_branchCheck = true;

    // T6 criterion 5: nothing typed, shown, diffed or written in relay.log, the event log or the cache.
    const found = docker(`grep -rlE 'tick-1|from-second|${MARKER}|${tag}-MESSAGE|FLOOD-DONE' ~/.railyard/relay --exclude='*.cjs' || true`);
    const cache = [];
    const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) walk(path); else cache.push(path); } };
    walk(root);
    const inCache = cache.filter((file) => /tick-1|from-second|FLOOD-DONE/u.test(fs.readFileSync(file, 'utf8')) || fs.readFileSync(file, 'utf8').includes(MARKER) || fs.readFileSync(file, 'utf8').includes(`${tag}-MESSAGE`));
    results.c5_notLogged = found === '' && inCache.length === 0;

    // T6 criterion 3: closing the last terminal lets the relay shut down when idle.
    await relaunched.handlers['terminals:close'](back.owner, terminalId);
    back.stop();
    await relaunched.registry.close();
    await waitFor(() => !daemonPids().includes(relayPid), IDLE_MS + 15_000, 'idle shutdown');
    results.c3_idleReleased = true;
  } catch (error) {
    results.error = error?.stack ?? String(error);
  } finally {
    for (const rail of [first, second]) await rail?.registry.close().catch(() => {});
    try {
      docker(`cd ~; rm -rf ${WORK} ${ORIGIN} ${FAKE_PI}; sed -i '/t6-check/d' .ssh/authorized_keys; rm -f .ssh/id_ed25519 .ssh/id_ed25519.pub; [ -f .ssh/known_hosts ] && sed -i '/^localhost /d' .ssh/known_hosts; pkill -f "[r]ailyard-relay"; true`);
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
    Object.assign(console, original);
    console.log(JSON.stringify(results, null, 1));
    if (output.length) console.error(output.slice(-20).join('\n'));
    process.exit(results.error ? 1 : 0);
  }
})();
