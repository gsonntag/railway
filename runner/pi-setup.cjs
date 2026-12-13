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
const { createHmac } = require('node:crypto');
const { readFile, stat } = require('node:fs/promises');
const { homedir } = require('node:os');
const { join, resolve } = require('node:path');

const SUMMARY_VERSION = 1;
const FILES = { auth: 'auth.json', models: 'models.json', settings: 'settings.json' };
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
async function readJsonFile(path, { comments = false } = {}) {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { status: 'unreadable' };
    if (info.size > MAX_FILE_BYTES) return { status: 'too_large' };
    let text = await readFile(path, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (comments) text = stripJsonComments(text);
    let data;
    try { data = JSON.parse(text); } catch { return { status: 'malformed' }; }
    return isObject(data) ? { status: 'ok', data } : { status: 'invalid' };
  } catch (error) {
    return { status: error && error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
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

// What authenticates a provider, in Pi's order: auth.json first, then models.json `apiKey`.
// `none` means no key is configured at all, for example a local server.
function providerKind(authEntry, modelsEntry) {
  if (authEntry !== undefined) {
    if (!isObject(authEntry)) return { kind: 'unknown', keySource: 'auth' };
    if (authEntry.type === 'oauth') return { kind: 'account', keySource: 'auth' };
    if (authEntry.type === 'api_key') return { ...keyKind(authEntry.key, authEntry.env), keySource: 'auth' };
    return { kind: 'unknown', keySource: 'auth' };
  }
  if (isObject(modelsEntry) && own(modelsEntry, 'apiKey')) return { ...keyKind(modelsEntry.apiKey), keySource: 'models' };
  if (isObject(modelsEntry) && modelsEntry.oauth !== undefined) return { kind: 'account', keySource: 'models' };
  return { kind: 'none', keySource: null };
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
async function summary(dir, nonce) {
  checkNonce(nonce);
  const setup = await readSetup(dir);
  const authData = setup.auth.status === 'ok' ? setup.auth.data : {};
  const modelProviders = setup.models.status === 'ok' ? setup.models.data.providers : {};
  const ids = [...new Set([...Object.keys(authData), ...Object.keys(modelProviders)])].sort();
  const providers = [];
  let skippedProviders = 0;
  for (const id of ids) {
    // Provider IDs come from files a host controls; odd ones are counted, not shown.
    if (!PROVIDER_ID.test(id)) { skippedProviders++; continue; }
    const authEntry = own(authData, id) ? authData[id] : undefined;
    const modelsEntry = own(modelProviders, id) ? modelProviders[id] : undefined;
    const { kind, keySource, envVars } = providerKind(authEntry, modelsEntry);
    const models = isObject(modelsEntry) && Array.isArray(modelsEntry.models) ? modelsEntry.models.length : 0;
    providers.push({
      id,
      kind,
      keySource,
      ...(envVars ? { envVars } : {}),
      custom: modelsEntry !== undefined,
      models,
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

module.exports = { summary, agentDir, FILES, SUMMARY_VERSION, canonicalJson, envNames, stripJsonComments };
