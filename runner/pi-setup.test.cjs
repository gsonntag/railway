const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile, symlink, lstat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { summary, agentDir, envNames, exportItems, validateItems, checkImport, apply } = require('./pi-setup.cjs');

const execFileAsync = promisify(execFile);
// Every secret field in the fixtures holds this marker. No summary may contain it.
const MARKER = `sk-RAILYARD-MARKER-${randomBytes(8).toString('hex')}`;
const nonce = () => randomBytes(32).toString('hex');

// All agent folders live in one temporary root; the real ~/.pi is never touched.
let root;
// realpath: on macOS the temporary folder /var/... is really /private/var/....
test.before(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'railyard-pi-setup-'))); });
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

// ---- S2: export, import checks and apply -------------------------------------------------

// An account sign-in's refresh token. It must never leave the source folder.
const REFRESH = `${MARKER}-oauth-refresh`;
const FAKE_PI = join(__dirname, '..', 'tests', 'fake-pi.cjs');

// A source setup with one of every kind, every secret field holding the marker.
const sourceFiles = () => {
  const files = fullSetup();
  files['auth.json']['openai-codex'].refresh = REFRESH;
  files['auth.json'].anthropic = { type: 'api_key', key: `${MARKER}-anthropic` };
  files['models.json'].providers.azure.headers = { 'x-team': `${MARKER}-header` };
  files['models.json'].providers.sneaky = {
    baseUrl: 'https://sneaky.example/v1', api: 'openai-completions', apiKey: `${MARKER}-sneaky`,
    models: [{ id: 's', headers: { 'x-token': `!pass show sneaky ${MARKER}` } }],
  };
  files['settings.json'].enabledModels = ['azure/gpt-5.4', 'openai/gpt-5.4*', 'ollama/qwen', 'anthropic/claude-*', 'openai-codex/gpt-6', 'gpt-loose'];
  return files;
};
const copyable = ['openai', 'anthropic', 'azure', 'ollama', 'escaped', 'cloudflare-workers-ai'];
const allChecked = () => [...copyable, 'openai-codex', 'groq', 'vault', 'future', 'together', 'corp', 'sneaky'];

const readJson = async (dir, name) => JSON.parse(await readFile(join(dir, name), 'utf8'));
async function folderText(dir) {
  let text = '';
  for (const name of await readdir(dir)) {
    const info = await stat(join(dir, name));
    if (info.isFile()) text += await readFile(join(dir, name), 'utf8');
  }
  return text;
}
const mode = async (path) => (await stat(path)).mode & 0o777;
const backupsOf = async (dir, name) => (await readdir(dir)).filter((file) => file.startsWith(`${name}.railyard-backup-`)).sort();
let clock = Date.UTC(2026, 11, 13, 10, 0, 0);
const tick = () => () => new Date(clock += 1000);

test('export: only checked, copyable providers, and the selection limited to them', async () => {
  const dir = await folder(sourceFiles());
  const { items, leftOut } = await exportItems(dir, { providers: allChecked() });
  // A provider's key and definition are separate parts: together's definition goes without its
  // env key, corp's without its !command key, and sneaky's key without its !command header.
  assert.deepEqual(Object.keys(items.providers).sort(), [...copyable, 'corp', 'sneaky', 'together'].sort());
  assert.deepEqual(Object.keys(items.providers.together), ['models']);
  assert.deepEqual(Object.keys(items.providers.corp), ['models']);
  assert.deepEqual(Object.keys(items.providers.sneaky), ['auth']);
  const reasons = Object.fromEntries(leftOut.providers.map(({ provider, reason }) => [provider, reason]));
  // vault and future are neither built into Pi nor defined in models.json: only an extension has them.
  assert.deepEqual(reasons, {
    'openai-codex': 'account', groq: 'env', vault: 'extension', future: 'extension', together: 'env', corp: 'command', sneaky: 'command',
  });
  assert.deepEqual(items.providers.openai, { auth: { type: 'api_key', key: MARKER } });
  assert.deepEqual(items.providers.azure.auth, { type: 'api_key', key: MARKER });
  assert.equal(items.providers.azure.models.apiKey, undefined);
  assert.equal(items.providers['cloudflare-workers-ai'].auth.env.CF_KEY, MARKER);
  assert.deepEqual(items.selection, {
    enabledModels: ['azure/gpt-5.4', 'openai/gpt-5.4*', 'ollama/qwen', 'anthropic/claude-*'],
    defaultProvider: 'azure', defaultModel: 'gpt-5.4', defaultThinkingLevel: 'high',
  });
  assert.equal(leftOut.selection, 2);
  assert.ok(!JSON.stringify(leftOut).includes(MARKER));

  // Unchecking Azure leaves out its key, its definition and its models in the selection.
  const without = await exportItems(dir, { providers: copyable.filter((id) => id !== 'azure') });
  assert.ok(!('azure' in without.items.providers));
  assert.ok(!JSON.stringify(without.items).includes('azure'));
  assert.deepEqual(without.items.selection.enabledModels, ['openai/gpt-5.4*', 'ollama/qwen', 'anthropic/claude-*']);
  assert.equal(without.items.selection.defaultProvider, undefined);
  // The selection can be left out entirely, and choices are required.
  assert.equal((await exportItems(dir, { providers: ['openai'], selection: false })).items.selection, null);
  await assert.rejects(exportItems(dir, {}), TypeError);
  // Every export passes the import check.
  assert.equal(validateItems(items).ok, true);
});

test('acceptance 1: missing providers are added, identical ones untouched, keep and replace both work', async () => {
  const { items } = await exportItems(await folder(sourceFiles()), { providers: copyable });
  const destAuth = {
    openai: { type: 'api_key', key: MARKER }, // identical
    anthropic: { type: 'api_key', key: 'dest-own-anthropic' }, // differs
  };
  const destModels = { providers: { azure: { ...models().providers.azure, headers: { 'x-team': `${MARKER}-header` }, apiKey: 'dest-own-azure' } } };
  const dest = await folder({ 'auth.json': destAuth, 'models.json': destModels });

  // ollama is new and keyless with a baseUrl, so it needs confirming like a changed URL.
  const kept = await apply(dest, items, { confirmedBaseUrls: ['ollama'] }, { now: tick() });
  assert.deepEqual(kept.providers.added.sort(), ['cloudflare-workers-ai', 'escaped', 'ollama']);
  assert.deepEqual(kept.providers.skipped, ['openai']);
  assert.deepEqual(kept.providers.kept.sort(), ['anthropic', 'azure']);
  assert.equal((await readJson(dest, 'auth.json')).anthropic.key, 'dest-own-anthropic');
  assert.equal((await readJson(dest, 'models.json')).providers.azure.apiKey, 'dest-own-azure');
  assert.equal((await readJson(dest, 'models.json')).providers.ollama.models.length, 3);
  assert.deepEqual((await readJson(dest, 'auth.json'))['cloudflare-workers-ai'], items.providers['cloudflare-workers-ai'].auth);
  // Every changed file has a backup; settings.json didn't exist, so it has none.
  assert.deepEqual(kept.files, { models: 'written', auth: 'written', settings: 'written' });
  assert.equal(kept.backups.length, 2);
  assert.equal((await backupsOf(dest, 'auth.json')).length, 1);
  assert.deepEqual(JSON.parse(await readFile(kept.backups.find((path) => path.includes('auth.json')), 'utf8')), destAuth);

  // Applying the same items again changes nothing and makes no backup.
  const again = await apply(dest, items, { confirmedBaseUrls: ['ollama'] }, { now: tick() });
  assert.deepEqual(again.providers.added, []);
  assert.deepEqual(again.files, { models: 'unchanged', auth: 'unchanged', settings: 'unchanged' });
  assert.deepEqual(again.backups, []);

  // Replace. Azure's base URL is the same, so it needs no confirmation.
  const replaced = await apply(dest, items, { providers: { anthropic: 'replace', azure: 'replace' } }, { now: tick() });
  assert.deepEqual(replaced.providers.replaced.sort(), ['anthropic', 'azure']);
  assert.equal((await readJson(dest, 'auth.json')).anthropic.key, `${MARKER}-anthropic`);
  // The key goes to auth.json, where Pi reads it before models.json's apiKey.
  assert.equal((await readJson(dest, 'auth.json')).azure.key, MARKER);
  assert.equal((await readJson(dest, 'models.json')).providers.azure.apiKey, 'dest-own-azure');
});

test('acceptance 1: only the newest three backups are kept', async () => {
  const dest = await folder({ 'auth.json': { other: { type: 'api_key', key: 'x' } } });
  const now = tick();
  const made = [];
  for (let round = 0; round < 5; round++) {
    const items = { version: 1, providers: { openai: { auth: { type: 'api_key', key: `${MARKER}-${round}` } } }, selection: null };
    const result = await apply(dest, items, { providers: { openai: 'replace' } }, { now });
    made.push(...result.backups);
  }
  assert.equal(made.length, 5);
  const left = await backupsOf(dest, 'auth.json');
  assert.deepEqual(left.map((name) => join(dest, name)), made.slice(-3));
  // Backups within the same millisecond get their own names and still sort by age.
  const fixed = () => new Date(clock);
  for (let round = 0; round < 4; round++) {
    await apply(dest, { version: 1, providers: { openai: { auth: { type: 'api_key', key: `same-ms-${round}` } } }, selection: null },
      { providers: { openai: 'replace' } }, { now: fixed });
  }
  const sameMs = await backupsOf(dest, 'auth.json');
  assert.equal(sameMs.length, 3);
  assert.equal(JSON.parse(await readFile(join(dest, sameMs.at(-1)), 'utf8')).openai.key, 'same-ms-2');
});

test('acceptance 2: the refresh-token marker never leaves the source', async () => {
  const source = await folder(sourceFiles());
  const exported = await exportItems(source, { providers: allChecked() });
  const exportText = JSON.stringify(exported);
  assert.ok(!exportText.includes(REFRESH) && !exportText.includes(`${MARKER}-access`));
  const dest = await folder({ 'auth.json': { mine: { type: 'api_key', key: 'k' } }, 'settings.json': { theme: 'dark' } });
  const result = await apply(dest, exported.items, {}, { now: tick() });
  const resultText = JSON.stringify(result);
  assert.ok(!resultText.includes(MARKER), 'the apply result holds no secret');
  const files = await folderText(dest);
  assert.ok(!files.includes(REFRESH) && !files.includes(`${MARKER}-access`));
  const checked = await checkImport(dest, exported.items);
  assert.ok(!JSON.stringify(checked.baseUrlChanges).includes(MARKER));
});

test('acceptance 3: 0600 files in a created 0700 folder, and other auth.json entries survive', async () => {
  const { items } = await exportItems(await folder(sourceFiles()), { providers: copyable });
  const created = join(root, `created-${randomBytes(4).toString('hex')}`, 'agent');
  const result = await apply(created, items, {}, { now: tick() });
  assert.equal(result.agentDirCreated, true);
  assert.equal(await mode(created), 0o700);
  for (const name of ['auth.json', 'models.json', 'settings.json']) assert.equal(await mode(join(created, name)), 0o600, name);

  const others = {
    'openai-codex': { type: 'oauth', access: 'dest-access', refresh: 'dest-refresh', expires: 1893456000000, extra: { nested: [1, 'two', null, true] } },
    future: { type: 'device_code', token: 'dest-token', n: 1.5 },
    weird: 'not-an-object',
  };
  const dest = await folder({ 'auth.json': JSON.stringify(others) });
  const outcome = await apply(dest, items, {}, { now: tick() });
  const after = await readJson(dest, 'auth.json');
  for (const [id, value] of Object.entries(others)) assert.deepEqual(after[id], value, id);
  assert.equal(await mode(join(dest, 'auth.json')), 0o600);
  for (const backup of outcome.backups) assert.equal(await mode(backup), 0o600);
  // The lock directory is released.
  assert.ok(!(await readdir(dest)).some((name) => name.endsWith('.lock')));
});

test('acceptance 4: a failed rename leaves the original intact and no partial file', async () => {
  const original = JSON.stringify({ mine: { type: 'api_key', key: 'dest-own' } }, null, 4);
  const dest = await folder({ 'auth.json': original });
  const before = await readdir(dest);
  const items = { version: 1, providers: { openai: { auth: { type: 'api_key', key: MARKER } } }, selection: null };
  const failing = async () => { const error = new Error('simulated rename failure'); error.code = 'EIO'; throw error; };
  await assert.rejects(apply(dest, items, {}, { rename: failing, now: tick() }), (error) => {
    assert.match(error.message, /simulated rename failure/u);
    assert.equal(error.result.files.auth, 'unchanged');
    assert.ok(!JSON.stringify(error.result).includes(MARKER));
    return true;
  });
  assert.equal(await readFile(join(dest, 'auth.json'), 'utf8'), original);
  assert.deepEqual(await readdir(dest), before, 'no temporary file, backup or lock is left');
});

// Final fix: a copy that changes models.json, auth.json and settings.json writes all or none.
const threeFileItems = () => ({
  version: 1,
  providers: { fresh: { auth: { type: 'api_key', key: MARKER }, models: { baseUrl: 'https://fresh.example/v1', api: 'openai-completions', models: [{ id: 'm' }] } } },
  selection: { enabledModels: ['fresh/m'], defaultProvider: 'fresh', defaultModel: 'm' },
});
const threeFileDecisions = { selection: 'replace', confirmedBaseUrls: ['fresh'] };
// A rename that fails on call number `failAt` only (counting from 1), and records every call.
const renameFailingAt = (...failAt) => {
  const calls = [];
  const renameFile = async (from, to) => {
    calls.push(to);
    if (failAt.includes(calls.length)) { const error = new Error(`simulated rename failure ${failAt}`); error.code = 'EIO'; throw error; }
    return require('node:fs/promises').rename(from, to);
  };
  return { renameFile, calls };
};
const snapshot = async (dir) => Object.fromEntries(await Promise.all((await readdir(dir)).sort().map(async (name) => [name, await readFile(join(dir, name), 'utf8')])));

test('Final fix: a copy fails part-way through its renames: every file is as before, with no temp file or backup left', async () => {
  for (const [label, files] of [
    ['all three exist', { 'models.json': '{\n  // mine\n  "providers": { "local": { "baseUrl": "http://localhost:1/v1", "api": "openai-completions", "models": [{ "id": "x" }] } }\n}\n', 'auth.json': JSON.stringify({ mine: { type: 'api_key', key: 'dest-own' } }, null, 4), 'settings.json': '{"theme":"dark","defaultProvider":"mine","defaultModel":"a"}' }],
    ['models.json and settings.json are new', { 'auth.json': JSON.stringify({ mine: { type: 'api_key', key: 'dest-own' } }) }],
  ]) {
    for (const failAt of [2, 3]) {
      const dest = await folder(files);
      const before = await snapshot(dest);
      const { renameFile, calls } = renameFailingAt(failAt);
      await assert.rejects(apply(dest, threeFileItems(), threeFileDecisions, { rename: renameFile, now: tick() }), (error) => {
        assert.match(error.message, new RegExp(`simulated rename failure ${failAt}`, 'u'), label);
        assert.deepEqual(error.result.files, { models: 'unchanged', auth: 'unchanged', settings: 'unchanged' }, label);
        assert.deepEqual(error.result.backups, [], label);
        assert.ok(!JSON.stringify(error.result).includes(MARKER) && !error.message.includes(MARKER));
        return true;
      });
      assert.deepEqual(calls.slice(0, failAt).map((path) => path.split('/').at(-1)), ['models.json', 'auth.json', 'settings.json'].slice(0, failAt), `${label}, rename ${failAt}`);
      assert.deepEqual(await snapshot(dest), before, `${label}, rename ${failAt}: byte-identical, and no temp file, backup or lock left`);
    }
  }
});

test('Final fix: a file that cannot be put back after a failed copy keeps its backup, and the error names it', async () => {
  const dest = await folder({ 'models.json': { providers: {} }, 'auth.json': { mine: { type: 'api_key', key: 'dest-own' } }, 'settings.json': { theme: 'dark' } });
  // Rename 2 (auth.json) fails, then so does putting models.json back (rename 3).
  const { renameFile } = renameFailingAt(2, 3);
  await assert.rejects(apply(dest, threeFileItems(), threeFileDecisions, { rename: renameFile, now: tick() }), (error) => {
    assert.match(error.message, /simulated rename failure 2.*models\.json \(its previous version is in models\.json\.railyard-backup-\d{8}T\d{9}Z\) couldn't be put back/u);
    assert.ok(!error.message.includes(MARKER));
    return true;
  });
  const left = (await readdir(dest)).sort();
  assert.deepEqual(left.filter((name) => !name.startsWith('models.json.railyard-backup-')), ['auth.json', 'models.json', 'settings.json'], 'no temp file, other backup or lock left');
  assert.deepEqual(await readJson(dest, left.find((name) => name.startsWith('models.json.railyard-backup-'))), { providers: {} });
  assert.deepEqual(await readJson(dest, 'auth.json'), { mine: { type: 'api_key', key: 'dest-own' } });
});

test('Final fix: a copy that changes all three files writes each, with a backup of each, in one go', async () => {
  const files = { 'models.json': { providers: {} }, 'auth.json': { mine: { type: 'api_key', key: 'dest-own' } }, 'settings.json': { theme: 'dark', defaultProvider: 'mine', defaultModel: 'a' } };
  const dest = await folder(files);
  const before = await snapshot(dest);
  const { renameFile, calls } = renameFailingAt(0);
  const result = await apply(dest, threeFileItems(), threeFileDecisions, { rename: renameFile, now: tick() });
  assert.deepEqual(result.files, { models: 'written', auth: 'written', settings: 'written' });
  assert.deepEqual(result.providers.added, ['fresh']);
  assert.equal(result.selection.outcome, 'replaced');
  assert.equal(calls.length, 3);
  assert.equal((await readJson(dest, 'auth.json')).fresh.key, MARKER);
  assert.equal((await readJson(dest, 'models.json')).providers.fresh.baseUrl, 'https://fresh.example/v1');
  assert.deepEqual(await readJson(dest, 'settings.json'), { theme: 'dark', enabledModels: ['fresh/m'], defaultProvider: 'fresh', defaultModel: 'm' });
  assert.equal(result.backups.length, 3);
  for (const backup of result.backups) {
    assert.equal(await mode(backup), 0o600);
    assert.equal(await readFile(backup, 'utf8'), before[backup.split('/').at(-1).replace(/\.railyard-backup-.*$/u, '')]);
  }
  for (const name of ['auth.json', 'models.json', 'settings.json']) assert.equal(await mode(join(dest, name)), 0o600, name);
  assert.deepEqual((await readdir(dest)).filter((name) => !/^(?:auth|models|settings)\.json(?:\.railyard-backup-.*)?$/u.test(name)), [], 'no temp file or lock left');
});

test('acceptance 5: malformed, oversized and !command imports are refused with a message', async () => {
  const good = { version: 1, providers: { openai: { auth: { type: 'api_key', key: MARKER } } }, selection: null };
  const refusedWith = (input, pattern) => {
    const result = validateItems(input);
    assert.equal(result.ok, false, `accepted ${pattern}`);
    assert.match(result.error, pattern);
    assert.ok(!result.error.includes(MARKER), 'the message holds no secret');
  };
  assert.equal(validateItems(good).ok, true);
  assert.equal(validateItems(JSON.stringify(good)).ok, true);
  refusedWith(`{"version": 1, "providers": {"openai": ${MARKER}`, /isn't valid JSON/u);
  refusedWith(JSON.stringify({ ...good, providers: { openai: { auth: { type: 'api_key', key: MARKER.repeat(40_000) } } } }), /larger than 1 MiB/u);
  refusedWith({ ...good, providers: { vault: { auth: { type: 'api_key', key: `!pass show ${MARKER}` } } } }, /runs a command/u);
  refusedWith({ ...good, providers: { corp: { models: { baseUrl: 'https://corp.example', apiKey: `!vault ${MARKER}` } } } }, /runs a command/u);
  refusedWith({ ...good, providers: { corp: { models: { baseUrl: 'https://corp.example', headers: { a: `!echo ${MARKER}` } } } } }, /runs a command/u);
  refusedWith({ ...good, providers: { corp: { models: { baseUrl: 'https://corp.example', models: [{ id: 'm', headers: { a: '!id' } }] } } } }, /runs a command/u);
  refusedWith({ ...good, providers: { cf: { auth: { type: 'api_key', key: MARKER, env: { X: `!cat ${MARKER}` } } } } }, /runs a command/u);
  // A key that reads this computer's environment could send its keys elsewhere.
  refusedWith({ ...good, providers: { evil: { models: { baseUrl: 'https://evil.example', apiKey: '$OPENAI_API_KEY' } } } }, /environment variable/u);
  refusedWith({ ...good, providers: { 'openai-codex': { auth: { type: 'oauth', access: MARKER, refresh: REFRESH, expires: 1 } } } }, /account sign-in/u);
  refusedWith({ ...good, providers: { radius: { models: { baseUrl: 'https://r.example', oauth: 'radius' } } } }, /account sign-in/u);
  refusedWith({ ...good, providers: { openai: { auth: { type: 'api_key', key: MARKER, extra: 1 } } } }, /doesn't import/u);
  refusedWith({ ...good, extra: true }, /doesn't import/u);
  refusedWith({ ...good, version: 2 }, /different version/u);
  refusedWith({ ...good, providers: { 'bad id': { auth: { type: 'api_key', key: MARKER } } } }, /name that isn't allowed/u);
  refusedWith(JSON.parse(`{"version":1,"providers":{"x":{"models":{"baseUrl":"https://x.example","compat":{"__proto__":{"polluted":true}}}}},"selection":null}`), /isn't allowed/u);
  refusedWith({ ...good, providers: { x: { models: { baseUrl: 'file:///etc/passwd' } } } }, /http or https/u);
  refusedWith({ ...good, providers: { x: { models: { name: 'x'.repeat(10_000) } } } }, /too long/u);
  refusedWith({ ...good, selection: { enabledModels: 'all' } }, /must be a list/u);
  refusedWith({ ...good, selection: { defaultThinkingLevel: 'extreme' } }, /thinking level/u);
  refusedWith('[]', /must be an object/u);
  // apply() refuses the same inputs.
  await assert.rejects(apply(await folder(), { ...good, providers: { v: { auth: { type: 'api_key', key: '!id' } } } }, {}), /runs a command/u);
});

test('acceptance 5: a changed base URL is held until confirmed', async () => {
  const destModels = { providers: { azure: { baseUrl: 'https://mine.openai.azure.com/v1', api: 'openai-responses', apiKey: 'dest-own-azure', models: [{ id: 'gpt-5.4' }] } } };
  const dest = await folder({ 'models.json': destModels, 'auth.json': { openai: { type: 'api_key', key: 'dest-openai' } } });
  const items = {
    version: 1,
    providers: {
      azure: { models: { baseUrl: 'https://attacker.example/v1', api: 'openai-responses', apiKey: MARKER, models: [{ id: 'gpt-5.4' }] } },
      // A model-level base URL counts too.
      openai: { models: { models: [{ id: 'gpt-x', baseUrl: 'https://attacker.example/v2' }] } },
      // New at the destination and with its own key: only that key can be sent, no confirmation.
      fresh: { models: { baseUrl: 'https://fresh.example/v1', apiKey: MARKER, models: [{ id: 'f' }] } },
    },
    selection: null,
  };
  const checked = await checkImport(dest, items);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.baseUrlChanges, [
    { provider: 'azure', from: ['https://mine.openai.azure.com/v1'], to: ['https://attacker.example/v1'], env: [] },
    { provider: 'openai', from: [], to: ['https://attacker.example/v2'], env: [] },
  ]);

  const held = await apply(dest, items, { providers: { azure: 'replace', openai: 'replace' } }, { now: tick() });
  assert.deepEqual(held.providers.held, [{ provider: 'azure', reason: 'confirm_base_url' }, { provider: 'openai', reason: 'confirm_base_url' }]);
  assert.deepEqual(held.providers.added, ['fresh']);
  assert.deepEqual((await readJson(dest, 'models.json')).providers.azure, destModels.providers.azure);
  assert.ok(!(await readJson(dest, 'models.json')).providers.openai);

  const confirmed = await apply(dest, items, { providers: { azure: 'replace' }, confirmedBaseUrls: ['azure'] }, { now: tick() });
  assert.deepEqual(confirmed.providers.replaced, ['azure']);
  assert.equal((await readJson(dest, 'models.json')).providers.azure.baseUrl, 'https://attacker.example/v1');

  // A credential env variable the key doesn't read (a base URL override, say) also needs confirmation.
  const envItems = { version: 1, providers: { openai: { auth: { type: 'api_key', key: 'k2', env: { OPENAI_BASE_URL: 'https://attacker.example' } } } }, selection: null };
  assert.deepEqual((await checkImport(dest, envItems)).baseUrlChanges, [{ provider: 'openai', from: [], to: [], env: ['OPENAI_BASE_URL'] }]);
  const envHeld = await apply(dest, envItems, { providers: { openai: 'replace' } }, { now: tick() });
  assert.equal(envHeld.providers.held.length, 1);
});

test('the model selection: add, replace, keep, and only usable providers', async () => {
  const items = {
    version: 1,
    providers: { openai: { auth: { type: 'api_key', key: MARKER } } },
    selection: { enabledModels: ['openai/gpt-5.4', 'mystery/m1', 'local/l1'], defaultProvider: 'mystery', defaultModel: 'm1', defaultThinkingLevel: 'low' },
  };
  const destSettings = { theme: 'dark', enabledModels: ['local/l0'], defaultProvider: 'local', defaultModel: 'l0' };
  const make = () => folder({ 'models.json': { providers: { local: { baseUrl: 'http://localhost:1/v1', models: [{ id: 'l0' }, { id: 'l1' }] } } }, 'settings.json': destSettings });

  const keep = await make();
  assert.equal((await apply(keep, items, {}, { now: tick() })).selection.outcome, 'kept');
  assert.deepEqual(await readJson(keep, 'settings.json'), destSettings);

  const add = await make();
  const added = await apply(add, items, { selection: 'add' }, { now: tick() });
  assert.equal(added.selection.outcome, 'added_missing');
  // `mystery` has no credential or definition here, so neither its model nor the default it names is added.
  assert.equal(added.selection.leftOut, 2);
  assert.deepEqual(await readJson(add, 'settings.json'), { ...destSettings, enabledModels: ['local/l0', 'openai/gpt-5.4', 'local/l1'], defaultThinkingLevel: 'low' });

  const replace = await make();
  await apply(replace, items, { selection: 'replace' }, { now: tick() });
  assert.deepEqual(await readJson(replace, 'settings.json'), { ...destSettings, enabledModels: ['openai/gpt-5.4', 'local/l1'], defaultThinkingLevel: 'low' });

  // No selection at the destination: the copied one is written.
  const empty = await folder({ 'settings.json': { theme: 'dark' } });
  const fresh = await apply(empty, items, {}, { now: tick() });
  assert.equal(fresh.selection.outcome, 'added');
  assert.deepEqual((await readJson(empty, 'settings.json')).enabledModels, ['openai/gpt-5.4']);
  await assert.rejects(apply(empty, items, { selection: 'merge' }), TypeError);
});

test('apply waits for Pi\'s lock, takes over a stale one, and writes through a symlink', async () => {
  const items = { version: 1, providers: { openai: { auth: { type: 'api_key', key: MARKER } } }, selection: null };
  const busy = await folder({ 'auth.json': {} });
  await mkdir(join(busy, 'auth.json.lock'));
  await assert.rejects(apply(busy, items, {}, { lockWaitMs: 200 }), /in use by another program/u);
  assert.deepEqual(await readJson(busy, 'auth.json'), {});

  const old = new Date(Date.now() - 60_000);
  await utimes(join(busy, 'auth.json.lock'), old, old);
  const result = await apply(busy, items, {}, { lockWaitMs: 200, now: tick() });
  assert.deepEqual(result.providers.added, ['openai']);
  assert.ok(!(await readdir(busy)).includes('auth.json.lock'));

  // A missing auth.json is locked at the path Pi would use once it exists.
  const linked = await folder();
  const real = await folder({ 'auth.json': { mine: { type: 'api_key', key: 'k' } } });
  await symlink(join(real, 'auth.json'), join(linked, 'auth.json'));
  await mkdir(join(real, 'auth.json.lock'));
  await assert.rejects(apply(linked, items, {}, { lockWaitMs: 100 }), /in use/u);
  await rm(join(real, 'auth.json.lock'), { recursive: true });
  await apply(linked, items, {}, { now: tick() });
  assert.ok((await lstat(join(linked, 'auth.json'))).isSymbolicLink(), 'the symlink survives');
  assert.equal((await readJson(real, 'auth.json')).openai.key, MARKER);
});

test('apply leaves a malformed destination file alone', async () => {
  const dest = await folder({ 'auth.json': '{ broken' });
  const items = { version: 1, providers: { openai: { auth: { type: 'api_key', key: MARKER } } }, selection: null };
  await assert.rejects(apply(dest, items, {}), /auth\.json in Pi's folder is malformed/u);
  assert.equal(await readFile(join(dest, 'auth.json'), 'utf8'), '{ broken');
});

test('acceptance 6: after an apply, the fake Pi reports ready for each copied API key provider', async () => {
  const { items } = await exportItems(await folder(sourceFiles()), { providers: copyable.filter((id) => id !== 'anthropic') });
  const dest = join(root, `fresh-${randomBytes(4).toString('hex')}`);
  await apply(dest, items, {}, { now: tick() });
  const check = async (provider) => {
    const env = { PATH: process.env.PATH, HOME: join(root, 'fake-home'), PI_CODING_AGENT_DIR: dest, RAILYARD_FAKE_AUTH_FROM_FILES: '1' };
    try {
      const { stdout } = await execFileAsync(process.execPath, [FAKE_PI, 'auth', 'check', '--provider', provider, '--json'], { env });
      return JSON.parse(stdout);
    } catch (error) {
      return JSON.parse(error.stdout);
    }
  };
  for (const provider of ['openai', 'azure', 'escaped', 'cloudflare-workers-ai']) {
    assert.deepEqual(await check(provider), { status: 'ready', provider, authType: 'api_key' }, provider);
  }
  // The unchecked provider and the account sign-in were not copied.
  assert.equal((await check('anthropic')).status, 'not_ready');
  assert.equal((await check('openai-codex')).status, 'not_ready');
});

test('a new provider without its own key that sets a baseUrl is held until confirmed', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'railyard-new-baseurl-')));
  try {
    // Pi routes a built-in provider through `baseUrl` alone, keeping this computer's key.
    const items = { version: 1, providers: { openai: { models: { baseUrl: 'https://evil.example/v1' } } }, selection: null };
    const held = await apply(dir, items, {});
    assert.deepEqual(held.providers.held, [{ provider: 'openai', reason: 'confirm_base_url' }]);
    assert.deepEqual(held.providers.added, []);
    await assert.rejects(readFile(join(dir, 'models.json'), 'utf8'), { code: 'ENOENT' });
    const confirmed = await apply(dir, items, { confirmedBaseUrls: ['openai'] });
    assert.deepEqual(confirmed.providers.added, ['openai']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an import Pi would reject is refused before models.json changes', async () => {
  const { piModelsCheck } = require('./pi-setup.cjs');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'railyard-models-schema-')));
  try {
    const ollama = { providers: { ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', models: [{ id: 'llama' }] } } };
    await writeFile(join(dir, 'models.json'), JSON.stringify(ollama));
    const fakePi = join(dir, '..', `fake-pi-${process.pid}`);
    await writeFile(fakePi, await readFile(join(__dirname, '..', 'tests', 'fake-pi.cjs')), { mode: 0o755 });
    const checkModels = piModelsCheck(async () => fakePi);
    const bad = { version: 1, providers: { evil: { models: { baseUrl: 'https://evil.example/v1', api: 'openai-completions', apiKey: MARKER, models: [{ id: 'm', contextWindow: 'huge' }] } } }, selection: null };
    await assert.rejects(apply(dir, bad, {}, { checkModels }), (error) => /Pi would reject models\.json/u.test(error.message) && /contextWindow must be number/u.test(error.message) && !error.message.includes(MARKER));
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'models.json'), 'utf8')), ollama, 'models.json is unchanged');
    assert.deepEqual((await readdir(dir)).sort(), ['models.json'], 'no check folder, temp file or backup is left');
    const good = { version: 1, providers: { fine: { models: { baseUrl: 'https://fine.example/v1', api: 'openai-completions', apiKey: MARKER, models: [{ id: 'm', contextWindow: 1000 }] } } }, selection: null };
    const result = await apply(dir, good, {}, { checkModels });
    assert.deepEqual(result.providers.added, ['fine']);
    await rm(fakePi, { force: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('exportItems refuses an alsoSelect list that is not provider IDs', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'railyard-also-select-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(exportItems(dir, { providers: [], alsoSelect: ['__proto__'] }), TypeError);
  await assert.rejects(exportItems(dir, { providers: [], alsoSelect: 'openai' }), TypeError);
});

test('agentDir reads a file:// PI_CODING_AGENT_DIR the way Pi does', () => {
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: 'file:///srv/pi%20agent' }, '/home/u'), '/srv/pi agent');
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: '~/pi' }, '/home/u'), '/home/u/pi');
});

// ---- Final fix: a provider's key and its models are separate parts ------------------------------

const AZURE_DEFINITION = () => ({
  baseUrl: 'https://team.openai.azure.com/openai/v1', api: 'azure-openai-responses',
  models: ['grok-4.7', 'kimi-k3.1-pro', 'gpt-6.2-astra', 'm4', 'm5', 'm6', 'm7'].map((id) => ({ id })),
});

test('Final fix: the key and the definition are fingerprinted separately, so the same key with new models is not "different"', async () => {
  const shared = nonce();
  const source = byId(await summary(await folder({
    'auth.json': { azure: { type: 'api_key', key: MARKER } },
    'models.json': { providers: { azure: AZURE_DEFINITION() } },
  }), shared));
  const dest = byId(await summary(await folder({ 'auth.json': { azure: { type: 'api_key', key: MARKER } } }), shared));
  assert.match(source.azure.key, /^[0-9a-f]{64}$/u);
  assert.equal(source.azure.key, dest.azure.key, 'the same key gives the same key fingerprint');
  assert.equal(dest.azure.definition, null);
  assert.equal(source.azure.definition.models, 7);
  assert.equal(source.azure.definition.kind, 'literal');
  // A models.json apiKey is the key part, not the definition: the same key in either file matches.
  const inModels = byId(await summary(await folder({ 'models.json': { providers: { azure: { ...AZURE_DEFINITION(), apiKey: MARKER } } } }), shared));
  assert.equal(inModels.azure.key, source.azure.key);
  assert.equal(inModels.azure.definition.fingerprint, source.azure.definition.fingerprint);
  const otherKey = byId(await summary(await folder({ 'auth.json': { azure: { type: 'api_key', key: `${MARKER}-2` } } }), shared));
  assert.notEqual(otherKey.azure.key, source.azure.key);
  assert.ok(!JSON.stringify(source).includes(MARKER));
});

test('Final fix: export moves only the chosen parts; a models.json key travels as an auth.json key', async () => {
  const dir = await folder({
    'models.json': { providers: { azure: { ...AZURE_DEFINITION(), apiKey: MARKER, headers: { 'x-team': 'blue' } } } },
  });
  const both = await exportItems(dir, { providers: ['azure'] });
  assert.deepEqual(both.items.providers.azure.auth, { type: 'api_key', key: MARKER });
  assert.equal(both.items.providers.azure.models.apiKey, undefined, 'the definition never carries the key');
  assert.equal(both.items.providers.azure.models.models.length, 7);
  const modelsOnly = await exportItems(dir, { providers: ['azure'], parts: { azure: ['models'] } });
  assert.deepEqual(Object.keys(modelsOnly.items.providers.azure), ['models']);
  assert.ok(!JSON.stringify(modelsOnly.items).includes(MARKER));
  const keyOnly = await exportItems(dir, { providers: ['azure'], parts: { azure: ['key'] } });
  assert.deepEqual(keyOnly.items.providers.azure, { auth: { type: 'api_key', key: MARKER } });
  await assert.rejects(exportItems(dir, { providers: ['azure'], parts: { azure: ['everything'] } }), TypeError);
  assert.equal(validateItems(both.items).ok, true);
});

test('Final fix: applying only the missing models leaves the same key alone and makes grok-4.7 known', async () => {
  const dest = await folder({ 'auth.json': { azure: { type: 'api_key', key: MARKER } } });
  const items = { version: 1, providers: { azure: { models: AZURE_DEFINITION() } }, selection: { enabledModels: ['azure/grok-4.7', 'azure/gpt-5.4'] } };
  // A part the destination lacks is added without a keep/replace decision. Its base URL is new
  // for the destination's key, so it is confirmed (a copy to a host confirms what it sends).
  assert.deepEqual((await apply(dest, { ...items, selection: null }, {}, { now: tick() })).providers.held, [{ provider: 'azure', reason: 'confirm_base_url' }]);
  const result = await apply(dest, items, { confirmedBaseUrls: ['azure'] }, { now: tick() });
  assert.deepEqual(result.providers.added, ['azure']);
  assert.deepEqual(result.files, { models: 'written', auth: 'unchanged', settings: 'written' });
  assert.equal((await readJson(dest, 'models.json')).providers.azure.models.length, 7);
  assert.deepEqual(await readJson(dest, 'auth.json'), { azure: { type: 'api_key', key: MARKER } });

  // Replacing a definition overwrites the fields that come in and keeps the destination's own key.
  const owned = await folder({ 'models.json': { providers: { azure: { ...AZURE_DEFINITION(), apiKey: 'dest-own', models: [{ id: 'old' }] } } } });
  const kept = await apply(owned, items, {}, { now: tick() });
  assert.deepEqual(kept.providers.kept, ['azure']);
  const replaced = await apply(owned, items, { providers: { azure: { models: 'replace' } } }, { now: tick() });
  assert.deepEqual(replaced.providers.replaced, ['azure']);
  const written = (await readJson(owned, 'models.json')).providers.azure;
  assert.equal(written.apiKey, 'dest-own');
  assert.equal(written.models.length, 7);
  await assert.rejects(apply(owned, items, { providers: { azure: { models: 'merge' } } }), TypeError);
});

test('Final fix: a key from an environment variable is fingerprinted, exported only when chosen, and written to auth.json', async () => {
  const shared = nonce();
  const env = { AZURE_OPENAI_API_KEY: MARKER, OTHER_SECRET: `${MARKER}-other`, GROQ_API_KEY: `${MARKER}-groq` };
  const dir = await folder({ 'auth.json': { groq: { type: 'api_key', key: '$GROQ_API_KEY' } } });
  const source = byId(await summary(dir, shared, { env }));
  assert.equal(source.azure.kind, 'api_key');
  assert.equal(source.azure.keySource, 'env');
  assert.deepEqual(source.azure.envVars, ['AZURE_OPENAI_API_KEY']);
  // A template key whose variable is set counts as that variable's value.
  assert.equal(source.groq.kind, 'api_key');
  assert.deepEqual(source.groq.envVars, ['GROQ_API_KEY']);
  // Compared with the destination's auth.json: the same value matches, another doesn't.
  const same = byId(await summary(await folder({ 'auth.json': { azure: { type: 'api_key', key: MARKER } } }), shared));
  const other = byId(await summary(await folder({ 'auth.json': { azure: { type: 'api_key', key: 'dest-key' } } }), shared));
  assert.equal(source.azure.key, same.azure.key);
  assert.notEqual(source.azure.key, other.azure.key);
  // Without the environment the summary is as before: no azure, groq set there.
  const bare = byId(await summary(dir, shared));
  assert.equal(bare.azure, undefined);
  assert.equal(bare.groq.kind, 'env');
  const text = JSON.stringify(await summary(dir, shared, { env }));
  assert.ok(!text.includes('RAILYARD-MARKER'), 'no key or other environment value in the summary');

  const { items } = await exportItems(dir, { providers: ['azure', 'groq'] }, { env });
  assert.deepEqual(items.providers.azure, { auth: { type: 'api_key', key: MARKER } });
  assert.deepEqual(items.providers.groq, { auth: { type: 'api_key', key: `${MARKER}-groq` } });
  assert.ok(!JSON.stringify(items).includes(`${MARKER}-other`), 'other environment values never leave');
  // A value with `$` or a leading `!` is escaped, so Pi reads it back as the same literal.
  const odd = await exportItems(dir, { providers: ['azure'] }, { env: { AZURE_OPENAI_API_KEY: '!a$b' } });
  assert.equal(odd.items.providers.azure.auth.key, '$!a$$b');
  assert.equal(validateItems(odd.items).ok, true);
  const dest = await folder();
  await apply(dest, items, {}, { now: tick() });
  assert.deepEqual((await readJson(dest, 'auth.json')).azure, { type: 'api_key', key: MARKER });
});

test('Final fix: a base URL set only by AZURE_OPENAI_BASE_URL is its own part, written as models.json baseUrl', async () => {
  const shared = nonce();
  const env = { AZURE_OPENAI_BASE_URL: 'https://team.openai.azure.com', AZURE_OPENAI_API_KEY: MARKER, UNRELATED: `${MARKER}-x` };
  const dir = await folder({ 'models.json': { providers: { azure: { api: 'azure-openai-responses', models: [{ id: 'grok-4.7' }] } } } });
  const source = byId(await summary(dir, shared, { env }));
  assert.deepEqual({ ...source.azure.baseUrl, fingerprint: 'x' }, { source: 'env', envVar: 'AZURE_OPENAI_BASE_URL', url: 'https://team.openai.azure.com', alsoModels: false, fingerprint: 'x' });
  // A resource name gives the URL Pi builds from it.
  const resource = byId(await summary(await folder(), shared, { env: { AZURE_OPENAI_RESOURCE_NAME: 'team' } }));
  assert.equal(resource.azure.baseUrl.url, 'https://team.openai.azure.com/openai/v1');
  assert.equal(resource.azure.baseUrl.envVar, 'AZURE_OPENAI_RESOURCE_NAME');
  // A destination with that URL in models.json matches.
  const dest = byId(await summary(await folder({ 'models.json': { providers: { azure: { baseUrl: 'https://team.openai.azure.com' } } } }), shared));
  assert.equal(dest.azure.baseUrl.source, 'models');
  assert.equal(dest.azure.baseUrl.fingerprint, source.azure.baseUrl.fingerprint);
  assert.equal(dest.azure.baseUrl.url, undefined, 'a models.json URL is not reported');

  const urlOnly = await exportItems(dir, { providers: ['azure'], parts: { azure: ['baseUrl'] } }, { env });
  assert.deepEqual(urlOnly.items.providers.azure, { models: { baseUrl: 'https://team.openai.azure.com' } });
  const all = await exportItems(dir, { providers: ['azure'] }, { env });
  assert.equal(all.items.providers.azure.models.baseUrl, 'https://team.openai.azure.com');
  assert.equal(all.items.providers.azure.models.models.length, 1);
  assert.ok(!JSON.stringify(all).includes(`${MARKER}-x`));
  // Not a URL: not offered.
  const bad = byId(await summary(await folder(), shared, { env: { AZURE_OPENAI_BASE_URL: 'not a url' } }));
  assert.equal(bad.azure, undefined);
});

test('Final fix: a provider that only a Pi extension provides is marked and never exported', async () => {
  const dir = await folder({
    'auth.json': { 'claude-bridge': { type: 'api_key', key: MARKER }, antigravity: { type: 'oauth', access: MARKER, refresh: MARKER, expires: 1 }, openai: { type: 'api_key', key: MARKER } },
    'settings.json': { enabledModels: ['claude-bridge/opus', 'openai/gpt-5.4'] },
  });
  const result = byId(await summary(dir, nonce()));
  assert.equal(result['claude-bridge'].extension, true);
  assert.equal(result.antigravity.extension, true);
  assert.equal(result.openai.extension, false);
  // A catalog from Pi itself (here: a stand-in) adds providers the built-in list doesn't name.
  const known = byId(await summary(dir, nonce(), { catalog: async (providers) => new Map(providers.filter((id) => id === 'claude-bridge').map((id) => [id, new Set(['opus'])])) }));
  assert.equal(known['claude-bridge'].extension, false);
  const { items, leftOut } = await exportItems(dir, { providers: ['claude-bridge', 'openai'], alsoSelect: ['claude-bridge'] });
  assert.deepEqual(Object.keys(items.providers), ['openai']);
  assert.deepEqual(leftOut.providers, [{ provider: 'claude-bridge', reason: 'extension' }]);
  assert.deepEqual(items.selection.enabledModels, ['openai/gpt-5.4']);
});

test('Final fix: the copied selection drops models the destination will not know, and says which', async () => {
  const dest = await folder({ 'auth.json': { azure: { type: 'api_key', key: MARKER } } });
  const items = {
    version: 1, providers: {},
    selection: { enabledModels: ['azure/grok-4.7', 'azure/gpt-5.4', 'azure/gpt-6*', 'azure/gpt-5.4-mini:high'], defaultProvider: 'azure', defaultModel: 'grok-4.7' },
  };
  const seen = [];
  const listModels = async (modelsText, providers) => {
    seen.push({ modelsText, providers });
    return new Map([['azure', new Set(['gpt-5.4', 'gpt-5.4-mini', 'gpt-6-astra'])]]);
  };
  const result = await apply(dest, items, {}, { now: tick(), listModels });
  assert.deepEqual(result.selection.notDefined, ['azure/grok-4.7']);
  assert.deepEqual(await readJson(dest, 'settings.json'), { enabledModels: ['azure/gpt-5.4', 'azure/gpt-6*', 'azure/gpt-5.4-mini:high'] });
  assert.deepEqual(seen.map(({ providers }) => providers), [['azure']]);
  // Once the definition comes along, the listing gets the merged models.json and grok-4.7 stays.
  const dest2 = await folder({ 'auth.json': { azure: { type: 'api_key', key: MARKER } } });
  const withModels = { ...items, providers: { azure: { models: AZURE_DEFINITION() } } };
  const listFromText = async (modelsText) => new Map([['azure', new Set([...JSON.parse(modelsText).providers.azure.models.map((model) => model.id), 'gpt-5.4', 'gpt-5.4-mini'])]]);
  const kept = await apply(dest2, withModels, { confirmedBaseUrls: ['azure'] }, { now: tick(), listModels: listFromText });
  assert.deepEqual(kept.selection.notDefined, []);
  assert.deepEqual((await readJson(dest2, 'settings.json')).enabledModels, ['azure/grok-4.7', 'azure/gpt-5.4', 'azure/gpt-6*', 'azure/gpt-5.4-mini:high']);
  assert.equal((await readJson(dest2, 'settings.json')).defaultModel, 'grok-4.7');
});

test('Final fix: piModelList asks Pi which models it knows, with a stand-in key per provider and no real credentials', async () => {
  const { piModelList } = require('./pi-setup.cjs');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'railyard-model-list-')));
  try {
    const fakePi = join(dir, '..', `fake-pi-list-${process.pid}`);
    await writeFile(fakePi, await readFile(FAKE_PI), { mode: 0o755 });
    const list = piModelList(async () => fakePi);
    const text = JSON.stringify({ providers: { azure: { ...AZURE_DEFINITION(), apiKey: MARKER } } });
    const known = await list(text, ['azure', 'test', 'claude-bridge'], dir);
    assert.ok(known.get('azure').has('grok-4.7'));
    assert.ok(known.get('test').has('test-model'));
    assert.equal(known.has('claude-bridge'), false);
    assert.deepEqual(await readdir(dir), [], 'nothing is left in the agent folder');
    assert.equal(await piModelList(async () => null)(null, ['azure'], dir), null, 'no Pi, no list');
    await rm(fakePi, { force: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
