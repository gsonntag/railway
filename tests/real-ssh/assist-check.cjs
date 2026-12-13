// H5 real-SSH check: a refused key fixed with ssh-copy-id in a local terminal, through Railyard's
// own code (SshHost, host-setup, host-assist, TerminalService with node-pty), with the real ssh
// and ssh-copy-id on this computer and a password-only user on a throwaway container.
//   node tests/real-ssh/assist-check.cjs <container> <ip>
// In the container (docker exec, as root): a new user with a random password and no authorized
// key, and an sshd drop-in that allows passwords for that user only. On this computer: a
// temporary HOME with a new key pair, a temporary ssh config and known_hosts (never ~/.ssh,
// hashed before and after), and no SSH agent.
//   1. The checks stop at the sign-in step, which offers "ssh-copy-id -F <config> <alias>".
//   2. The button's handler opens it in a terminal (a real PTY). This harness, playing the user
//      at the window, types the password when ssh-copy-id asks. Host setup's code only opened
//      the terminal (recorded): it never wrote to it and got only the exit code.
//   3. ssh-copy-id exits 0, the key is in the user's authorized_keys, and setup runs again: the
//      sign-in step passes and the host connects (the full setup, as far as Pi's sign-in).
// Everything made in the container is removed afterwards.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { SshHost } = require('../../electron/ssh-host.cjs');
const { runSetup } = require('../../electron/host-setup.cjs');
const { createAssistHandlers } = require('../../electron/host-assist.cjs');
const { TerminalService } = require('../../runner/terminal.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [container = 'railyard-fresh1', ip = '172.29.0.20'] = process.argv.slice(2);
const USER = 'pwuser';
const hashFile = (path) => { try { return createHash('sha256').update(fs.readFileSync(path)).digest('hex'); } catch { return 'missing'; } };
const dockerSh = (script, input) => execFileSync('docker', ['exec', '-i', container, 'sh', '-c', script], { encoding: 'utf8', ...(input ? { input } : {}) });
const step = (result, id) => result.steps.find((item) => item.id === id);
const waitFor = async (predicate, ms, what) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

async function main() {
  const realSsh = join(os.homedir(), '.ssh');
  const realBefore = ['known_hosts', 'config', 'authorized_keys'].map((name) => hashFile(join(realSsh, name)));
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'ry-h5-assist-'));
  const home = join(dir, 'home');
  fs.mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'railyard-h5-check', '-f', join(home, '.ssh', 'id_ed25519')]);
  const publicKey = fs.readFileSync(join(home, '.ssh', 'id_ed25519.pub'), 'utf8').trim();
  const knownHosts = join(dir, 'known_hosts');
  fs.writeFileSync(knownHosts, `${ip} ${dockerSh('cat /etc/ssh/ssh_host_ed25519_key.pub').trim().split(' ').slice(0, 2).join(' ')}\n`);
  const config = join(dir, 'ssh_config');
  const alias = 'pw-fresh1';
  fs.writeFileSync(config, `Host ${alias}\n  HostName ${ip}\n  User ${USER}\n  IdentityFile ${join(home, '.ssh', 'id_ed25519')}\n  IdentitiesOnly yes\n  IdentityAgent none\n  UserKnownHostsFile ${knownHosts}\n  StrictHostKeyChecking yes\n  GlobalKnownHostsFile /dev/null\n`);
  const password = randomBytes(12).toString('base64url');
  const env = { ...process.env, HOME: home };
  delete env.SSH_AUTH_SOCK;
  const results = { dir, alias };

  // The container: a password-only user.
  dockerSh(`id ${USER} >/dev/null 2>&1 && userdel -r ${USER} 2>/dev/null; useradd -m -s /bin/bash ${USER} && chpasswd`, `${USER}:${password}\n`);
  dockerSh(`printf 'Match User ${USER}\\n  PasswordAuthentication yes\\n' > /etc/ssh/sshd_config.d/railyard-h5-pw.conf && sshd -t && kill -HUP 1`);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  try {
    const make = () => new SshHost({ id: 'real', alias, relay: buildRelay(), configFile: config, env });
    // 1.
    const before = await runSetup(make(), { checksOnly: true });
    const signIn = step(before, 'sign_in');
    assert.equal(signIn.status, 'action');
    assert.equal(signIn.code, 'auth');
    assert.equal(signIn.action.id, 'copy_ssh_key');
    assert.equal(signIn.action.command, `ssh-copy-id -F ${config} ${alias}`);
    results.offered = signIn.action.command;
    results.methods = (await make().probe().catch((error) => error)).methods;

    // 2.
    const owner = {};
    const output = [];
    let exit = null;
    const terminals = new TerminalService({ env, emit: (to, event) => {
      if (event.type === 'data') output.push(event.data);
      if (event.type === 'exit') exit = event;
    } });
    const used = [];
    const spy = { open: (options) => { used.push(['open', Object.keys(options).sort()]); return terminals.open(options); } };
    let checked = null;
    const hosts = {
      assistedCommand: (_hostId, fix) => make().assistedCommand(fix),
      afterAssist: (_hostId, fix, exitCode) => { results.afterAssist = { fix, exitCode }; checked = make().connect().then((result) => result, (error) => error); },
    };
    const handlers = createAssistHandlers({ terminals: spy, hosts, home });
    const opened = await handlers['hosts:open-fix-terminal'](owner, '11111111-1111-4111-8111-111111111111', 'copy_ssh_key', 100, 30);
    results.ran = opened.command;
    await waitFor(() => /password:/u.test(output.join('')), 30_000, 'the password prompt');
    // The user types the password (this harness, at the window). Not Railyard's code.
    terminals.write(owner, opened.terminalId, `${password}\r`);
    await waitFor(() => exit, 60_000, 'ssh-copy-id to exit');
    results.exitCode = exit.exitCode;
    assert.equal(exit.exitCode, 0, output.join('').replace(password, '<password>'));
    assert.deepEqual(used, [['open', ['cols', 'command', 'cwd', 'onExit', 'owner', 'rows']]]);
    assert.ok(/Number of key\(s\) added: 1/u.test(output.join('')));

    // 3.
    const keys = dockerSh(`cat /home/${USER}/.ssh/authorized_keys`);
    assert.ok(keys.includes(publicKey), 'the key is on the host');
    await waitFor(() => checked, 1_000, 'the setup to run again');
    const result = await checked;
    results.after = result instanceof Error ? { code: result.code, message: result.message } : { connected: true };
    const after = await runSetup(make(), { checksOnly: true });
    assert.equal(step(after, 'sign_in').status, 'ok');
    results.stepsAfter = Object.fromEntries(after.steps.map((item) => [item.id, item.status]));
    await terminals.closeAll();
  } finally {
    // Put the container back: no user, no drop-in.
    dockerSh(`pkill -u ${USER} 2>/dev/null; sleep 1; userdel -r ${USER} 2>/dev/null; rm -f /etc/ssh/sshd_config.d/railyard-h5-pw.conf; sshd -t && kill -HUP 1; true`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(['known_hosts', 'config', 'authorized_keys'].map((name) => hashFile(join(realSsh, name))), realBefore, '~/.ssh untouched');
  results.realSshUnchanged = true;
  console.log(JSON.stringify(results, null, 2));
}

main().catch((error) => { console.error(error); process.exit(1); });
