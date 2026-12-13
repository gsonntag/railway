const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { summary, agentDir, envNames } = require('./pi-setup.cjs');

const execFileAsync = promisify(execFile);
// Every secret field in the fixtures holds this marker. No summary may contain it.
const MARKER = `sk-RAILYARD-MARKER-${randomBytes(8).toString('hex')}`;
const nonce = () => randomBytes(32).toString('hex');

// All agent folders live in one temporary root; the real ~/.pi is never touched.
let root;
test.before(async () => { root = await mkdtemp(join(tmpdir(), 'railyard-pi-setup-')); });
test.after(async () => { await rm(root, { recursive: true, force: true }); });

let folders = 0;
async function folder(files = {}) {
  const dir = join(root, `agent-${folders++}`);
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2), { mode: 0o600 });
  }
  return dir;
}

const auth = () => ({
  openai: { type: 'api_key', key: MARKER },
  'openai-codex': { type: 'oauth', access: `${MARKER}-access`, refresh: `${MARKER}-refresh`, expires: 1893456000000, accountId: 'acct' },
  groq: { type: 'api_key', key: '$GROQ_API_KEY' },
  vault: { type: 'api_key', key: `!pass show pi/vault ${MARKER}` },
  'cloudflare-workers-ai': { type: 'api_key', key: '${CF_KEY}', env: { CF_KEY: MARKER, CLOUDFLARE_ACCOUNT_ID: MARKER } },
  future: { type: 'device_code', token: MARKER },
});

const models = () => ({
  providers: {
    azure: {
      baseUrl: 'https://example.openai.azure.com/openai/v1',
      api: 'openai-responses',
      apiKey: MARKER,
      headers: { 'x-secret': MARKER },
      models: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }],
    },
    together: { baseUrl: 'https://api.together.xyz/v1', api: 'openai-completions', apiKey: 'Bearer $TOGETHER_TOKEN', models: [{ id: 'llama' }] },
    corp: { baseUrl: 'https://llm.corp.example/v1', api: 'openai-completions', apiKey: `!vault read ${MARKER}`, models: [] },
    escaped: { baseUrl: 'https://escaped.example/v1', api: 'openai-completions', apiKey: `$$${MARKER}`, models: [{ id: 'a' }] },
    ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', models: [{ id: 'qwen' }, { id: 'llama' }, { id: 'phi' }] },
  },
});

const settings = () => ({
  theme: 'dark',
  enabledModels: ['azure/gpt-5.4', 'openai/gpt-5.4*', 'ollama/qwen'],
  defaultProvider: 'azure',
  defaultModel: 'gpt-5.4',
  defaultThinkingLevel: 'high',
});

const fullSetup = () => ({ 'auth.json': auth(), 'models.json': models(), 'settings.json': settings() });
const byId = (result) => Object.fromEntries(result.providers.map((provider) => [provider.id, provider]));

test('acceptance 1: each fixture entry gets the right kind', async () => {
  const result = await summary(await folder(fullSetup()), nonce());
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.files, { auth: 'ok', models: 'ok', settings: 'ok' });
  const providers = byId(result);
  assert.equal(providers.openai.kind, 'api_key');
  assert.equal(providers.openai.keySource, 'auth');
  assert.equal(providers['openai-codex'].kind, 'account');
  assert.equal(providers.groq.kind, 'env');
  assert.deepEqual(providers.groq.envVars, ['GROQ_API_KEY']);
  assert.equal(providers.vault.kind, 'command');
  assert.equal(providers.future.kind, 'unknown');
  // A key whose variable is stored in the credential's own `env` object is a stored key.
  assert.equal(providers['cloudflare-workers-ai'].kind, 'api_key');
  // models.json keys: a literal, an env template, a !command, an escaped `$$`, and none.
  assert.equal(providers.azure.kind, 'api_key');
  assert.equal(providers.azure.keySource, 'models');
  assert.equal(providers.together.kind, 'env');
  assert.deepEqual(providers.together.envVars, ['TOGETHER_TOKEN']);
  assert.equal(providers.corp.kind, 'command');
  assert.equal(providers.escaped.kind, 'api_key');
  assert.equal(providers.ollama.kind, 'none');
  // Custom provider definitions and model counts.
  assert.deepEqual([providers.azure.custom, providers.azure.models], [true, 2]);
  assert.deepEqual([providers.ollama.custom, providers.ollama.models], [true, 3]);
  assert.deepEqual([providers.openai.custom, providers.openai.models], [false, 0]);
  assert.deepEqual(result.selection.enabledModels, ['azure/gpt-5.4', 'openai/gpt-5.4*', 'ollama/qwen']);
  assert.equal(result.selection.defaultProvider, 'azure');
  assert.equal(result.selection.defaultModel, 'gpt-5.4');
  assert.equal(result.selection.defaultThinkingLevel, 'high');
  assert.match(result.selection.fingerprint, /^[0-9a-f]{64}$/u);
});

test('auth.json takes precedence over a models.json apiKey, as in Pi', async () => {
  const dir = await folder({
    'auth.json': { azure: { type: 'oauth', access: MARKER, refresh: MARKER, expires: 1 } },
    'models.json': { providers: { azure: { baseUrl: 'https://x.example', apiKey: MARKER, models: [{ id: 'm' }] } } },
  });
  const { azure } = byId(await summary(dir, nonce()));
  assert.deepEqual([azure.kind, azure.keySource, azure.custom, azure.models], ['account', 'auth', true, 1]);
});

test('env names follow Pi template rules', () => {
  assert.deepEqual(envNames('$OPENAI_API_KEY'), ['OPENAI_API_KEY']);
  assert.deepEqual(envNames('Bearer ${TOKEN}-$OTHER.x'), ['TOKEN', 'OTHER']);
  assert.deepEqual(envNames('$$NOT_ENV and $!also'), []);
  assert.deepEqual(envNames('plain-key'), []);
  assert.deepEqual(envNames('${unterminated'), []);
});

test('acceptance 2: no summary contains a secret', async () => {
  const dirs = [
    await folder(fullSetup()),
    // Malformed files: Node's JSON errors quote the file, so they must never be passed on.
    await folder({ 'auth.json': `{"openai": {"type": "api_key", "key": "${MARKER}"`, 'models.json': `{ "providers": ${MARKER} }`, 'settings.json': `${MARKER}` }),
    // A key that only looks like an env template must not leak through its "variable names".
    await folder({ 'models.json': { providers: { odd: { baseUrl: 'https://x.example', apiKey: `$${MARKER.replaceAll('-', '_')}` } } } }),
  ];
  for (const dir of dirs) {
    const text = JSON.stringify(await summary(dir, nonce()));
    assert.ok(!text.includes(MARKER), `summary of ${dir} leaked the marker`);
    assert.ok(!text.includes(MARKER.replaceAll('-', '_')), `summary of ${dir} leaked the marker`);
    assert.ok(!text.includes('RAILYARD-MARKER') && !text.includes('RAILYARD_MARKER'));
  }
  // No base URLs or headers either.
  const text = JSON.stringify(await summary(dirs[0], nonce()));
  assert.ok(!text.includes('azure.com') && !text.includes('x-secret') && !text.includes('vault read'));
});

test('acceptance 3: fingerprints match identical providers and change with any key, baseUrl or model change', async () => {
  const shared = nonce();
  const first = byId(await summary(await folder(fullSetup()), shared));
  const second = byId(await summary(await folder(fullSetup()), shared));
  for (const id of Object.keys(first)) assert.equal(first[id].fingerprint, second[id].fingerprint, id);

  // Key order in the files doesn't matter.
  const reordered = models();
  reordered.providers.azure = Object.fromEntries(Object.entries(reordered.providers.azure).reverse());
  const third = byId(await summary(await folder({ ...fullSetup(), 'models.json': reordered }), shared));
  assert.equal(third.azure.fingerprint, first.azure.fingerprint);

  const changed = async (mutate) => {
    const files = fullSetup();
    mutate(files);
    return byId(await summary(await folder(files), shared));
  };
  const key = await changed((files) => { files['models.json'].providers.azure.apiKey = `${MARKER}x`; });
  assert.notEqual(key.azure.fingerprint, first.azure.fingerprint);
  assert.equal(key.ollama.fingerprint, first.ollama.fingerprint);
  const authKey = await changed((files) => { files['auth.json'].openai.key = `${MARKER}y`; });
  assert.notEqual(authKey.openai.fingerprint, first.openai.fingerprint);
  const baseUrl = await changed((files) => { files['models.json'].providers.azure.baseUrl = 'https://other.example/v1'; });
  assert.notEqual(baseUrl.azure.fingerprint, first.azure.fingerprint);
  const modelList = await changed((files) => { files['models.json'].providers.azure.models.push({ id: 'o4' }); });
  assert.notEqual(modelList.azure.fingerprint, first.azure.fingerprint);
  // A refreshed account token is not a difference: tokens are never copied.
  const refreshed = await changed((files) => { files['auth.json']['openai-codex'].access = 'rotated'; });
  assert.equal(refreshed['openai-codex'].fingerprint, first['openai-codex'].fingerprint);

  // The same provider with two nonces gives different fingerprints.
  const other = byId(await summary(await folder(fullSetup()), nonce()));
  for (const id of Object.keys(first)) assert.notEqual(first[id].fingerprint, other[id].fingerprint, id);
});

test('acceptance 3: the model selection fingerprint', async () => {
  const shared = nonce();
  const base = (await summary(await folder(fullSetup()), shared)).selection.fingerprint;
  const same = (await summary(await folder({ 'settings.json': { ...settings(), theme: 'light' } }), shared)).selection.fingerprint;
  assert.equal(same, base, 'unrelated settings do not change the selection fingerprint');
  const fewer = (await summary(await folder({ 'settings.json': { ...settings(), enabledModels: ['azure/gpt-5.4'] } }), shared)).selection.fingerprint;
  assert.notEqual(fewer, base);
  const level = (await summary(await folder({ 'settings.json': { ...settings(), defaultThinkingLevel: 'low' } }), shared)).selection.fingerprint;
  assert.notEqual(level, base);
  const otherNonce = (await summary(await folder(fullSetup()), nonce())).selection.fingerprint;
  assert.notEqual(otherNonce, base);
});

test('a short or missing nonce is refused', async () => {
  const dir = await folder(fullSetup());
  await assert.rejects(summary(dir, 'short'), TypeError);
  await assert.rejects(summary(dir), TypeError);
});

test('acceptance 4: missing files, an empty folder and malformed JSON give clear statuses', async () => {
  const missing = await summary(join(root, 'does-not-exist'), nonce());
  assert.equal(missing.status, 'missing');
  assert.deepEqual(missing.files, { auth: 'missing', models: 'missing', settings: 'missing' });
  assert.deepEqual(missing.providers, []);
  assert.equal(missing.selection.enabledModels, null);

  const empty = await summary(await folder(), nonce());
  assert.equal(empty.status, 'empty');
  assert.deepEqual(empty.files, { auth: 'missing', models: 'missing', settings: 'missing' });

  const onlyAuth = await summary(await folder({ 'auth.json': { openai: { type: 'api_key', key: MARKER } } }), nonce());
  assert.equal(onlyAuth.status, 'ok');
  assert.deepEqual(onlyAuth.files, { auth: 'ok', models: 'missing', settings: 'missing' });
  assert.equal(onlyAuth.providers.length, 1);

  const malformed = await summary(await folder({ 'auth.json': '{ not json', 'models.json': '[1, 2', 'settings.json': '' }), nonce());
  assert.equal(malformed.status, 'ok');
  assert.deepEqual(malformed.files, { auth: 'malformed', models: 'malformed', settings: 'malformed' });
  assert.deepEqual(malformed.providers, []);

  const wrongShape = await summary(await folder({ 'auth.json': '[]', 'models.json': '{"providers": []}', 'settings.json': '"text"' }), nonce());
  assert.deepEqual(wrongShape.files, { auth: 'invalid', models: 'invalid', settings: 'invalid' });

  // One bad file doesn't hide the others.
  const mixed = await summary(await folder({ ...fullSetup(), 'models.json': '{ broken' }), nonce());
  assert.deepEqual(mixed.files, { auth: 'ok', models: 'malformed', settings: 'ok' });
  assert.equal(byId(mixed).openai.kind, 'api_key');

  const notFolder = join(root, 'a-file');
  await writeFile(notFolder, 'x');
  assert.equal((await summary(notFolder, nonce())).status, 'not_a_directory');

  // Odd entries and odd provider IDs never crash the summary.
  const odd = await summary(await folder({ 'auth.json': { good: 'not-an-object', 'bad id with spaces': { type: 'api_key', key: MARKER }, nokey: { type: 'api_key' } } }), nonce());
  assert.equal(byId(odd).good.kind, 'unknown');
  assert.equal(byId(odd).nokey.kind, 'unknown');
  assert.equal(odd.skippedProviders, 1);
});

test('models.json accepts the comments and trailing commas Pi accepts', async () => {
  const text = `{
    // My endpoints
    "providers": {
      "local": { "baseUrl": "http://localhost:8080/v1", "api": "openai-completions", "models": [{ "id": "a//b" },], },
    },
  }`;
  const result = await summary(await folder({ 'models.json': text }), nonce());
  assert.equal(result.files.models, 'ok');
  assert.deepEqual([byId(result).local.kind, byId(result).local.models], ['none', 1]);
});

test('acceptance 4: agentDir respects PI_CODING_AGENT_DIR', () => {
  const home = join(root, 'fake-home');
  assert.equal(agentDir({}, home), join(home, '.pi', 'agent'));
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: '' }, home), join(home, '.pi', 'agent'));
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: join(root, 'custom') }, home), join(root, 'custom'));
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: '~/pi-agent' }, home), join(home, 'pi-agent'));
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: '~' }, home), home);
});

test('acceptance 4: loads in plain Node without Electron and reads $PI_CODING_AGENT_DIR', async () => {
  const dir = await folder(fullSetup());
  const script = `
const Module = require('node:module');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron' || request.startsWith('electron/')) throw new Error('runner/ loaded Electron');
  return load.call(this, request, ...rest);
};
const { summary, agentDir } = require(${JSON.stringify(join(__dirname, 'pi-setup.cjs'))});
summary(agentDir(), 'n'.repeat(32)).then((result) => process.stdout.write(JSON.stringify({ dir: agentDir(), result })));
`;
  // HOME also points at a temporary folder, so a wrong fallback could never reach the real ~/.pi.
  const env = { PATH: process.env.PATH, HOME: join(root, 'fake-home'), PI_CODING_AGENT_DIR: dir };
  const { stdout } = await execFileAsync(process.execPath, ['-e', script], { env });
  const { dir: seen, result } = JSON.parse(stdout);
  assert.equal(seen, dir);
  assert.equal(result.status, 'ok');
  assert.equal(byId(result).azure.kind, 'api_key');
  assert.ok(!stdout.includes(MARKER));
});
