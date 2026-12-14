// Real-Pi end-to-end check (S3.2, H6.3, T5.4, the side panel's "End-to-end check with real Pi"
// and H5's assisted Pi sign-in), through Railyard's own HostRegistry, RemoteTerminals,
// terminals:*, git:* and hosts:open-fix-terminal handlers, with real ssh and a REAL Pi
// provider on the host.
//   node tests/real-ssh/real-pi-e2e.cjs <container> <ip>
// The container must be new: image railyard-fresh-host:24.04 (only sshd, curl and the user
// `railyard`), on a Docker network this computer reaches. This script makes its own key pair,
// a throwaway ssh config and an EMPTY known_hosts in a temporary folder.
//
// The Pi setup copied to the host is this computer's real one: the local end of the copy is
// ~/.pi/agent (read only, through Railyard's own copy code) and the provider variables
// AZURE_OPENAI_API_KEY / AZURE_OPENAI_BASE_URL of this process's environment. Only the `azure`
// rows are checked. No other variable of this computer reaches the registry (no ANTHROPIC_*,
// for example), and this computer's Pi is only ever run in temporary folders by the copy's own
// code. ~/.pi and ~/.ssh here are hashed before and after.
//
// Real prompts (each a one-liner): one chat reply, one small edit, one AI commit message.
// Nothing secret is printed: the results are checked for the key and the base URL before they
// are printed, and the console of Railyard's code is captured and checked too. Pi's replies are
// shown only as their length and whether they contain "ok". The key is deleted from the host at
// the end (with ~/.pi there); remove the container afterwards.
//
// Environment: REALPI_MODEL (default azure/gpt-6.2-sol), REALPI_LOGIN_PROVIDER (the account
// provider for the assisted sign-in when the app offers none, default openai-codex), REALPI_WAIT_S (terminal restart pause,
// default 10).
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { HostRegistry } = require('../../electron/hosts.cjs');
const { LocalServer } = require('../../electron/local-server.cjs');
const { SessionStore } = require('../../electron/session-store.cjs');
const { RemoteTerminals } = require('../../electron/remote-terminals.cjs');
const { createTerminalHandlers } = require('../../electron/terminal-handlers.cjs');
const { createGitHandlers, createCommitMessageHandlers } = require('../../electron/git-handlers.cjs');
const { createAssistHandlers } = require('../../electron/host-assist.cjs');
const { TerminalService } = require('../../runner/terminal.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [container, ip] = process.argv.slice(2);
if (!container || !ip) throw new Error('usage: real-pi-e2e.cjs <container> <ip>');
const MODEL = process.env.REALPI_MODEL || 'azure/gpt-6.2-sol';
const LOGIN_PROVIDER = process.env.REALPI_LOGIN_PROVIDER || 'openai-codex';
const RESTART_WAIT_MS = Number(process.env.REALPI_WAIT_S || 10) * 1000;
const tag = randomBytes(4).toString('hex');
const WORK = `realpi-work-${tag}`;
const ORIGIN = `realpi-origin-${tag}.git`;
const REAL_AGENT = join(os.homedir(), '.pi', 'agent');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (value) => createHash('sha256').update(value).digest('hex');
const dockerRoot = (command) => execFileSync('docker', ['exec', container, 'sh', '-c', command], { encoding: 'utf8' }).trim();
const asUser = (command) => execFileSync('docker', ['exec', '-u', 'railyard', container, 'sh', '-c', command], { encoding: 'utf8' }).trim();
const steps = (info) => (info.steps ?? []).map((step) => `${step.id}:${step.status}${step.code ? `(${step.code})` : ''}`);
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]/gu, '');
const lastTick = (text) => Math.max(0, ...[...text.matchAll(/tick-(\d+)/gu)].map((match) => Number(match[1])));

// The secrets this run may handle: they must appear in no output. Read in memory only.
const secrets = (() => {
  const values = [process.env.AZURE_OPENAI_API_KEY, process.env.AZURE_OPENAI_BASE_URL];
  try {
    const auth = JSON.parse(fs.readFileSync(join(REAL_AGENT, 'auth.json'), 'utf8'));
    for (const entry of Object.values(auth)) for (const field of ['key', 'access', 'refresh']) if (typeof entry?.[field] === 'string') values.push(entry[field]);
  } catch {}
  return values.filter((value) => typeof value === 'string' && value.length >= 8);
})();
const leaks = (text) => secrets.filter((secret) => text.includes(secret)).length;

async function waitFor(check, timeout, what) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}

const hashFile = (path) => { try { return sha(fs.readFileSync(path)); } catch { return 'missing'; } };
const localPiFiles = () => ['auth.json', 'settings.json', 'models.json', 'models-store.json'].map((name) => `${name}:${hashFile(join(REAL_AGENT, name)).slice(0, 16)}`);
const localSshFiles = () => ['known_hosts', 'config', 'authorized_keys', 'id_ed25519', 'id_rsa'].map((name) => hashFile(join(os.homedir(), '.ssh', name))).join(' ');

const results = { container, ip, model: MODEL, prompts: 0, userActions: [] };

(async () => {
  assert.ok(process.env.AZURE_OPENAI_API_KEY || secrets.length, 'an Azure key is needed');
  const piBefore = localPiFiles();
  const sshBefore = localSshFiles();
  const root = fs.mkdtempSync(join(os.tmpdir(), 'ry-realpi-'));
  const identity = join(root, 'id');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'railyard-realpi', '-f', identity]);
  const knownHosts = join(root, 'known_hosts');
  fs.writeFileSync(knownHosts, '');
  const config = join(root, 'ssh_config');
  fs.writeFileSync(config, `Host ${container}\n  HostName ${ip}\n  User railyard\n  IdentityFile ${identity}\n  IdentitiesOnly yes\n  IdentityAgent none\n  UserKnownHostsFile ${knownHosts}\n  StrictHostKeyChecking yes\n  GlobalKnownHostsFile /dev/null\n`);
  process.env.RAILYARD_SSH_CONFIG = config;
  execFileSync('docker', ['exec', '-i', container, 'sh', '-c', 'cat > /home/railyard/.ssh/authorized_keys && chown railyard:railyard /home/railyard/.ssh/authorized_keys && chmod 600 /home/railyard/.ssh/authorized_keys'], { input: fs.readFileSync(`${identity}.pub`) });
  results.freshHost = { os: dockerRoot('. /etc/os-release; echo "$PRETTY_NAME $(uname -m)"'), node: dockerRoot('command -v node || echo none'), pi: dockerRoot('command -v pi || echo none') };
  assert.equal(results.freshHost.node, 'none');
  assert.equal(results.freshHost.pi, 'none');

  // This computer: its real Pi (run only by the copy's own code, in temporary folders) and only
  // the Azure variables. The local runner's own agent folder is an empty temporary one.
  const localPi = execFileSync('sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).trim();
  const runnerAgent = join(root, 'runner-agent');
  fs.mkdirSync(runnerAgent, { mode: 0o700 });
  const azure = Object.fromEntries(['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_BASE_URL'].filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
  const env = { PATH: process.env.PATH, HOME: root, RAILYARD_SSH_CONFIG: config, ...azure };
  const runnerEnv = { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: runnerAgent };
  const relay = buildRelay();
  const output = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  for (const name of Object.keys(original)) console[name] = (...args) => { output.push(args.join(' ')); };

  // One "Railyard": a registry on the data folder `data`, with the panel's handlers.
  const launch = () => {
    fs.mkdirSync(join(root, 'sessions'), { recursive: true });
    fs.mkdirSync(join(root, 'data'), { recursive: true });
    const store = new SessionStore({ dir: join(root, 'sessions') });
    store.load();
    const events = [];
    const localServer = new LocalServer({ env: runnerEnv, executablePath: localPi, store, emit: () => {} });
    const registry = new HostRegistry({ dir: join(root, 'data'), localServer, store, relay, env, emit: (event) => events.push(event), localAgentDir: REAL_AGENT });
    registry.load();
    const inbox = new Map();
    const remote = new RemoteTerminals({ hosts: registry, emit: (owner, event) => inbox.get(owner)?.push(event) });
    const handlers = createTerminalHandlers({ terminals: { open() { throw new Error('local'); } }, store, server: localServer, remote });
    const git = createGitHandlers({ store, server: localServer, hosts: registry });
    const messages = createCommitMessageHandlers({ store, server: localServer, hosts: registry });
    const window = () => {
      const owner = {};
      const queue = [];
      inbox.set(owner, queue);
      let text = '';
      const timer = setInterval(() => {
        for (const event of queue.splice(0)) {
          if (event.type === 'data') { text += event.data; handlers['terminals:ack'](owner, event.terminalId, event.data.length).catch(() => {}); }
          if (event.type === 'replay') text = event.data;
        }
      }, 5);
      return { owner, text: () => text, stop: () => clearInterval(timer) };
    };
    return { registry, store, events, handlers, git, messages, window };
  };

  // A real prompt; resolves with Pi's reply text once the turn settles.
  const ask = async (rail, sessionId, message) => {
    const turnId = `turn-${randomBytes(4).toString('hex')}`;
    results.prompts += 1;
    const accepted = await rail.registry.prompt({ sessionId, turnId, message, modelId: MODEL, thinkingLevel: 'low' });
    assert.equal(accepted.accepted, true, 'the prompt was accepted');
    const settled = await waitFor(() => rail.events.find((event) => event.type === 'settled' && event.turnId === turnId), 180_000, 'the turn to settle');
    const reply = rail.events.filter((event) => event.type === 'text' && event.turnId === turnId).map((event) => event.text).join('');
    return { settled, reply };
  };

  let first;
  let second;
  let assistTerminals;
  const started = Date.now();
  const at = () => Math.round((Date.now() - started) / 1000);
  try {
    first = launch();
    // 1. Add the host: setup stops at the host key. The user checks and trusts it.
    let info = await first.registry.add(container, 'Real Pi host');
    const id = info.id;
    results.add = { seconds: at(), code: info.code, steps: steps(info) };
    assert.equal(info.code, 'host_key');
    const scan = await first.registry.scanHostKey(id);
    const hostPrints = dockerRoot('for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done').split('\n').map((line) => line.split(' ')[1]).sort();
    assert.deepEqual(scan.keys.map((key) => key.fingerprint).sort(), hostPrints);
    results.userActions.push('Trust and connect (host key)');
    info = (await first.registry.acceptHostKey(id)).host;
    const signIn = info.steps?.find((step) => step.id === 'pi_signin');
    results.afterHostKey = { seconds: at(), status: info.status, code: info.code, steps: steps(info), offered: signIn?.action?.label, secondary: signIn?.action?.secondary?.command };
    // A fresh real Pi has no provider at all, so it lists no models (pi_no_models); a Pi with
    // a provider but no sign-in would say pi_signin.
    assert.ok(['pi_signin', 'pi_no_models'].includes(info.code), JSON.stringify(results.afterHostKey));
    results.recorded = { node: first.registry.remote(id).record.node?.version, pi: first.registry.remote(id).record.pi?.version };

    // 2. H5, for real: the assisted "pi auth login <provider>" in a terminal here (node-pty, real
    // ssh -t), opened by the window's handler. Read what it shows, then Ctrl-C: nothing typed.
    const assistOutput = [];
    let assistExit = null;
    assistTerminals = new TerminalService({ env: { PATH: process.env.PATH, HOME: root }, emit: (_owner, event) => {
      if (event.type === 'data') assistOutput.push(event.data);
      if (event.type === 'exit') assistExit = event;
    } });
    let afterAssist = null;
    const assist = createAssistHandlers({ terminals: assistTerminals, home: root, hosts: {
      assistedCommand: (hostId, fix) => first.registry.assistedCommand(hostId, fix),
      afterAssist: (hostId, fix, exitCode) => { afterAssist = { fix, exitCode }; first.registry.afterAssist(hostId, fix, exitCode); },
    } });
    const owner = {};
    let opened;
    try {
      opened = await assist['hosts:open-fix-terminal'](owner, id, 'pi_login', 100, 30);
      results.piLogin = { via: 'hosts:open-fix-terminal' };
    } catch (error) {
      // pi_no_models: the app offers no sign-in (no provider to name). Build the same command
      // with the same code (SshHost.assistedCommand → host-assist) for the account provider the
      // copy dialog names for a sign-in (openai-codex here), and open it the same way.
      const host = first.registry.remote(id);
      const command = await first.registry.makeSsh(host.sshOptions()).assistedCommand('pi_login', { provider: LOGIN_PROVIDER, piPath: host.record.pi?.path ?? null, nodePath: host.record.node?.path ?? null });
      const { terminalId } = await assistTerminals.open({ owner, cwd: root, cols: 100, rows: 30, command: { file: command.file, args: command.args }, onExit: ({ exitCode }) => { afterAssist = { fix: 'pi_login', exitCode }; } });
      opened = { terminalId, command: command.display };
      results.piLogin = { via: `SshHost.assistedCommand + TerminalService.open (the handler said: ${error.message})` };
    }
    results.piLogin.command = opened.command.replace(config, '<temp ssh config>');
    const shown = () => stripAnsi(assistOutput.join('')).replace(/\r/gu, '');
    await waitFor(() => shown().trim().length > 20, 30_000, 'pi auth login to show something').catch(() => {});
    await sleep(3000);
    // A sign-in URL is shown without its query (state and code challenge).
    results.piLogin.shown = shown().replace(/(https?:\/\/[^\s?]+)\?\S+/gu, '$1?…').split('\n').map((line) => line.trimEnd()).filter(Boolean).slice(0, 25);
    assistTerminals.write(owner, opened.terminalId, '\x03');
    await waitFor(() => assistExit, 15_000, 'pi auth login to exit after Ctrl-C').catch(() => {});
    if (!assistExit) {
      assistTerminals.write(owner, opened.terminalId, '\x03');
      await waitFor(() => assistExit, 10_000, 'pi auth login to exit after a second Ctrl-C').catch(() => {});
    }
    results.piLogin.exitCode = assistExit?.exitCode ?? 'still running';
    results.piLogin.afterAssist = afterAssist;
    // The setup ran again after the exit: let it finish (still pi_signin).
    await sleep(500);
    await waitFor(() => !first.registry.hosts.get(id).connecting, 120_000, 'the setup to run again');
    info = first.registry.list().find((host) => host.id === id);
    if (info.status === 'connecting') await waitFor(() => first.registry.list().find((host) => host.id === id).status !== 'connecting', 120_000, 'the setup');
    info = first.registry.list().find((host) => host.id === id);
    results.piLogin.hostAfter = { status: info.status, code: info.code };
    results.piLogin.hostHasNoKey = asUser('[ -f ~/.pi/agent/auth.json ] && cat ~/.pi/agent/auth.json || echo "{}"') === '{}' || !leaks(asUser('cat ~/.pi/agent/auth.json 2>/dev/null || true'));

    // 3. S3: copy this computer's real Pi setup, azure rows only.
    const plan = await first.registry.planPiSetupCopy(id, 'to_host');
    results.planRows = plan.providers.map(({ provider, part, status, checkable, checked }) => ({ provider, part, status, checkable, checked }));
    results.planSelection = { status: plan.selection.status, models: plan.selection.models, defaultDecision: plan.selection.defaultDecision };
    const azureRows = plan.providers.filter((row) => row.provider === 'azure' && row.checkable).map((row) => row.id);
    assert.ok(azureRows.includes('azure/key'), 'the azure key is offered');
    results.userActions.push(`Copy (Pi setup from this computer: ${azureRows.join(', ')})`);
    const copy = await first.registry.applyPiSetupCopy(plan.token, { providers: azureRows, selection: plan.selection.defaultDecision });
    results.copy = { added: copy.providers?.added, replaced: copy.providers?.replaced, leftOut: copy.providers?.leftOut?.map?.((item) => `${item.provider ?? item.id}:${item.reason}`), selection: copy.selection?.outcome, refresh: copy.refresh };
    info = first.registry.list().find((host) => host.id === id);
    results.connected = { seconds: at(), status: info.status, steps: steps(info) };
    assert.equal(info.status, 'connected', JSON.stringify(results.connected));

    // What landed on the host: the key (compared, never shown), the base URL, the selection.
    const hostAuth = JSON.parse(asUser('cat ~/.pi/agent/auth.json'));
    results.hostAuth = { providers: Object.keys(hostAuth), azureKeyMatches: secrets.includes(hostAuth.azure?.key) };
    assert.ok(results.hostAuth.azureKeyMatches);
    const hostModels = JSON.parse(asUser('cat ~/.pi/agent/models.json 2>/dev/null || echo "{}"'));
    results.hostModels = { providers: Object.keys(hostModels.providers ?? {}), azureBaseUrlMatches: hostModels.providers?.azure?.baseUrl === process.env.AZURE_OPENAI_BASE_URL, azureModels: hostModels.providers?.azure?.models?.length ?? 0 };
    const hostSettings = JSON.parse(asUser('cat ~/.pi/agent/settings.json 2>/dev/null || echo "{}"'));
    results.hostSelection = { enabledModels: hostSettings.enabledModels ?? null, defaultProvider: hostSettings.defaultProvider ?? null, defaultModel: hostSettings.defaultModel ?? null };
    results.modes = asUser('stat -c "%a %n" ~/.pi/agent ~/.pi/agent/*.json').split('\n');
    const runtime = await first.registry.inspect(id);
    const catalog = new Set(runtime.models.map((model) => model.id));
    results.catalog = { status: runtime.status, models: runtime.models.length, azure: runtime.models.filter((model) => model.provider === 'azure').length, hasModel: catalog.has(MODEL) };
    assert.ok(catalog.has(MODEL), `${MODEL} is in the host's model list`);
    const unknown = (hostSettings.enabledModels ?? []).filter((model) => !catalog.has(model));
    if (hostSettings.defaultProvider && hostSettings.defaultModel && !catalog.has(`${hostSettings.defaultProvider}/${hostSettings.defaultModel}`)) unknown.push(`default ${hostSettings.defaultProvider}/${hostSettings.defaultModel}`);
    results.selectionUnknownModels = unknown;
    results.piAuthCheck = JSON.parse(asUser(`PATH=${first.registry.remote(id).record.node.path.replace(/\/node$/u, '')}:$PATH ${first.registry.remote(id).record.pi.path} auth check --json --provider azure`)).status;

    // 4. A remote session in a new folder there, and one real prompt.
    asUser(`mkdir -p ~/${WORK}`);
    const sessionId = `realpi-${tag}`;
    const session = await first.registry.startSession({ sessionId, hostId: id, cwd: `~/${WORK}`, modelId: MODEL, thinkingLevel: 'low' });
    results.session = { cwd: session.cwd };
    // The window shows this session (keeps its host connected, as in the app).
    first.registry.openSession(sessionId, id);
    const hello = await ask(first, sessionId, 'Reply with the word ok and nothing else.');
    results.prompt1 = { failed: hello.settled.failed, aborted: hello.settled.aborted, error: hello.settled.errorMessage ? `${hello.settled.errorMessage.slice(0, 200)}` : undefined, replyLength: hello.reply.length, saysOk: /\bok\b/iu.test(hello.reply) };
    assert.ok(!hello.settled.failed && hello.reply.trim().length > 0, JSON.stringify(results.prompt1));

    // 5. The side panel with real Pi: a git repository in the session's folder with a bare origin
    // on the host (git installed by the host's owner, here docker exec as root).
    dockerRoot('command -v git >/dev/null || (apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git >/dev/null)');
    results.git = asUser('git --version');
    asUser(`set -e; cd ~; git init -q --bare ${ORIGIN}; cd ${WORK}; git init -q -b main; git config user.name 'Host User'; git config user.email host@example.com;
      printf 'hello from the host\\n' > README.md; git add -A; git commit -q -m Initial; git remote add origin ~/${ORIGIN}; git push -q -u origin main`);
    const edit = await ask(first, sessionId, 'In README.md, change the word hello to hi. Change nothing else, then reply with the word ok.');
    results.prompt2 = { failed: edit.settled.failed, replyLength: edit.reply.length, saysOk: /\bok\b/iu.test(edit.reply), readme: asUser(`cat ~/${WORK}/README.md`) };
    assert.equal(results.prompt2.readme, 'hi from the host');
    const status = await first.git['git:status'](sessionId);
    const diff = await first.git['git:diff'](sessionId, 'uncommitted');
    results.diffTab = { repo: status.repo, branch: status.branch, upstream: status.upstream, changes: status.changes, files: diff.files.map((file) => file.path), showsEdit: JSON.stringify(diff).includes('hi from the host') && JSON.stringify(diff).includes('hello from the host') };
    assert.ok(results.diffTab.showsEdit && status.changes === 1);

    // T5.4: "Let AI write it" by Pi on the host, through the relay (one call).
    results.prompts += 1;
    const { message } = await first.messages['git:commit-message']({}, sessionId, `request-${tag}`);
    results.aiMessage = { firstLine: message.split('\n')[0], lines: message.split('\n').length };
    assert.ok(message.trim());
    results.commit = (await first.git['git:commit'](sessionId, message)).result;
    assert.equal(asUser(`cd ~/${WORK} && git log -1 --format=%B`), message.trim());
    const unpushed = await first.git['git:diff'](sessionId, 'unpushed');
    const pushed = await first.git['git:push'](sessionId);
    results.push = { unpushed: unpushed.commits.length, result: pushed.result, originMatches: asUser(`git -C ~/${ORIGIN} rev-parse main`) === asUser(`cd ~/${WORK} && git rev-parse HEAD`) };
    assert.ok(results.push.originMatches && pushed.result === 'pushed');

    // A remote terminal with a counter survives quitting Railyard (the registry closes) and is
    // still counting when a new one reattaches.
    const win = first.window();
    const { terminalId } = await first.handlers['terminals:open'](win.owner, sessionId, 100, 30);
    await first.handlers['terminals:input'](win.owner, terminalId, 'for i in $(seq 1000); do echo "tick-$i"; sleep 1; done\r');
    await waitFor(() => lastTick(win.text()) >= 3, 20_000, 'ticks');
    const tickAtQuit = lastTick(win.text());
    win.stop();
    await first.registry.close();
    first = null;
    await sleep(RESTART_WAIT_MS);
    second = launch();
    if (!second.store.get(sessionId)) second.store.createSession({ id: sessionId, host: { kind: 'ssh', id }, title: 'Real Pi', cwd: session.cwd, modelId: MODEL, effort: 'low', state: 'idle' });
    second.registry.openSession(sessionId, id);
    await second.registry.connect(id);
    const listed = await second.handlers['terminals:list']({}, sessionId);
    const back = second.window();
    const attached = await second.handlers['terminals:attach'](back.owner, sessionId, terminalId);
    const replayedTick = lastTick(attached.data);
    await waitFor(() => lastTick(back.text()) > replayedTick + 1, 10_000, 'more ticks');
    results.terminal = { listed: listed.terminals.some((entry) => entry.terminalId === terminalId), tickAtQuit, pauseSeconds: RESTART_WAIT_MS / 1000, replayedTick, liveTick: lastTick(back.text()), stillCounting: replayedTick >= tickAtQuit + RESTART_WAIT_MS / 1000 - 2 };
    assert.ok(results.terminal.listed && results.terminal.stillCounting, JSON.stringify(results.terminal));
    await second.handlers['terminals:close'](back.owner, terminalId);
    back.stop();

    // Nothing secret in relay.log, hosts.json, the console or the results.
    results.secretsClean = {
      relayLog: !leaks(asUser('cat ~/.railyard/relay/relay.log 2>/dev/null || true')),
      hostsJson: !leaks(fs.readFileSync(join(root, 'data', 'hosts.json'), 'utf8')),
      console: !leaks(output.join('\n')),
    };
    assert.ok(Object.values(results.secretsClean).every(Boolean), JSON.stringify(results.secretsClean));
  } catch (error) {
    results.error = String(error?.stack ?? error).split('\n').slice(0, 6).join('\n');
  } finally {
    for (const rail of [first, second]) await rail?.registry.close().catch(() => {});
    await assistTerminals?.closeAll().catch(() => {});
    // The key leaves the host with ~/.pi; the test folders too.
    try { asUser(`pkill -f "[r]ailyard-relay"; rm -rf ~/.pi ~/${WORK} ~/${ORIGIN}; true`); } catch {}
    try { results.hostPiRemoved = asUser('[ -e ~/.pi ] && echo present || echo absent') === 'absent'; } catch {}
    fs.rmSync(root, { recursive: true, force: true });
    Object.assign(console, original);
    results.totalSeconds = at();
    results.localPiUnchanged = JSON.stringify(localPiFiles()) === JSON.stringify(piBefore);
    results.localSshUnchanged = localSshFiles() === sshBefore;
    if (!results.localPiUnchanged || !results.localSshUnchanged) results.error = `${results.error ?? ''}\nlocal ~/.pi or ~/.ssh changed`;
    let printed = JSON.stringify(results, null, 2);
    if (leaks(printed)) printed = JSON.stringify({ error: 'the results held a secret; not printed', prompts: results.prompts });
    console.log(printed);
    if (output.length && !leaks(output.join('\n'))) console.error(output.slice(-15).join('\n'));
    process.exit(results.error ? 1 : 0);
  }
})();
