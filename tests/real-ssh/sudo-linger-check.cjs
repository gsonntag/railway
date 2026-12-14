// H5 real check: linger refused without sudo, fixed with the assisted
// `ssh -t <alias> sudo loginctl enable-linger <user>` in a terminal here (node-pty, real ssh),
// through Railyard's own HostRegistry and hosts:open-fix-terminal handler.
//   node tests/real-ssh/sudo-linger-check.cjs <config folder> <host>
// The host is a throwaway container from `tests/real-ssh/host.sh up <host> <ip> kill`
// (KillUserProcesses=yes, no polkit, so loginctl refuses linger without sudo), where the
// container's root has installed sudo and given the user `railyard` passwordless sudo for
// loginctl only. This harness types nothing into the terminal: sudo asks for no password.
// Linger is disabled again afterwards. ~/.ssh here is never used (temporary ssh config).
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { HostRegistry } = require('../../electron/hosts.cjs');
const { LocalServer } = require('../../electron/local-server.cjs');
const { SessionStore } = require('../../electron/session-store.cjs');
const { createAssistHandlers } = require('../../electron/host-assist.cjs');
const { TerminalService } = require('../../runner/terminal.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [configDir, alias] = process.argv.slice(2);
if (!configDir || !alias) throw new Error('usage: sudo-linger-check.cjs <config folder> <host>');
const config = join(configDir, 'ssh_config');
process.env.RAILYARD_SSH_CONFIG = config;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const docker = (...args) => execFileSync('docker', ['exec', alias, ...args], { encoding: 'utf8' }).trim();
// logind's own record (show-user fails for a user who is neither logged in nor lingering).
const linger = () => docker('sh', '-c', '[ -e /var/lib/systemd/linger/railyard ] && echo yes || echo no');
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/gu, '');
const steps = (info) => (info.steps ?? []).map((step) => `${step.id}:${step.status}${step.code ? `(${step.code})` : ''}`);
async function waitFor(check, timeout, what) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}

(async () => {
  const results = { host: alias, sudo: docker('sh', '-c', 'sudo --version | head -1'), sudoers: docker('sh', '-c', 'cat /etc/sudoers.d/railyard-linger'), lingerBefore: linger() };
  const root = fs.mkdtempSync(join(os.tmpdir(), 'ry-sudo-linger-'));
  const env = { PATH: process.env.PATH, HOME: root, RAILYARD_SSH_CONFIG: config };
  fs.mkdirSync(join(root, 'sessions'));
  const store = new SessionStore({ dir: join(root, 'sessions') });
  store.load();
  const localServer = new LocalServer({ env, executablePath: join(root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: root, localServer, store, relay: buildRelay(), env, emit: () => {} });
  registry.load();
  const terminals = new TerminalService({ env, emit: (_owner, event) => {
    if (event.type === 'data') output.push(event.data);
    if (event.type === 'exit') exit = event;
  } });
  const output = [];
  let exit = null;
  try {
    assert.equal(results.lingerBefore, 'no');
    let info = await registry.add(alias, 'Linger host');
    const id = info.id;
    results.add = { status: info.status, code: info.code, steps: steps(info) };
    assert.equal(info.code, 'linger');
    // The one-click fix first: refused without sudo, so the assisted command is offered.
    results.oneClick = await registry.enableLinger(id);
    assert.equal(results.oneClick.enabled, false);
    // The window's button: the handler opens the command in a terminal here.
    const assist = createAssistHandlers({ terminals, hosts: registry, home: root });
    const owner = {};
    const opened = await assist['hosts:open-fix-terminal'](owner, id, 'sudo_linger', 100, 30);
    results.ran = opened.command.replace(config, '<temp ssh config>');
    await waitFor(() => exit, 30_000, 'the sudo command to exit');
    results.exitCode = exit.exitCode;
    results.terminalShowed = stripAnsi(output.join('')).replace(/\r/gu, '').split('\n').filter((line) => line.trim()).slice(0, 10);
    // The setup ran again after the exit: the linger step passes and the host connects.
    await sleep(500);
    await waitFor(() => !registry.hosts.get(id).connecting && registry.list().find((host) => host.id === id).status !== 'connecting', 120_000, 'the setup to run again');
    info = registry.list().find((host) => host.id === id);
    results.after = { status: info.status, code: info.code, steps: steps(info) };
    results.lingerAfter = linger();
    assert.equal(results.exitCode, 0);
    assert.equal(results.lingerAfter, 'yes');
    assert.ok(info.steps?.some((step) => step.id === 'linger' && step.status === 'ok'), 'the linger step passes');
  } catch (error) {
    results.error = String(error?.stack ?? error).split('\n').slice(0, 5).join('\n');
  } finally {
    await registry.close().catch(() => {});
    await terminals.closeAll().catch(() => {});
    try { docker('sh', '-c', 'pkill -u railyard -f "[r]ailyard-relay"; loginctl disable-linger railyard; true'); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
    console.log(JSON.stringify(results, null, 2));
    process.exit(results.error ? 1 : 0);
  }
})();
