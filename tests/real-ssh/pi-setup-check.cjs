// S3/S4 real check: copy an API-key provider and the model selection from a temporary local
// Pi folder to a host whose real Pi has no credentials, through Railyard's own HostRegistry.
//   node tests/real-ssh/pi-setup-check.cjs <config folder> <host>
// The key is a marker, not a real key, so `pi auth check` can say ready but no prompt is sent.
// Everything copied is deleted from the host afterwards. ~/.pi and ~/.ssh here are never used.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { HostRegistry } = require('../../electron/hosts.cjs');
const { LocalServer } = require('../../electron/local-server.cjs');
const { SessionStore } = require('../../electron/session-store.cjs');
const { buildRelay } = require('../../scripts/build-relay.cjs');

const [configDir, alias] = process.argv.slice(2);
process.env.RAILYARD_SSH_CONFIG = join(configDir, 'ssh_config');
const MARKER = `sk-RAILYARD-MARKER-${randomBytes(8).toString('hex')}`;
const REFRESH = `sk-RAILYARD-MARKER-refresh-${randomBytes(8).toString('hex')}`;
const docker = (command) => execFileSync('docker', ['exec', '-u', 'railyard', alias, 'sh', '-c', command], { encoding: 'utf8' }).trim();
const results = {};

(async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'railyard-pisetup-real-'));
  const localAgentDir = join(root, 'agent');
  fs.mkdirSync(localAgentDir, { mode: 0o700 });
  fs.writeFileSync(join(localAgentDir, 'auth.json'), JSON.stringify({
    openai: { type: 'api_key', key: MARKER },
    'openai-codex': { type: 'oauth', access: `${MARKER}-access`, refresh: REFRESH, expires: 9_999_999_999_999 },
  }), { mode: 0o600 });
  fs.writeFileSync(join(localAgentDir, 'settings.json'), JSON.stringify({ enabledModels: ['openai/gpt-4o-mini'], defaultProvider: 'openai', defaultModel: 'gpt-4o-mini' }), { mode: 0o600 });
  const env = { PATH: process.env.PATH, HOME: root, RAILYARD_SSH_CONFIG: join(configDir, 'ssh_config'), PI_CODING_AGENT_DIR: localAgentDir };
  const store = new SessionStore({ dir: join(root, 'sessions') });
  fs.mkdirSync(join(root, 'sessions'));
  store.load();
  const localServer = new LocalServer({ env, executablePath: join(root, 'no-local-pi'), store, emit: () => {} });
  const registry = new HostRegistry({ dir: root, localServer, store, relay: buildRelay(), env, emit: () => {}, localAgentDir });
  registry.load();
  const output = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  for (const name of Object.keys(original)) console[name] = (...args) => { output.push(args.join(' ')); };
  try {
    docker('pkill -f "[r]ailyard-relay"; rm -rf ~/.railyard ~/.pi; true');
    results.before = JSON.parse(docker('pi auth check --json --provider openai || true'));
    const host = await registry.add(alias, 'Container').catch((error) => ({ error: error.code }));
    results.added = host.error ?? host.status;
    const id = registry.list().find((entry) => entry.alias === alias).id;
    const plan = await registry.planPiSetupCopy(id, 'to_host');
    results.planRows = plan.providers.map(({ id: provider, status, checked }) => ({ provider, status, checked }));
    const result = await registry.applyPiSetupCopy(plan.token, { providers: plan.providers.filter((row) => row.checked).map((row) => row.id), selection: plan.selection.defaultDecision });
    results.applied = { added: result.providers.added, selection: result.selection.outcome, refresh: result.refresh.status };
    results.after = JSON.parse(docker('pi auth check --json --provider openai || true'));
    assert.equal(results.after.status, 'ready');
    const remoteFiles = docker('cat ~/.pi/agent/auth.json ~/.pi/agent/settings.json; stat -c "%a %n" ~/.pi/agent ~/.pi/agent/auth.json ~/.pi/agent/settings.json');
    results.modes = remoteFiles.split('\n').filter((line) => /^\d{3} /u.test(line));
    assert.ok(remoteFiles.includes(MARKER), 'the API key arrived');
    assert.ok(!remoteFiles.includes(REFRESH) && !remoteFiles.includes(`${MARKER}-access`), 'no account token arrived');
    assert.ok(!docker('cat ~/.railyard/relay/relay.log 2>/dev/null || true').includes(MARKER), 'relay.log has no key');
    assert.ok(!JSON.stringify(plan).includes(MARKER) && !JSON.stringify(result).includes(MARKER), 'plan and result have no key');
    results.consoleClean = !output.join('\n').includes(MARKER);
    assert.ok(results.consoleClean);
  } finally {
    for (const name of Object.keys(original)) console[name] = original[name];
    await registry.close();
    docker('pkill -f "[r]ailyard-relay"; rm -rf ~/.pi ~/.railyard; true');
    results.cleanedUp = docker('ls -a ~ | grep -c "^.pi$" || true') === '0';
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(JSON.stringify(results, null, 2));
})().catch((error) => { console.error(error); process.exitCode = 1; });
