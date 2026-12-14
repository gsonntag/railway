// Reads and compares a Pi setup: the API keys in auth.json, the custom providers in
// models.json and the model selection in settings.json. Plain CommonJS with only Node's
// standard library, so the desktop app's main process and the remote relay share it.
//
// A summary never holds a secret. It names providers, their kinds and model counts, and
// fingerprints them with an HMAC keyed by a per-comparison nonce, so equal fingerprints
// mean identical providers and a fingerprint can't be matched against a key later.
//
// Formats follow Pi 1.9.1:
// - auth.json: { [provider]: { type: 'api_key', key?, env? } | { type: 'oauth', access, refresh, expires, ... } }
// - models.json: { providers: { [provider]: { baseUrl, api, apiKey, headers, models, ... } } }, `//` comments allowed
// - a key starting with `!` is a command; otherwise `$NAME` and `${NAME}` read environment variables
//   (from the credential's `env` first), `$$` and `$!` are escapes, and the rest is literal
// - settings.json: enabledModels, defaultProvider, defaultModel, defaultThinkingLevel
const { execFile } = require('node:child_process');
const { createHmac, randomBytes } = require('node:crypto');
const { chmod, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } = require('node:fs/promises');
const { homedir, tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { fileURLToPath } = require('node:url');
const { PRODUCT_NAME } = require('../product.cjs');

const SUMMARY_VERSION = 2;
const FILES = { auth: 'auth.json', models: 'models.json', settings: 'settings.json' };
// The parts of a provider a copy moves separately: its key (auth.json, a models.json apiKey or
// an environment variable; always written to auth.json), its definition (models.json
// providers.<id> without apiKey) and a base URL that only an environment variable sets.
const PARTS = ['key', 'models', 'baseUrl'];
// Pi 1.10.0's built-in providers (pi-ai dist/providers/all.js builtinProviders(), plus
// google-ai-ultra). A provider that is none of these, that Pi itself doesn't list (see
// piModelList) and that has no models.json definition comes from a Pi extension, which never
// loads under Railyard (Pi runs with --no-extensions).
const BUILTIN_PROVIDERS = new Set(['amazon-bedrock', 'ant-ling', 'anthropic', 'azure', 'baseten', 'cerebras', 'cloudflare-ai-gateway',
  'cloudflare-workers-ai', 'deepseek', 'fireworks', 'github-copilot', 'google', 'google-ai-ultra', 'google-vertex', 'groq', 'huggingface',
  'kimi-coding', 'meta', 'minimax', 'minimax-cn', 'mistral', 'moonshotai', 'moonshotai-cn', 'nvidia', 'openai', 'openai-codex', 'opencode',
  'opencode-go', 'openrouter', 'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn', 'radius',
  'together', 'typesafe', 'vercel-ai-gateway', 'xai', 'xiaomi', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'zai',
  'zai-coding-cn']);
// The environment variables Pi 1.10.0 reads a built-in provider's API key from, in its order
// (pi-ai dist/env-api-keys.js getApiKeyEnvVars). Anthropic's ANTHROPIC_AUTH_TOKEN and
// ANTHROPIC_OAUTH_TOKEN are left out: they are bearer or account tokens, not API keys. Amazon
// Bedrock and Google Vertex credentials (AWS profiles, ADC files) are never copied.
const KEY_ENV = {
  'ant-ling': ['ANT_LING_API_KEY'], anthropic: ['ANTHROPIC_API_KEY'], azure: ['AZURE_OPENAI_API_KEY'], baseten: ['BASETEN_API_KEY'],
  cerebras: ['CEREBRAS_API_KEY'], 'cloudflare-ai-gateway': ['CLOUDFLARE_API_KEY'], 'cloudflare-workers-ai': ['CLOUDFLARE_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'], fireworks: ['FIREWORKS_API_KEY'], 'github-copilot': ['COPILOT_GITHUB_TOKEN'], google: ['GEMINI_API_KEY'],
  'google-vertex': ['GOOGLE_CLOUD_API_KEY'], groq: ['GROQ_API_KEY'], huggingface: ['HF_TOKEN'], 'kimi-coding': ['KIMI_API_KEY'],
  meta: ['META_API_KEY'], minimax: ['MINIMAX_API_KEY'], 'minimax-cn': ['MINIMAX_CN_API_KEY'], mistral: ['MISTRAL_API_KEY'],
  moonshotai: ['MOONSHOT_API_KEY'], 'moonshotai-cn': ['MOONSHOT_API_KEY'], nvidia: ['NVIDIA_API_KEY'], openai: ['OPENAI_API_KEY'],
  opencode: ['OPENCODE_API_KEY'], 'opencode-go': ['OPENCODE_API_KEY'], openrouter: ['OPENROUTER_API_KEY'],
  'qwen-token-plan': ['QWEN_TOKEN_PLAN_TEAM_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY'], 'qwen-token-plan-cn': ['QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY'],
  'qwen-token-plan-individual': ['QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY'],
  'qwen-token-plan-individual-cn': ['QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY'],
  radius: ['RADIUS_API_KEY'], together: ['TOGETHER_API_KEY'], typesafe: ['TYPESAFE_API_KEY'], 'vercel-ai-gateway': ['AI_GATEWAY_API_KEY'],
  xai: ['XAI_API_KEY'], xiaomi: ['XIAOMI_API_KEY'], 'xiaomi-token-plan-ams': ['XIAOMI_TOKEN_PLAN_AMS_API_KEY'],
  'xiaomi-token-plan-cn': ['XIAOMI_TOKEN_PLAN_CN_API_KEY'], 'xiaomi-token-plan-sgp': ['XIAOMI_TOKEN_PLAN_SGP_API_KEY'],
  zai: ['ZAI_API_KEY'], 'zai-coding-cn': ['ZAI_CODING_CN_API_KEY'],
};
// The environment variables that set a built-in provider's base URL in Pi 1.10.0, in Pi's order.
// Only Azure has any (pi-ai dist/api/azure-openai-config.js resolveAzureBaseUrl): the URL, or a
// resource name Pi turns into one. Both beat a models.json baseUrl. Cloudflare's account and
// gateway IDs fill in a URL template but are not URLs, so they are not offered.
const BASE_URL_ENV = {
  azure: [
    { name: 'AZURE_OPENAI_BASE_URL', url: (value) => value.trim() },
    { name: 'AZURE_OPENAI_RESOURCE_NAME', url: (value) => (/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/u.test(value.trim()) ? `https://${value.trim()}.openai.azure.com/openai/v1` : '') },
  ],
};
const MAX_URL_LENGTH = 2048;
// Every variable a summary or export reads from the environment (tests clear these, so a test
// machine's own keys never reach a fixture).
const PROVIDER_ENV_NAMES = [...new Set([...Object.values(KEY_ENV).flat(), ...Object.values(BASE_URL_ENV).flat().map(({ name }) => name)])];
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MIN_NONCE_BYTES = 16;
const PROVIDER_ID = /^[A-Za-z0-9][\w.@:-]{0,99}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ENV_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/u;
const REPORTED_ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;
const SELECTION_TEXT_LENGTH = 200;
const SELECTION_KEYS = ['enabledModels', 'defaultProvider', 'defaultModel', 'defaultThinkingLevel'];

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// Pi's agent folder: $PI_CODING_AGENT_DIR when set (with `~` expanded), else ~/.pi/agent.
function agentDir(env = process.env, home = homedir()) {
  const configured = env.PI_CODING_AGENT_DIR;
  if (!configured) return join(home, '.pi', 'agent');
  if (configured === '~') return home;
  if (configured.startsWith('~/')) return join(home, configured.slice(2));
  // Pi turns a file:// URL into a path (and fails on one it can't convert, as this does).
  if (/^file:\/\//u.test(configured)) return resolve(fileURLToPath(configured));
  return resolve(configured);
}

// Pi's own models.json relaxation: `//` line comments and trailing commas, outside strings.
function stripJsonComments(text) {
  return text
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/gu, (match) => (match[0] === '"' ? match : ''))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/gu, (match, tail) => tail ?? (match[0] === '"' ? match : ''));
}

// Reads one JSON object file. The status is one of ok | missing | unreadable | too_large |
// malformed | invalid. Parse errors are never passed on: Node quotes the file's text in them.
// `bytes` keeps the file as read, for a backup; it never leaves this module.
async function readJsonFileWithBytes(path, { comments = false } = {}) {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { status: 'unreadable' };
    if (info.size > MAX_FILE_BYTES) return { status: 'too_large' };
    const bytes = await readFile(path);
    let text = bytes.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (comments) text = stripJsonComments(text);
    let data;
    try { data = JSON.parse(text); } catch { return { status: 'malformed' }; }
    return isObject(data) ? { status: 'ok', data, bytes } : { status: 'invalid' };
  } catch (error) {
    return { status: error && error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

async function readJsonFile(path, options) {
  const { bytes: _bytes, ...result } = await readJsonFileWithBytes(path, options);
  return result;
}

// Reads the three files of a setup. Secrets stay in the result, so it never leaves this module.
async function readSetup(dir) {
  let folder;
  try {
    const info = await stat(dir);
    folder = info.isDirectory() ? 'ok' : 'not_a_directory';
  } catch (error) {
    folder = error && error.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  if (folder !== 'ok') {
    const none = { status: folder === 'missing' ? 'missing' : 'unreadable' };
    return { status: folder, auth: none, models: none, settings: none };
  }
  const [auth, models, settings] = await Promise.all([
    readJsonFile(join(dir, FILES.auth)),
    readJsonFile(join(dir, FILES.models), { comments: true }),
    readJsonFile(join(dir, FILES.settings)),
  ]);
  // Pi requires `providers` to be an object. A file without it defines no providers.
  const checkedModels = models.status !== 'ok' || isObject(models.data.providers) ? models
    : own(models.data, 'providers') ? { status: 'invalid' }
      : { status: 'ok', data: { ...models.data, providers: {} } };
  const files = [auth, checkedModels, settings];
  const status = files.every((file) => file.status === 'missing') ? 'empty' : 'ok';
  return { status, auth, models: checkedModels, settings };
}

// Environment variable names a key template reads, following Pi's template parser.
function envNames(value) {
  const names = [];
  let index = 0;
  while (index < value.length) {
    const dollar = value.indexOf('$', index);
    if (dollar < 0) break;
    const next = value[dollar + 1];
    if (next === '$' || next === '!') { index = dollar + 2; continue; }
    if (next === '{') {
      const end = value.indexOf('}', dollar + 2);
      if (end < 0) { index = dollar + 1; continue; }
      const name = value.slice(dollar + 2, end);
      if (ENV_NAME.test(name) && !names.includes(name)) names.push(name);
      index = end + 1;
      continue;
    }
    const match = value.slice(dollar + 1).match(ENV_NAME_PREFIX);
    if (match) {
      if (!names.includes(match[0])) names.push(match[0]);
      index = dollar + 1 + match[0].length;
      continue;
    }
    index = dollar + 1;
  }
  return names;
}

// The kind of a key value: a literal api_key, an env reference or a !command. Names of
// variables the credential's own `env` object supplies count as part of the stored key.
function keyKind(value, ownEnv) {
  if (typeof value !== 'string' || value === '') return { kind: 'unknown' };
  if (value.startsWith('!')) return { kind: 'command' };
  const stored = isObject(ownEnv) ? ownEnv : {};
  const missing = envNames(value).filter((name) => !(own(stored, name) && typeof stored[name] === 'string' && stored[name]));
  if (!missing.length) return { kind: 'api_key' };
  // A key that merely contains `$` parses as a reference too, so only names that look
  // like real variable names are reported.
  return { kind: 'env', envVars: missing.filter((name) => REPORTED_ENV_NAME.test(name)) };
}

// A template's value, as Pi resolves it (dist/core/resolve-config-value.js): `$NAME` and
// `${NAME}` from the credential's own `env`, then `env`; `$$` and `$!` are escapes. null when a
// variable is unset or empty.
function resolveTemplate(value, ownEnv, env) {
  let resolved = '';
  let index = 0;
  const lookup = (name) => {
    const stored = isObject(ownEnv) && own(ownEnv, name) && typeof ownEnv[name] === 'string' ? ownEnv[name] : '';
    const outer = isObject(env) && own(env, name) && typeof env[name] === 'string' ? env[name] : '';
    return stored || outer || null;
  };
  while (index < value.length) {
    const dollar = value.indexOf('$', index);
    if (dollar < 0) { resolved += value.slice(index); break; }
    resolved += value.slice(index, dollar);
    const next = value[dollar + 1];
    if (next === '$' || next === '!') { resolved += next; index = dollar + 2; continue; }
    if (next === '{') {
      const end = value.indexOf('}', dollar + 2);
      if (end < 0) { resolved += '$'; index = dollar + 1; continue; }
      const name = value.slice(dollar + 2, end);
      if (ENV_NAME.test(name)) {
        const found = lookup(name);
        if (found === null) return null;
        resolved += found;
      } else resolved += value.slice(dollar, end + 1);
      index = end + 1;
      continue;
    }
    const match = value.slice(dollar + 1).match(ENV_NAME_PREFIX);
    if (match) {
      const found = lookup(match[0]);
      if (found === null) return null;
      resolved += found;
      index = dollar + 1 + match[0].length;
      continue;
    }
    resolved += '$';
    index = dollar + 1;
  }
  return resolved;
}

// A literal value written so Pi reads it back unchanged: `$` doubled, and a leading `!` (a
// command) escaped as `$!`.
const escapeLiteral = (value) => {
  const doubled = value.replace(/\$/gu, '$$$$');
  return doubled.startsWith('!') ? `$!${doubled.slice(1)}` : doubled;
};

// What authenticates a provider, in Pi's order: auth.json, then models.json `apiKey`, then a
// built-in provider's environment variable. `none` means no key at all, for example a local
// server. With `env` (the machine's environment), a template whose variables are all set, and a
// built-in provider's key variable, resolve to an `api_key` whose `value` is the auth.json entry
// a copy writes. `value` holds the secret, so it never leaves this module except in an export.
function providerKey(id, authEntry, modelsEntry, env = {}) {
  const fromTemplate = (raw, ownEnv, keySource) => {
    const kind = keyKind(raw, ownEnv);
    if (kind.kind === 'api_key') return { kind: 'api_key', keySource, value: { key: raw, ...(ownEnv !== undefined ? { env: ownEnv } : {}) } };
    if (kind.kind !== 'env') return { ...kind, keySource };
    const resolved = resolveTemplate(raw, ownEnv, env);
    if (resolved === null || resolved === '') return { ...kind, keySource };
    return { kind: 'api_key', keySource, envVars: kind.envVars, value: { key: escapeLiteral(resolved), ...(ownEnv !== undefined ? { env: ownEnv } : {}) } };
  };
  if (authEntry !== undefined) {
    if (!isObject(authEntry)) return { kind: 'unknown', keySource: 'auth' };
    if (authEntry.type === 'oauth') return { kind: 'account', keySource: 'auth' };
    if (authEntry.type !== 'api_key') return { kind: 'unknown', keySource: 'auth' };
    const ownEnv = authEntry.env;
    if (ownEnv !== undefined) {
      if (!isObject(ownEnv) || Object.values(ownEnv).some((value) => typeof value !== 'string')) return { kind: 'unknown', keySource: 'auth' };
      if (Object.values(ownEnv).some((value) => value.startsWith('!'))) return { kind: 'command', keySource: 'auth' };
    }
    return fromTemplate(authEntry.key, ownEnv, 'auth');
  }
  if (isObject(modelsEntry) && own(modelsEntry, 'apiKey')) return fromTemplate(modelsEntry.apiKey, undefined, 'models');
  if (isObject(modelsEntry) && modelsEntry.oauth !== undefined) return { kind: 'account', keySource: 'models' };
  for (const name of own(KEY_ENV, id) ? KEY_ENV[id] : []) {
    const value = isObject(env) && own(env, name) && typeof env[name] === 'string' ? env[name] : '';
    if (value) return { kind: 'api_key', keySource: 'env', envVars: [name], value: { key: escapeLiteral(value) } };
  }
  return { kind: 'none', keySource: null };
}

// A provider's definition: its models.json entry without the key. `kind` is how its headers
// resolve: 'literal' can be copied; 'env', 'command', 'unknown' and 'account' (an `oauth` entry) can't.
function providerDefinition(modelsEntry) {
  if (modelsEntry === undefined) return null;
  if (!isObject(modelsEntry)) return { kind: 'unknown', entry: null, models: 0 };
  const { apiKey: _apiKey, ...entry } = modelsEntry;
  const models = Array.isArray(entry.models) ? entry.models.length : 0;
  if (entry.oauth !== undefined) return { kind: 'account', entry: null, models };
  const headersKind = modelsEntryKind(entry);
  return { kind: headersKind === 'invalid' ? 'unknown' : headersKind, entry, models };
}

// Where a provider's base URL comes from. A built-in provider's environment variable (Azure's)
// beats models.json, as in Pi. Returns { source: 'env', envVar, url, alsoModels } |
// { source: 'models', url } | null. Only a valid http(s) URL from the environment counts.
function providerBaseUrl(id, modelsEntry, env = {}) {
  const fromModels = isObject(modelsEntry) && typeof modelsEntry.baseUrl === 'string' ? modelsEntry.baseUrl : null;
  for (const { name, url } of own(BASE_URL_ENV, id) ? BASE_URL_ENV[id] : []) {
    const value = isObject(env) && own(env, name) && typeof env[name] === 'string' ? env[name] : '';
    if (!value.trim()) continue;
    const candidate = url(value);
    if (candidate && candidate.length <= MAX_URL_LENGTH && !/[\u0000-\u001f\u007f]/u.test(candidate)) {
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return { source: 'env', envVar: name, url: candidate, alsoModels: fromModels !== null };
      } catch {}
    }
  }
  return fromModels !== null ? { source: 'models', url: fromModels } : null;
}

// Providers this setup names (files, and the environment's key and base URL variables).
function setupProviderIds(authData, modelProviders, env) {
  const fromEnv = [...Object.keys(KEY_ENV), ...Object.keys(BASE_URL_ENV)].filter((id) => providerKey(id, undefined, undefined, env).keySource === 'env'
    || providerBaseUrl(id, undefined, env) !== null);
  return [...new Set([...Object.keys(authData), ...Object.keys(modelProviders), ...fromEnv])].sort();
}

// Providers Pi knows without an extension: the built-in list, plus those Pi itself lists models
// for (`catalog(providers)` resolves to a Map of provider → model IDs, or null). A provider with
// a models.json definition is never an extension's.
async function knownProviders(candidates, catalog) {
  const known = new Set(candidates.filter((id) => BUILTIN_PROVIDERS.has(id)));
  const unknown = candidates.filter((id) => !known.has(id));
  if (unknown.length && typeof catalog === 'function') {
    try {
      const listed = await catalog(unknown);
      if (listed instanceof Map) for (const id of unknown) if (listed.has(id)) known.add(id);
    } catch {}
  }
  return known;
}

// JSON with object keys sorted at every level, so equal values give equal text.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return value === undefined ? 'null' : JSON.stringify(value);
}

function checkNonce(nonce) {
  const bytes = Buffer.isBuffer(nonce) ? nonce.length : typeof nonce === 'string' ? Buffer.byteLength(nonce) : 0;
  if (bytes < MIN_NONCE_BYTES) throw new TypeError(`The nonce must be at least ${MIN_NONCE_BYTES} bytes.`);
}

const fingerprint = (nonce, value) => createHmac('sha256', nonce).update(canonicalJson(value)).digest('hex');

// The part of a provider that a copy could move. Account tokens are replaced by their
// type: they are never copied, and Pi refreshes them, so they would always differ.
function providerRecord(authEntry, modelsEntry) {
  const auth = isObject(authEntry) && authEntry.type === 'oauth' ? { type: 'oauth' } : authEntry;
  return { auth: auth === undefined ? null : auth, models: modelsEntry === undefined ? null : modelsEntry };
}

function selectionText(value) {
  return typeof value === 'string' && value.length <= SELECTION_TEXT_LENGTH ? value : null;
}

// The model selection and its fingerprint. Only short strings are reported; the fingerprint
// covers the raw values, so anything left out still shows up as a difference.
function summarizeSelection(settings, nonce) {
  const data = settings.status === 'ok' ? settings.data : {};
  const raw = Object.fromEntries(SELECTION_KEYS.map((key) => [key, data[key] === undefined ? null : data[key]]));
  const enabled = Array.isArray(data.enabledModels) ? data.enabledModels.map(selectionText).filter((item) => item !== null) : null;
  return {
    enabledModels: enabled,
    defaultProvider: selectionText(data.defaultProvider),
    defaultModel: selectionText(data.defaultModel),
    defaultThinkingLevel: selectionText(data.defaultThinkingLevel),
    fingerprint: fingerprint(nonce, raw),
  };
}

// A secret-free summary of the Pi setup in `dir`, fingerprinted with `nonce`.
// options: { env: this machine's environment for keys and base URLs set there (default none),
//            catalog: (providers) => Map | null, Pi's own list (piModelList) for extension checks }.
// Each provider has its parts' fingerprints: `key` (the effective key, wherever it comes from),
// `definition` (models.json without apiKey) and `baseUrl`. A base URL is reported only when an
// environment variable sets it: that URL is the one value from the environment that a copy moves.
async function summary(dir, nonce, { env = {}, catalog = null } = {}) {
  checkNonce(nonce);
  const setup = await readSetup(dir);
  const authData = setup.auth.status === 'ok' ? setup.auth.data : {};
  const modelProviders = setup.models.status === 'ok' ? setup.models.data.providers : {};
  const ids = setupProviderIds(authData, modelProviders, env);
  const providers = [];
  let skippedProviders = 0;
  const valid = ids.filter((id) => PROVIDER_ID.test(id) && !FORBIDDEN_KEYS.has(id));
  const known = await knownProviders(valid.filter((id) => !own(modelProviders, id)), catalog);
  for (const id of ids) {
    // Provider IDs come from files a host controls; odd ones are counted, not shown.
    if (!valid.includes(id)) { skippedProviders++; continue; }
    const authEntry = own(authData, id) ? authData[id] : undefined;
    const modelsEntry = own(modelProviders, id) ? modelProviders[id] : undefined;
    const { kind, keySource, envVars, value } = providerKey(id, authEntry, modelsEntry, env);
    const definition = providerDefinition(modelsEntry);
    const baseUrl = providerBaseUrl(id, modelsEntry, env);
    providers.push({
      id,
      kind,
      keySource,
      ...(envVars ? { envVars } : {}),
      custom: modelsEntry !== undefined,
      models: definition ? definition.models : 0,
      extension: modelsEntry === undefined && !known.has(id),
      key: value ? fingerprint(nonce, { part: 'key', ...value }) : null,
      // The definition is compared with its effective base URL, so a destination that got its
      // URL from this machine's environment variable matches.
      definition: definition ? { kind: definition.kind, models: definition.models,
        fingerprint: fingerprint(nonce, { part: 'models', entry: definition.entry && baseUrl ? { ...definition.entry, baseUrl: baseUrl.url } : definition.entry }) } : null,
      baseUrl: baseUrl ? {
        source: baseUrl.source,
        ...(baseUrl.source === 'env' ? { envVar: baseUrl.envVar, url: baseUrl.url, alsoModels: baseUrl.alsoModels } : {}),
        fingerprint: fingerprint(nonce, { part: 'baseUrl', url: baseUrl.url }),
      } : null,
      fingerprint: fingerprint(nonce, providerRecord(authEntry, modelsEntry)),
    });
  }
  return {
    version: SUMMARY_VERSION,
    status: setup.status,
    files: { auth: setup.auth.status, models: setup.models.status, settings: setup.settings.status },
    providers,
    skippedProviders,
    selection: summarizeSelection(setup.settings, nonce),
  };
}

// ---------------------------------------------------------------------------------------
// S2: export the chosen items from a setup, check an untrusted import, and apply items.
//
// Items: what one copy moves. They hold secrets, so they only travel between this module,
// Electron's main process and one `railyard-relay pi-setup` stdin.
//   {
//     version: 1,
//     providers: { [id]: { auth?: { type: 'api_key', key, env? }, models?: <models.json provider> } },
//     selection: { enabledModels?, defaultProvider?, defaultModel?, defaultThinkingLevel? } | null,
//   }
// A provider has at least one part. Account sign-ins, `!command` and environment-variable
// keys and headers, and unknown types are never items.

const ITEMS_VERSION = 1;
const MAX_IMPORT_BYTES = 1024 * 1024;
const MAX_STRING_LENGTH = 8192;
const MAX_KEY_LENGTH = 200;
const MAX_DEPTH = 12;
const MAX_ENTRIES = 1000;
const MAX_BACKUPS = 3;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Pi 1.9.1's models.json fields (dist/core/model-config.js ProviderConfigSchema and friends).
// `oauth` is left out on purpose: it is an account sign-in.
const PROVIDER_FIELDS = new Set(['name', 'baseUrl', 'apiKey', 'api', 'headers', 'compat', 'authHeader', 'models', 'modelOverrides']);
const MODEL_FIELDS = new Set(['id', 'name', 'api', 'baseUrl', 'reasoning', 'thinkingLevelMap', 'input', 'inputLimits', 'cost',
  'promptCache', 'contextWindow', 'maxTokens', 'samplingParams', 'samplingParamsByThinkingLevel', 'headers', 'compat']);
const OVERRIDE_FIELDS = new Set(['name', 'reasoning', 'thinkingLevelMap', 'input', 'inputLimits', 'cost', 'promptCache',
  'contextWindow', 'maxTokens', 'samplingParams', 'samplingParamsByThinkingLevel', 'headers', 'compat']);

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const sameJson = (a, b) => canonicalJson(a === undefined ? null : a) === canonicalJson(b === undefined ? null : b);
const providerOf = (pattern) => (typeof pattern === 'string' && pattern.includes('/') ? pattern.slice(0, pattern.indexOf('/')) : null);

// How a key-like value (an apiKey, a header, a credential key) would resolve:
// 'literal', 'command' (`!…`) or 'env' (reads a variable that `ownEnv` doesn't supply).
function valueKind(value, ownEnv) {
  if (typeof value !== 'string') return 'invalid';
  if (value.startsWith('!')) return 'command';
  const stored = isObject(ownEnv) ? ownEnv : {};
  return envNames(value).every((name) => own(stored, name) && typeof stored[name] === 'string' && stored[name]) ? 'literal' : 'env';
}

// Every `headers` object in a models.json provider: the provider's, each model's and each override's.
function headerObjects(entry) {
  const found = [];
  if (!isObject(entry)) return found;
  if (entry.headers !== undefined) found.push(entry.headers);
  if (Array.isArray(entry.models)) for (const model of entry.models) if (isObject(model) && model.headers !== undefined) found.push(model.headers);
  if (isObject(entry.modelOverrides)) {
    for (const override of Object.values(entry.modelOverrides)) if (isObject(override) && override.headers !== undefined) found.push(override.headers);
  }
  return found;
}

// The worst way a models.json provider's key or headers resolve: 'command', 'env', 'invalid' or 'literal'.
function modelsEntryKind(entry) {
  const kinds = [];
  if (own(entry, 'apiKey')) kinds.push(valueKind(entry.apiKey));
  for (const headers of headerObjects(entry)) {
    if (!isObject(headers)) { kinds.push('invalid'); continue; }
    for (const value of Object.values(headers)) kinds.push(valueKind(value));
  }
  for (const worst of ['command', 'invalid', 'env']) if (kinds.includes(worst)) return worst;
  return 'literal';
}

// What a copy of one source provider's chosen parts would carry, and why any chosen part can't
// be copied. The key always travels as an auth.json api_key entry, wherever it comes from; the
// definition never carries the key; a base URL from the environment travels as models.json
// baseUrl. Returns { item | null, reasons: string[] }.
function exportProvider(id, authEntry, modelsEntry, parts, env) {
  const item = {};
  const reasons = [];
  const key = providerKey(id, authEntry, modelsEntry, env);
  const definition = providerDefinition(modelsEntry);
  if (definition && definition.kind === 'account') return { item: null, reasons: ['account'] };
  if (parts.includes('key')) {
    if (key.value) item.auth = { type: 'api_key', key: key.value.key, ...(key.value.env !== undefined ? { env: clone(key.value.env) } : {}) };
    else if (key.kind !== 'none') reasons.push(key.kind);
  }
  if (parts.includes('models') && definition) {
    if (definition.kind === 'literal') item.models = clone(definition.entry);
    else reasons.push(definition.kind);
  }
  if (parts.includes('baseUrl')) {
    const baseUrl = providerBaseUrl(id, modelsEntry, env);
    if (baseUrl && baseUrl.source === 'env' && !baseUrl.alsoModels) item.models = { ...(item.models ?? {}), baseUrl: baseUrl.url };
  }
  return { item: Object.keys(item).length ? item : null, reasons };
}

// The model selection limited to `providers`. Patterns without a provider (`gpt-5*`) can't be
// placed, so they are left out; so is a default model whose provider isn't in the list.
function limitSelection(source, providers) {
  if (!isObject(source)) return { selection: null, leftOut: 0 };
  const selection = {};
  let leftOut = 0;
  if (Array.isArray(source.enabledModels)) {
    const kept = [];
    for (const pattern of source.enabledModels) {
      if (typeof pattern === 'string' && pattern.length <= SELECTION_TEXT_LENGTH && providers.has(providerOf(pattern))) {
        if (!kept.includes(pattern)) kept.push(pattern);
      } else leftOut++;
    }
    if (kept.length) selection.enabledModels = kept;
  }
  if (typeof source.defaultProvider === 'string' && providers.has(source.defaultProvider)) {
    selection.defaultProvider = source.defaultProvider;
    if (typeof source.defaultModel === 'string' && source.defaultModel.length <= SELECTION_TEXT_LENGTH) selection.defaultModel = source.defaultModel;
  } else if (source.defaultProvider !== undefined || source.defaultModel !== undefined) leftOut++;
  if (THINKING_LEVELS.includes(source.defaultThinkingLevel)) selection.defaultThinkingLevel = source.defaultThinkingLevel;
  return { selection: Object.keys(selection).length ? selection : null, leftOut };
}

// Exports the items the user chose from the setup in `dir`.
//
// choices: {
//   providers: string[]   the provider IDs with a checked part (required; an empty list copies none)
//   parts?: { [id]: ('key' | 'models' | 'baseUrl')[] }   the checked parts (default: all of them)
//   selection?: boolean   copy the model selection, limited to those providers (default true)
//   alsoSelect?: string[] providers whose selection entries are kept although they aren't
//                         exported (the destination already has them)
// }
// options: { env, catalog }: this machine's environment, for keys and base URLs set there
// (default none), and Pi's own provider list (see summary()).
// Returns { items, leftOut }. `leftOut` is secret-free: [{ provider, reason }] for each checked
// provider with a part that can't be copied (account | env | command | unknown | missing |
// extension), plus `selection` (how many selection entries were dropped). A provider only a Pi
// extension provides is never exported, and nor are its selection entries.
async function exportItems(dir, choices, { env = {}, catalog = null } = {}) {
  if (!isObject(choices) || !Array.isArray(choices.providers)) throw new TypeError('choices.providers must list the checked provider IDs.');
  if (choices.parts !== undefined && (!isObject(choices.parts) || Object.entries(choices.parts).some(([id, list]) => FORBIDDEN_KEYS.has(id)
    || !Array.isArray(list) || list.some((part) => !PARTS.includes(part))))) {
    throw new TypeError('choices.parts must list key, models or baseUrl for each provider.');
  }
  if (choices.alsoSelect !== undefined && (!Array.isArray(choices.alsoSelect) || choices.alsoSelect.length > 1000
    || choices.alsoSelect.some((id) => typeof id !== 'string' || !PROVIDER_ID.test(id) || FORBIDDEN_KEYS.has(id)))) {
    throw new TypeError('choices.alsoSelect must list provider IDs.');
  }
  const setup = await readSetup(dir);
  const authData = setup.auth.status === 'ok' ? setup.auth.data : {};
  const modelProviders = setup.models.status === 'ok' ? setup.models.data.providers : {};
  const providers = {};
  const leftOut = [];
  const wanted = [...new Set(choices.providers)].filter((id) => typeof id === 'string' && PROVIDER_ID.test(id) && !FORBIDDEN_KEYS.has(id));
  const also = choices.alsoSelect ?? [];
  const known = await knownProviders([...new Set([...wanted, ...also])].filter((id) => !own(modelProviders, id)), catalog);
  for (const id of [...new Set(choices.providers)].sort()) {
    if (typeof id !== 'string' || !PROVIDER_ID.test(id) || FORBIDDEN_KEYS.has(id)) { leftOut.push({ provider: null, reason: 'invalid_id' }); continue; }
    const authEntry = own(authData, id) ? authData[id] : undefined;
    const modelsEntry = own(modelProviders, id) ? modelProviders[id] : undefined;
    if (authEntry === undefined && modelsEntry === undefined && !setupProviderIds({}, {}, env).includes(id)) { leftOut.push({ provider: id, reason: 'missing' }); continue; }
    if (modelsEntry === undefined && !known.has(id)) { leftOut.push({ provider: id, reason: 'extension' }); continue; }
    const parts = choices.parts && own(choices.parts, id) ? choices.parts[id] : PARTS;
    const { item, reasons } = exportProvider(id, authEntry, modelsEntry, parts, env);
    if (item) providers[id] = item;
    if (reasons.length) leftOut.push({ provider: id, reason: reasons[0] });
    else if (!item) leftOut.push({ provider: id, reason: 'unknown' });
  }
  const wantSelection = choices.selection !== false && setup.settings.status === 'ok';
  const selectable = new Set([...Object.keys(providers), ...also.filter((id) => own(modelProviders, id) || known.has(id))]);
  const { selection, leftOut: selectionLeftOut } = wantSelection
    ? limitSelection(setup.settings.data, selectable) : { selection: null, leftOut: 0 };
  return { items: { version: ITEMS_VERSION, providers, selection }, leftOut: { providers: leftOut, selection: selectionLeftOut } };
}

// ---- Checking untrusted items -------------------------------------------------------------

class ImportError extends Error {}
const refuse = (message) => { throw new ImportError(message); };

// Any JSON value: bounded depth, string and key lengths, entry counts, and no keys that
// could reach an object's prototype.
function checkJson(value, where, depth = 0) {
  if (depth > MAX_DEPTH) refuse(`${where} is nested too deeply.`);
  if (typeof value === 'string') { if (value.length > MAX_STRING_LENGTH) refuse(`${where} has a value that is too long.`); return; }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') { if (!Number.isFinite(value)) refuse(`${where} has a number that isn't finite.`); return; }
  if (Array.isArray(value)) {
    if (value.length > MAX_ENTRIES) refuse(`${where} has too many entries.`);
    for (const entry of value) checkJson(entry, where, depth + 1);
    return;
  }
  if (!isObject(value)) refuse(`${where} has a value of an unexpected type.`);
  const keys = Object.keys(value);
  if (keys.length > MAX_ENTRIES) refuse(`${where} has too many entries.`);
  for (const key of keys) {
    if (key.length > MAX_KEY_LENGTH || FORBIDDEN_KEYS.has(key)) refuse(`${where} has a field name that isn't allowed.`);
    checkJson(value[key], where, depth + 1);
  }
}

function onlyFields(object, allowed, where) {
  if (!isObject(object)) refuse(`${where} must be an object.`);
  for (const key of Object.keys(object)) if (!allowed.has(key)) refuse(`${where} has a field ${PRODUCT_NAME} doesn't import.`);
}

function checkKeyValue(value, ownEnv, where) {
  if (typeof value !== 'string' || value === '') refuse(`${where} must be a non-empty text value.`);
  const kind = valueKind(value, ownEnv);
  if (kind === 'command') refuse(`${where} runs a command (!command). ${PRODUCT_NAME} never imports commands.`);
  if (kind === 'env') refuse(`${where} reads an environment variable. Set it on this computer instead.`);
}

function checkHeaders(headers, where) {
  if (!isObject(headers)) refuse(`${where} must be an object.`);
  for (const value of Object.values(headers)) checkKeyValue(value, undefined, where);
}

function checkUrl(value, where) {
  if (typeof value !== 'string' || value === '') refuse(`${where} must be a URL.`);
  let url;
  try { url = new URL(value); } catch { refuse(`${where} must be a URL.`); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') refuse(`${where} must be an http or https URL.`);
}

function checkModelsEntry(entry, where) {
  if (isObject(entry) && own(entry, 'oauth')) refuse(`${where} is an account sign-in. Account sign-ins are never copied.`);
  onlyFields(entry, PROVIDER_FIELDS, where);
  for (const field of ['name', 'api']) if (own(entry, field) && typeof entry[field] !== 'string') refuse(`${where} ${field} must be text.`);
  if (own(entry, 'authHeader') && typeof entry.authHeader !== 'boolean') refuse(`${where} authHeader must be true or false.`);
  if (own(entry, 'baseUrl')) checkUrl(entry.baseUrl, `${where} baseUrl`);
  if (own(entry, 'apiKey')) checkKeyValue(entry.apiKey, undefined, `${where} apiKey`);
  if (own(entry, 'headers')) checkHeaders(entry.headers, `${where} headers`);
  if (own(entry, 'models')) {
    if (!Array.isArray(entry.models)) refuse(`${where} models must be a list.`);
    for (const model of entry.models) {
      onlyFields(model, MODEL_FIELDS, `${where} model`);
      if (typeof model.id !== 'string' || model.id === '' || model.id.length > SELECTION_TEXT_LENGTH) refuse(`${where} has a model without a valid id.`);
      if (own(model, 'baseUrl')) checkUrl(model.baseUrl, `${where} model baseUrl`);
      if (own(model, 'headers')) checkHeaders(model.headers, `${where} model headers`);
    }
  }
  if (own(entry, 'modelOverrides')) {
    if (!isObject(entry.modelOverrides)) refuse(`${where} modelOverrides must be an object.`);
    for (const override of Object.values(entry.modelOverrides)) {
      onlyFields(override, OVERRIDE_FIELDS, `${where} model override`);
      if (own(override, 'headers')) checkHeaders(override.headers, `${where} model override headers`);
    }
  }
}

function checkAuthEntry(entry, where) {
  if (isObject(entry) && entry.type === 'oauth') refuse(`${where} is an account sign-in. Account sign-ins are never copied.`);
  onlyFields(entry, new Set(['type', 'key', 'env']), where);
  if (entry.type !== 'api_key') refuse(`${where} has a credential type ${PRODUCT_NAME} doesn't import.`);
  if (own(entry, 'env')) {
    if (!isObject(entry.env)) refuse(`${where} env must be an object.`);
    for (const [name, value] of Object.entries(entry.env)) {
      if (!ENV_NAME.test(name)) refuse(`${where} env has a variable name that isn't allowed.`);
      if (typeof value !== 'string') refuse(`${where} env values must be text.`);
      if (value.startsWith('!')) refuse(`${where} env runs a command (!command). ${PRODUCT_NAME} never imports commands.`);
    }
  }
  checkKeyValue(entry.key, entry.env, `${where} key`);
}

function checkSelection(selection) {
  if (selection === null || selection === undefined) return;
  onlyFields(selection, new Set(SELECTION_KEYS), 'The model selection');
  if (own(selection, 'enabledModels')) {
    if (!Array.isArray(selection.enabledModels)) refuse('The model selection must be a list.');
    for (const pattern of selection.enabledModels) {
      if (typeof pattern !== 'string' || pattern === '' || pattern.length > SELECTION_TEXT_LENGTH) refuse('The model selection has an entry that isn\'t valid.');
    }
  }
  if (own(selection, 'defaultProvider') && (typeof selection.defaultProvider !== 'string' || !PROVIDER_ID.test(selection.defaultProvider))) refuse('The default provider isn\'t valid.');
  if (own(selection, 'defaultModel') && (typeof selection.defaultModel !== 'string' || selection.defaultModel.length > SELECTION_TEXT_LENGTH)) refuse('The default model isn\'t valid.');
  if (own(selection, 'defaultThinkingLevel') && !THINKING_LEVELS.includes(selection.defaultThinkingLevel)) refuse('The default thinking level isn\'t valid.');
}

// Checks items that came from somewhere else (a host may be compromised). `input` is the
// JSON text or an already parsed value. Returns { ok: true, items } with a fresh copy, or
// { ok: false, error } with a message that names fields and providers, never values.
function validateItems(input) {
  try {
    let text = input;
    if (typeof input !== 'string') {
      try { text = JSON.stringify(input); } catch { refuse('The Pi setup isn\'t valid JSON.'); }
      if (typeof text !== 'string') refuse('The Pi setup isn\'t valid JSON.');
    }
    if (Buffer.byteLength(text) > MAX_IMPORT_BYTES) refuse('The Pi setup is larger than 1 MiB.');
    let items;
    try { items = JSON.parse(text); } catch { refuse('The Pi setup isn\'t valid JSON.'); }
    onlyFields(items, new Set(['version', 'providers', 'selection']), 'The Pi setup');
    if (items.version !== ITEMS_VERSION) refuse(`The Pi setup comes from a different version of ${PRODUCT_NAME}.`);
    if (!isObject(items.providers)) refuse('The Pi setup has no providers object.');
    checkJson(items, 'The Pi setup');
    for (const [id, provider] of Object.entries(items.providers)) {
      if (!PROVIDER_ID.test(id) || FORBIDDEN_KEYS.has(id)) refuse('The Pi setup has a provider with a name that isn\'t allowed.');
      const where = `Provider ${id}`;
      onlyFields(provider, new Set(['auth', 'models']), where);
      if (provider.auth === undefined && provider.models === undefined) refuse(`${where} is empty.`);
      if (provider.auth !== undefined) checkAuthEntry(provider.auth, where);
      if (provider.models !== undefined) checkModelsEntry(provider.models, where);
    }
    checkSelection(items.selection);
    return { ok: true, items: { version: items.version, providers: items.providers, selection: items.selection ?? null } };
  } catch (error) {
    if (error instanceof ImportError) return { ok: false, error: error.message };
    return { ok: false, error: 'The Pi setup couldn\'t be checked.' };
  }
}

// Every base URL a models.json provider sends requests to: its own and its models'.
function endpoints(entry) {
  const urls = [];
  if (!isObject(entry)) return urls;
  if (typeof entry.baseUrl === 'string') urls.push(entry.baseUrl);
  if (Array.isArray(entry.models)) for (const model of entry.models) if (isObject(model) && typeof model.baseUrl === 'string') urls.push(model.baseUrl);
  return [...new Set(urls)].sort();
}

// Whether copying `incoming` over the destination's provider needs the user's own
// confirmation: it would send requests, and so the destination's key and prompts, to a URL
// the destination doesn't use now. That is a changed base URL (the provider's or a model's),
// or a credential `env` variable the key doesn't read (OPENAI_BASE_URL, for example) that
// differs from the destination's. A provider that is new at the destination and brings its
// own key is exempt: only that key can be sent. Returns { provider, from, to, env } or null;
// `env` lists variable names only.
function baseUrlChange(id, incoming, destAuth, destModels) {
  const isNew = destAuth === undefined && destModels === undefined;
  const ownKey = incoming.auth !== undefined || (isObject(incoming.models) && own(incoming.models, 'apiKey'));
  if (isNew && ownKey) return null;
  const from = endpoints(destModels);
  const to = incoming.models === undefined ? from : endpoints(incoming.models);
  const urlChanged = incoming.models !== undefined && (to.some((url) => !from.includes(url))
    || (isObject(destModels) ? destModels.baseUrl : undefined) !== incoming.models.baseUrl);
  const destEnv = isObject(destAuth) && isObject(destAuth.env) ? destAuth.env : {};
  const keyNames = incoming.auth ? envNames(incoming.auth.key) : [];
  const env = incoming.auth && isObject(incoming.auth.env)
    ? Object.keys(incoming.auth.env).filter((name) => !keyNames.includes(name) && destEnv[name] !== incoming.auth.env[name]).sort() : [];
  if (!urlChanged && !env.length) return null;
  return { provider: id, from, to, env };
}

// Checks an import and compares it with the setup in `dir`. Returns { ok: false, error } or
// { ok: true, items, baseUrlChanges }: each change lists the provider and both URL lists, and
// apply() holds that provider unless decisions.confirmedBaseUrls names it.
async function checkImport(dir, input) {
  const checked = validateItems(input);
  if (!checked.ok) return checked;
  const setup = await readSetup(dir);
  const authData = setup.auth.status === 'ok' ? setup.auth.data : {};
  const modelProviders = setup.models.status === 'ok' ? setup.models.data.providers : {};
  const baseUrlChanges = [];
  for (const [id, incoming] of Object.entries(checked.items.providers)) {
    const change = baseUrlChange(id, incoming, own(authData, id) ? authData[id] : undefined, own(modelProviders, id) ? modelProviders[id] : undefined);
    if (change) baseUrlChanges.push(change);
  }
  return { ok: true, items: checked.items, baseUrlChanges };
}

// ---- Writing --------------------------------------------------------------------------------

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

// A lock compatible with proper-lockfile, which Pi uses: the lock is the directory
// `<file>.lock`, made with mkdir, and is stale once its mtime is 30 s old.
async function acquireLock(lockPath, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(lockPath);
      return async () => { await rm(lockPath, { recursive: true, force: true }); };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
    }
    try {
      const info = await stat(lockPath);
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS) { await rm(lockPath, { recursive: true, force: true }); continue; }
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`${basename(lockPath, '.lock')} is in use by another program, probably Pi. Try again.`);
    await sleep(25 + Math.floor(Math.random() * 50));
  }
}

const backupStamp = (date) => date.toISOString().replace(/[-:.]/gu, '');
const backupPattern = (name) => new RegExp(`^${name.replace(/[.]/gu, '\\.')}\\.railyard-backup-\\d{8}T\\d{9}Z(?:-\\d+)?$`, 'u');

// Backups made within one millisecond get `-1`, `-2`, … after the newest existing one, so a
// pruned name is never reused for a newer backup.
async function writeBackup(target, bytes, now) {
  const base = `${target}.railyard-backup-${backupStamp(now)}`;
  const prefix = basename(base);
  let next = 0;
  for (const name of await readdir(dirname(target))) {
    if (name === prefix) next = Math.max(next, 1);
    const match = name.startsWith(`${prefix}-`) ? /^\d+$/u.exec(name.slice(prefix.length + 1)) : null;
    if (match) next = Math.max(next, Number(match[0]) + 1);
  }
  for (let attempt = next; ; attempt++) {
    const path = attempt ? `${base}-${attempt}` : base;
    try {
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
      await chmod(path, 0o600);
      return path;
    } catch (error) {
      if (!error || error.code !== 'EEXIST' || attempt > next + 100) throw error;
    }
  }
}

// Keeps the newest MAX_BACKUPS backups of `target`. Names sort by time.
async function pruneBackups(target) {
  const folder = dirname(target);
  const pattern = backupPattern(basename(target));
  const sortKey = (name) => name.replace(/Z$/u, 'Z-0').replace(/-(\d+)$/u, (_, n) => `-${n.padStart(6, '0')}`);
  const backups = (await readdir(folder)).filter((name) => pattern.test(name)).sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
  for (const name of backups.slice(0, Math.max(0, backups.length - MAX_BACKUPS))) await rm(join(folder, name), { force: true });
}

// Writes `data` to a new 0600 temporary file next to `target`, flushed to disk, and returns its
// path. If anything fails, the temporary file is removed.
async function writeTemp(target, data) {
  const temp = join(dirname(target), `.${basename(target)}.railyard-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(data);
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = undefined;
    return temp;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// The file a write goes to: the real file behind a symlink, so the link survives.
async function writeTarget(path) {
  try { return await realpath(path); } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
    return join(await realpath(dirname(path)), basename(path));
  }
}

// Reads one file under its lock, lets `merge` change the parsed data, and prepares the new
// text if it changed; nothing is written. The lock (Pi's: auth.json on its realpath,
// settings.json on the path as given, models.json none) is added to `releases` and stays held
// until the caller has committed every file. Returns { name, changed, data, target, current, text }.
async function prepareFile(dir, name, merge, context, releases) {
  const path = resolve(dir, name);
  const target = await writeTarget(path);
  const lockPath = name === FILES.auth ? `${target}.lock` : name === FILES.settings ? `${path}.lock` : null;
  if (lockPath) releases.push(await acquireLock(lockPath, context.lockWaitMs));
  const current = await readJsonFileWithBytes(target, { comments: name === FILES.models });
  if (current.status !== 'ok' && current.status !== 'missing') {
    throw new Error(`${name} in Pi's folder is ${current.status.replace('_', ' ')}, so it was left unchanged. Fix or remove it, then try again.`);
  }
  const data = current.status === 'ok' ? current.data : {};
  if (!merge(data)) return { name, changed: false, data };
  const text = `${JSON.stringify(data, null, 2)}\n`;
  // Pi ignores every custom provider when any entry breaks its schema, so a merged
  // models.json is checked with Pi itself before anything is written.
  if (name === FILES.models && context.checkModels) {
    const problem = await context.checkModels(text, dir);
    if (problem) throw new Error(`Pi would reject models.json after this copy, so nothing in it was changed. ${problem}`);
  }
  return { name, changed: true, data, target, current, text };
}

// Writes the prepared files all at once: each to its own temporary file, then a backup of each
// existing one, then the renames into place. If a rename fails, the files already renamed are
// put back from their backups (a file that didn't exist is removed), so the folder is either
// all old or all new. Returns the backup paths. On failure nothing new is left behind, only
// the backup of a file that could not be put back, which the error names.
async function commitFiles(files, context) {
  const temps = [];
  const backups = [];
  let renamed = 0;
  try {
    for (const file of files) temps.push(await writeTemp(file.target, file.text));
    for (const file of files) backups.push(file.current.status === 'ok' ? await writeBackup(file.target, file.current.bytes, context.now()) : null);
    for (; renamed < files.length; renamed++) await context.rename(temps[renamed], files[renamed].target);
  } catch (error) {
    const stranded = [];
    for (let index = renamed - 1; index >= 0; index--) {
      try {
        if (backups[index]) await context.rename(backups[index], files[index].target);
        else await rm(files[index].target, { force: true });
        backups[index] = null;
      } catch {
        stranded.push(backups[index] ? `${files[index].name} (its previous version is in ${basename(backups[index])})` : `${files[index].name} (which didn't exist before)`);
      }
    }
    for (const temp of temps.slice(renamed)) await rm(temp, { force: true }).catch(() => {});
    for (const [index, backup] of backups.entries()) if (backup && index >= renamed) await rm(backup, { force: true }).catch(() => {});
    if (stranded.length) {
      const failure = new Error(`${error && error.message ? error.message : 'A file couldn\'t be written.'} Then ${stranded.join(' and ')} couldn't be put back.`);
      failure.code = error && error.code;
      throw failure;
    }
    throw error;
  }
  // The copy is done; pruning old backups is best effort.
  for (const [index, file] of files.entries()) if (backups[index]) await pruneBackups(file.target).catch(() => {});
  return backups.filter(Boolean);
}

// A provider is usable at the destination if it has a credential in auth.json or a custom
// provider definition in models.json (with its own key, or none for a local server).
function usableProviders(authData, modelProviders) {
  const usable = new Set();
  for (const [id, entry] of Object.entries(authData)) if (isObject(entry) && (entry.type === 'api_key' || entry.type === 'oauth')) usable.add(id);
  for (const [id, entry] of Object.entries(modelProviders)) if (isObject(entry)) usable.add(id);
  return usable;
}

// decisions.providers values: 'keep' | 'replace' for every part, or { key?, models? } per part.
const DECISION_VALUES = new Set(['keep', 'replace']);
function checkDecisions(decisions) {
  if (decisions === undefined || decisions === null) return { providers: {}, selection: 'keep', confirmed: new Set() };
  if (!isObject(decisions)) throw new TypeError('decisions must be an object.');
  const providers = decisions.providers ?? {};
  if (!isObject(providers) || Object.values(providers).some((value) => !DECISION_VALUES.has(value)
    && !(isObject(value) && Object.entries(value).every(([part, choice]) => (part === 'key' || part === 'models') && DECISION_VALUES.has(choice))))) {
    throw new TypeError('decisions.providers values must be keep or replace, for the provider or for its key and models.');
  }
  const selection = decisions.selection ?? 'keep';
  if (!['keep', 'replace', 'add'].includes(selection)) throw new TypeError('decisions.selection must be keep, replace or add.');
  const confirmed = decisions.confirmedBaseUrls ?? [];
  if (!Array.isArray(confirmed)) throw new TypeError('decisions.confirmedBaseUrls must be a list of provider IDs.');
  return { providers, selection, confirmed: new Set(confirmed) };
}

// The decision for one part ('auth' is the key) of a provider that differs; keep by default.
function partDecision(providerDecisions, id, part) {
  const value = own(providerDecisions, id) ? providerDecisions[id] : 'keep';
  if (typeof value === 'string') return value;
  const name = part === 'auth' ? 'key' : 'models';
  return own(value, name) ? value[name] : 'keep';
}

// Whether a selection pattern names a model the destination knows. `known` is Pi's list there:
// provider → lower-case model IDs. Pi's own matching (dist/core/model-resolver.js) is followed
// loosely: a `:level` suffix is ignored, a glob needs one match, and a plain ID matches exactly or
// as part of an ID (Pi's fuzzy match), on its own provider or as another provider's whole ID.
function namesKnownModel(pattern, known) {
  const provider = providerOf(pattern);
  let text = pattern.slice(provider.length + 1);
  const colon = text.lastIndexOf(':');
  if (colon > 0 && THINKING_LEVELS.includes(text.slice(colon + 1))) text = text.slice(0, colon);
  const ids = known.get(provider) ?? new Set();
  const lower = text.toLowerCase();
  if (/[*?[]/u.test(text)) {
    const source = [...lower].map((char) => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[\\^$.|+()[\]{}]/u, '\\$&'))).join('');
    const glob = new RegExp(`^${source}$`, 'u');
    return [...ids].some((id) => glob.test(id)) || ids.has(lower);
  }
  if (ids.has(lower) || [...ids].some((id) => id.includes(lower))) return true;
  const whole = pattern.toLowerCase();
  return [...known.values()].some((other) => other.has(whole));
}

// Drops selection entries naming models the destination won't know. A provider Pi didn't list
// at all is judged only if it isn't built in (a built-in one may list nothing without its own
// credentials, so its entries are kept). Returns { selection, notDefined }.
function knownSelection(selection, known, defined) {
  const judged = (provider) => known.has(provider) || (!BUILTIN_PROVIDERS.has(provider) && !defined.has(provider));
  const notDefined = [];
  const next = { ...selection };
  if (Array.isArray(selection.enabledModels)) {
    next.enabledModels = selection.enabledModels.filter((pattern) => {
      const keep = !judged(providerOf(pattern)) || namesKnownModel(pattern, known);
      if (!keep) notDefined.push(pattern);
      return keep;
    });
    if (!next.enabledModels.length) delete next.enabledModels;
  }
  if (typeof selection.defaultProvider === 'string' && typeof selection.defaultModel === 'string' && judged(selection.defaultProvider)
    && !namesKnownModel(`${selection.defaultProvider}/${selection.defaultModel}`, known)) {
    const name = `${selection.defaultProvider}/${selection.defaultModel}`;
    if (!notDefined.includes(name)) notDefined.push(name);
    delete next.defaultProvider;
    delete next.defaultModel;
  }
  return { selection: Object.keys(next).length ? next : null, notDefined };
}

// Merges the selection in `incoming` into settings `data`. Returns the outcome name.
function mergeSelection(data, incoming, mode) {
  const present = SELECTION_KEYS.filter((key) => data[key] !== undefined);
  const provided = SELECTION_KEYS.filter((key) => incoming[key] !== undefined);
  if (!present.length) {
    for (const key of provided) data[key] = clone(incoming[key]);
    return 'added';
  }
  if (provided.every((key) => sameJson(data[key], incoming[key]))) return 'skipped';
  if (mode === 'keep') return 'kept';
  if (mode === 'replace') {
    for (const key of provided) data[key] = clone(incoming[key]);
    if (incoming.defaultProvider !== undefined && incoming.defaultModel === undefined) delete data.defaultModel;
    return 'replaced';
  }
  // add: missing models only. No enabledModels at all means every model is enabled already.
  let changed = false;
  if (Array.isArray(data.enabledModels) && incoming.enabledModels) {
    for (const pattern of incoming.enabledModels) {
      if (!data.enabledModels.includes(pattern)) { data.enabledModels.push(pattern); changed = true; }
    }
  }
  if (data.defaultProvider === undefined && data.defaultModel === undefined && incoming.defaultProvider !== undefined) {
    data.defaultProvider = incoming.defaultProvider;
    if (incoming.defaultModel !== undefined) data.defaultModel = incoming.defaultModel;
    changed = true;
  }
  if (data.defaultThinkingLevel === undefined && incoming.defaultThinkingLevel !== undefined) {
    data.defaultThinkingLevel = incoming.defaultThinkingLevel;
    changed = true;
  }
  return changed ? 'added_missing' : 'skipped';
}

// Applies items to the setup in `dir`.
//
// decisions: {
//   providers?: { [id]: 'keep' | 'replace' | { key?, models? } }   for parts that differ; default keep
//   selection?: 'keep' | 'replace' | 'add'          for a selection that differs; default keep
//   confirmedBaseUrls?: string[]                    providers whose base URL change the user confirmed
// }
// options: { checkModels, listModels } (piModelsCheck, piModelList), and for tests { rename, now, lockWaitMs }.
//
// Items are checked again with validateItems(), so nothing unsafe is ever written. Returns a
// secret-free result: provider IDs per outcome, the selection outcome, which files were
// written and the backup paths. The files change all at once or not at all: if a write fails,
// none has changed, and the error carries `result` (no file written, no backup).
async function apply(dir, items, decisions, options = {}) {
  const checked = validateItems(items);
  if (!checked.ok) throw new Error(checked.error);
  const { providers: providerDecisions, selection: selectionMode, confirmed } = checkDecisions(decisions);
  const context = {
    rename: options.rename ?? rename,
    now: options.now ?? (() => new Date()),
    lockWaitMs: options.lockWaitMs ?? LOCK_WAIT_MS,
    checkModels: options.checkModels ?? null,
    listModels: options.listModels ?? null,
  };
  const incoming = checked.items;
  const result = {
    agentDirCreated: false,
    providers: { added: [], replaced: [], kept: [], skipped: [], held: [] },
    selection: { outcome: 'none', leftOut: 0, notDefined: [] },
    files: { models: 'unchanged', auth: 'unchanged', settings: 'unchanged' },
    backups: [],
  };
  try {
    try {
      const info = await stat(dir);
      if (!info.isDirectory()) throw new Error('Pi\'s folder is not a folder.');
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      result.agentDirCreated = true;
    }

    // Decide each part of each provider against the destination as it is now; each write
    // re-reads its file. The key part is compared with the destination's effective key: its
    // auth.json entry, else its models.json apiKey.
    const setup = await readSetup(dir);
    const destAuth = setup.auth.status === 'ok' ? setup.auth.data : {};
    const destModels = setup.models.status === 'ok' ? setup.models.data.providers : {};
    const actions = {}; // id → { auth?, models? }: add | replace | keep | skip, or 'hold'
    for (const id of Object.keys(incoming.providers).sort()) {
      const item = incoming.providers[id];
      const authEntry = own(destAuth, id) ? destAuth[id] : undefined;
      const modelsEntry = own(destModels, id) ? destModels[id] : undefined;
      const currentKey = authEntry !== undefined ? authEntry
        : isObject(modelsEntry) && own(modelsEntry, 'apiKey') ? { type: 'api_key', key: modelsEntry.apiKey } : undefined;
      const parts = {};
      if (item.auth !== undefined) {
        parts.auth = currentKey === undefined ? 'add' : sameJson(item.auth, currentKey) ? 'skip'
          : partDecision(providerDecisions, id, 'auth') === 'replace' ? 'replace' : 'keep';
      }
      if (item.models !== undefined) {
        const same = isObject(modelsEntry) && Object.keys(item.models).every((field) => sameJson(item.models[field], modelsEntry[field]));
        parts.models = modelsEntry === undefined ? 'add' : same ? 'skip'
          : partDecision(providerDecisions, id, 'models') === 'replace' ? 'replace' : 'keep';
      }
      // What is written must not send requests (and a key) somewhere new unless confirmed; a
      // provider that is new here and brings its own key is exempt (see baseUrlChange).
      const written = Object.fromEntries(Object.entries(parts).filter(([, action]) => action === 'add' || action === 'replace').map(([part]) => [part, item[part]]));
      const hold = Object.keys(written).length && !confirmed.has(id) && baseUrlChange(id, written, authEntry, modelsEntry);
      actions[id] = hold ? 'hold' : parts;
    }
    const writes = (part) => Object.keys(actions).filter((id) => actions[id] !== 'hold' && (actions[id][part] === 'add' || actions[id][part] === 'replace'));
    // An added part is only written if the file still lacks it when re-read. A replaced
    // definition gets the fields that come in; the destination's other fields (its apiKey) stay.
    const mergePart = (part, target) => {
      let changed = false;
      for (const id of writes(part)) {
        const value = incoming.providers[id][part];
        if (actions[id][part] === 'add' && own(target, id)) continue;
        if (part === 'models' && isObject(target[id])) {
          for (const [field, fieldValue] of Object.entries(value)) {
            if (sameJson(target[id][field], fieldValue)) continue;
            target[id][field] = clone(fieldValue);
            changed = true;
          }
          continue;
        }
        if (own(target, id) && sameJson(target[id], value)) continue;
        target[id] = clone(value);
        changed = true;
      }
      return changed;
    };
    // Every changed file is prepared (merged, and models.json checked with Pi) before any is
    // written; auth.json's and settings.json's locks are held until all are written together.
    const releases = [];
    try {
      const prepared = {};
      let modelProviders = destModels;
      if (writes('models').length) {
        prepared.models = await prepareFile(dir, FILES.models, (data) => {
          if (!isObject(data.providers)) {
            if (own(data, 'providers')) throw new Error('models.json in Pi\'s folder has no providers object, so it was left unchanged.');
            data.providers = {};
          }
          return mergePart('models', data.providers);
        }, context, releases);
        modelProviders = prepared.models.data.providers;
      }
      let authData = destAuth;
      if (writes('auth').length) {
        prepared.auth = await prepareFile(dir, FILES.auth, (data) => mergePart('auth', data), context, releases);
        authData = prepared.auth.data;
      }
      let selectionOutcome = 'none';
      if (incoming.selection) {
        // Only selection entries for providers usable here after the copy,
        let { selection, leftOut } = limitSelection(incoming.selection, usableProviders(authData, modelProviders));
        result.selection.leftOut = leftOut;
        // and for models Pi here will know after the copy (built in, or defined in models.json).
        if (selection && context.listModels) {
          const providers = [...new Set([...(selection.enabledModels ?? []).map(providerOf), ...(selection.defaultProvider ? [selection.defaultProvider] : [])])].sort();
          let modelsText = prepared.models && prepared.models.changed ? prepared.models.text : null;
          if (modelsText === null) {
            const current = await readJsonFileWithBytes(join(dir, FILES.models), { comments: true });
            modelsText = current.status === 'ok' ? current.bytes.toString('utf8') : null;
          }
          const known = await context.listModels(modelsText, providers, dir).catch(() => null);
          if (known instanceof Map) {
            const filtered = knownSelection(selection, known, new Set(Object.keys(modelProviders)));
            selection = filtered.selection;
            result.selection.notDefined = filtered.notDefined;
          }
        }
        if (selection) {
          prepared.settings = await prepareFile(dir, FILES.settings, (data) => {
            selectionOutcome = mergeSelection(data, selection, selectionMode);
            return selectionOutcome === 'added' || selectionOutcome === 'replaced' || selectionOutcome === 'added_missing';
          }, context, releases);
        }
      }
      // models.json has no lock: if it changed while the locks were awaited, start again.
      if (prepared.models && prepared.models.changed) {
        const now = await readJsonFileWithBytes(prepared.models.target, { comments: true });
        const was = prepared.models.current;
        if (now.status !== was.status || (now.bytes && !now.bytes.equals(was.bytes))) {
          throw new Error('models.json in Pi\'s folder changed during the copy, so nothing was changed. Try again.');
        }
      }
      const changed = Object.entries(prepared).filter(([, file]) => file.changed);
      result.backups.push(...await commitFiles(changed.map(([, file]) => file), context));
      for (const [key] of changed) result.files[key] = 'written';
      result.selection.outcome = selectionOutcome;
    } finally {
      for (const release of releases.reverse()) await release().catch(() => {});
    }
    for (const id of Object.keys(actions)) {
      if (actions[id] === 'hold') { result.providers.held.push({ provider: id, reason: 'confirm_base_url' }); continue; }
      const done = Object.values(actions[id]);
      const bucket = done.includes('replace') ? 'replaced' : done.includes('add') ? 'added' : done.includes('keep') ? 'kept' : 'skipped';
      result.providers[bucket].push(id);
    }
    return result;
  } catch (error) {
    const failure = new Error(error && error.message ? error.message : 'The Pi setup couldn\'t be applied.');
    failure.code = error && error.code;
    failure.result = result;
    throw failure;
  }
}


// Returns a checkModels(text, agentDir) for apply(): it asks Pi (`pi --list-models`) to load
// the candidate models.json from a private folder inside the agent folder (the file can hold
// keys, which must not go anywhere else), with no credentials in the environment. Resolves
// to null when Pi accepts it, or to Pi's schema errors (field paths only, never values).
// `findPiPath` resolves to Pi's executable or null.
function piModelsCheck(findPiPath, { timeoutMs = 30_000, extraEnv = {} } = {}) {
  return async (text, agentDir) => {
    const piPath = await findPiPath();
    if (!piPath) return 'Pi was not found to check it.';
    await mkdir(agentDir, { recursive: true, mode: 0o700 });
    const folder = join(agentDir, `.railyard-check-${randomBytes(6).toString('hex')}`);
    await mkdir(folder, { mode: 0o700 });
    try {
      await writeFile(join(folder, FILES.models), text, { mode: 0o600 });
      const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: folder, PI_CODING_AGENT_DIR: folder, ...extraEnv };
      const output = await new Promise((resolveOutput) => {
        execFile(piPath, ['--list-models'], { env, cwd: folder, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
          resolveOutput({ error, text: `${stdout}\n${stderr}` });
        });
      });
      if (/models\.json error/u.test(output.text)) {
        const paths = output.text.split('\n').map((line) => /^\s*- ([\w$.[\]-]{1,200}): (must [\w ,=<>-]{1,80})$/u.exec(line)).filter(Boolean).slice(0, 5);
        return paths.length ? paths.map((match) => `${match[1]} ${match[2]}.`).join(' ') : 'Its schema check failed.';
      }
      if (output.error) return 'Pi could not check it.';
      return null;
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  };
}

// The models Pi knows: `pi --list-models --no-extensions --offline`, as Railyard runs Pi, in a
// private folder with `modelsText` (a models.json, or null) and a stand-in key for each of
// `providers`, so Pi lists every model of those providers rather than only signed-in ones. No real
// credential and none of this machine's environment besides PATH reaches Pi. The folder is made
// inside `parent` (the agent folder, since models.json can hold keys), or in the system temporary
// folder when there is no models.json. Resolves to a Map of provider → lower-case model IDs, or
// null when Pi can't be run or its output can't be read.
function piModelList(findPiPath, { timeoutMs = 30_000, extraEnv = {} } = {}) {
  return async (modelsText, providers, parent = null) => {
    const piPath = await findPiPath();
    if (!piPath) return null;
    const ids = [...new Set(providers)].filter((id) => typeof id === 'string' && PROVIDER_ID.test(id) && !FORBIDDEN_KEYS.has(id));
    let folder;
    if (modelsText !== null && parent) {
      folder = join(parent, `.railyard-list-${randomBytes(6).toString('hex')}`);
      await mkdir(folder, { mode: 0o700 });
    } else folder = await mkdtemp(join(tmpdir(), 'railyard-pi-list-'));
    try {
      if (modelsText !== null) await writeFile(join(folder, FILES.models), modelsText, { mode: 0o600 });
      await writeFile(join(folder, FILES.auth), JSON.stringify(Object.fromEntries(ids.map((id) => [id, { type: 'api_key', key: 'railyard-model-list' }]))), { mode: 0o600 });
      const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: folder, PI_CODING_AGENT_DIR: folder, PI_OFFLINE: '1', ...extraEnv };
      const output = await new Promise((resolveOutput) => {
        execFile(piPath, ['--list-models', '--no-extensions', '--offline'], { env, cwd: folder, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
          resolveOutput({ error, stdout: String(stdout), stderr: String(stderr) });
        });
      });
      const lines = output.stdout.split('\n');
      const header = lines.findIndex((line) => /^provider\s+model(\s|$)/u.test(line));
      if (header < 0) return /No models available/u.test(`${output.stdout}\n${output.stderr}`) && !output.error ? new Map() : null;
      const known = new Map();
      for (const line of lines.slice(header + 1)) {
        const [provider, model] = line.trim().split(/\s+/u);
        if (!provider || !model || !PROVIDER_ID.test(provider) || model.length > SELECTION_TEXT_LENGTH) continue;
        if (!known.has(provider)) known.set(provider, new Set());
        known.get(provider).add(model.toLowerCase());
      }
      return known;
    } catch {
      return null;
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  };
}

module.exports = {
  piModelsCheck, piModelList, BUILTIN_PROVIDERS, PARTS, PROVIDER_ENV_NAMES,
  summary, agentDir, exportItems, validateItems, checkImport, apply,
  FILES, SUMMARY_VERSION, ITEMS_VERSION, MAX_IMPORT_BYTES, canonicalJson, envNames, stripJsonComments,
};
