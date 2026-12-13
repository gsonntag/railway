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
const { chmod, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { fileURLToPath } = require('node:url');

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

// What a copy of one source provider would carry, or why it can't be copied.
function exportProvider(authEntry, modelsEntry) {
  const { kind, keySource } = providerKind(authEntry, modelsEntry);
  if (kind === 'account' || kind === 'env' || kind === 'command' || kind === 'unknown') return { reason: kind };
  if (modelsEntry !== undefined && (!isObject(modelsEntry) || modelsEntry.oauth !== undefined)) return { reason: isObject(modelsEntry) ? 'account' : 'unknown' };
  if (kind === 'none' && modelsEntry === undefined) return { reason: 'unknown' };
  const item = {};
  if (keySource === 'auth') {
    const env = authEntry.env;
    if (env !== undefined) {
      if (!isObject(env) || Object.values(env).some((value) => typeof value !== 'string')) return { reason: 'unknown' };
      if (Object.values(env).some((value) => value.startsWith('!'))) return { reason: 'command' };
    }
    item.auth = { type: 'api_key', key: authEntry.key, ...(env !== undefined ? { env: clone(env) } : {}) };
  }
  if (modelsEntry !== undefined) {
    const modelsKind = modelsEntryKind(modelsEntry);
    if (modelsKind !== 'literal') return { reason: modelsKind === 'invalid' ? 'unknown' : modelsKind };
    item.models = clone(modelsEntry);
  }
  return { item };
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
//   providers: string[]   the provider IDs left checked (required; an empty list copies none)
//   selection?: boolean   copy the model selection, limited to those providers (default true)
//   alsoSelect?: string[] providers whose selection entries are kept although they aren't
//                         exported (the destination already has them)
// }
// Returns { items, leftOut }. `leftOut` is secret-free: [{ provider, reason }] for each checked
// provider that can't be copied (account | env | command | unknown | missing), plus
// `selection` (how many selection entries were dropped).
async function exportItems(dir, choices) {
  if (!isObject(choices) || !Array.isArray(choices.providers)) throw new TypeError('choices.providers must list the checked provider IDs.');
  const setup = await readSetup(dir);
  const authData = setup.auth.status === 'ok' ? setup.auth.data : {};
  const modelProviders = setup.models.status === 'ok' ? setup.models.data.providers : {};
  const providers = {};
  const leftOut = [];
  for (const id of [...new Set(choices.providers)].sort()) {
    if (typeof id !== 'string' || !PROVIDER_ID.test(id) || FORBIDDEN_KEYS.has(id)) { leftOut.push({ provider: null, reason: 'invalid_id' }); continue; }
    const authEntry = own(authData, id) ? authData[id] : undefined;
    const modelsEntry = own(modelProviders, id) ? modelProviders[id] : undefined;
    if (authEntry === undefined && modelsEntry === undefined) { leftOut.push({ provider: id, reason: 'missing' }); continue; }
    const { item, reason } = exportProvider(authEntry, modelsEntry);
    if (item) providers[id] = item;
    else leftOut.push({ provider: id, reason });
  }
  if (choices.alsoSelect !== undefined && (!Array.isArray(choices.alsoSelect) || choices.alsoSelect.length > 1000
    || choices.alsoSelect.some((id) => typeof id !== 'string' || !PROVIDER_ID.test(id) || FORBIDDEN_KEYS.has(id)))) {
    throw new TypeError('choices.alsoSelect must list provider IDs.');
  }
  const wantSelection = choices.selection !== false && setup.settings.status === 'ok';
  const selectable = new Set([...Object.keys(providers), ...(choices.alsoSelect ?? [])]);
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
  for (const key of Object.keys(object)) if (!allowed.has(key)) refuse(`${where} has a field Railyard doesn't import.`);
}

function checkKeyValue(value, ownEnv, where) {
  if (typeof value !== 'string' || value === '') refuse(`${where} must be a non-empty text value.`);
  const kind = valueKind(value, ownEnv);
  if (kind === 'command') refuse(`${where} runs a command (!command). Railyard never imports commands.`);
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
  if (entry.type !== 'api_key') refuse(`${where} has a credential type Railyard doesn't import.`);
  if (own(entry, 'env')) {
    if (!isObject(entry.env)) refuse(`${where} env must be an object.`);
    for (const [name, value] of Object.entries(entry.env)) {
      if (!ENV_NAME.test(name)) refuse(`${where} env has a variable name that isn't allowed.`);
      if (typeof value !== 'string') refuse(`${where} env values must be text.`);
      if (value.startsWith('!')) refuse(`${where} env runs a command (!command). Railyard never imports commands.`);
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
    if (items.version !== ITEMS_VERSION) refuse('The Pi setup comes from a different version of Railyard.');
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

function checkDecisions(decisions) {
  if (decisions === undefined || decisions === null) return { providers: {}, selection: 'keep', confirmed: new Set() };
  if (!isObject(decisions)) throw new TypeError('decisions must be an object.');
  const providers = decisions.providers ?? {};
  if (!isObject(providers) || Object.values(providers).some((value) => value !== 'keep' && value !== 'replace')) {
    throw new TypeError('decisions.providers values must be keep or replace.');
  }
  const selection = decisions.selection ?? 'keep';
  if (!['keep', 'replace', 'add'].includes(selection)) throw new TypeError('decisions.selection must be keep, replace or add.');
  const confirmed = decisions.confirmedBaseUrls ?? [];
  if (!Array.isArray(confirmed)) throw new TypeError('decisions.confirmedBaseUrls must be a list of provider IDs.');
  return { providers, selection, confirmed: new Set(confirmed) };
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
//   providers?: { [id]: 'keep' | 'replace' }      for providers that differ; default keep
//   selection?: 'keep' | 'replace' | 'add'          for a selection that differs; default keep
//   confirmedBaseUrls?: string[]                    providers whose base URL change the user confirmed
// }
// options (for tests): { rename, now, lockWaitMs }.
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
  };
  const incoming = checked.items;
  const result = {
    agentDirCreated: false,
    providers: { added: [], replaced: [], kept: [], skipped: [], held: [] },
    selection: { outcome: 'none', leftOut: 0 },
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

    // Decide each provider against the destination as it is now; each write re-reads its file.
    const setup = await readSetup(dir);
    const destAuth = setup.auth.status === 'ok' ? setup.auth.data : {};
    const destModels = setup.models.status === 'ok' ? setup.models.data.providers : {};
    const actions = {};
    for (const id of Object.keys(incoming.providers).sort()) {
      const item = incoming.providers[id];
      const authEntry = own(destAuth, id) ? destAuth[id] : undefined;
      const modelsEntry = own(destModels, id) ? destModels[id] : undefined;
      if (authEntry === undefined && modelsEntry === undefined) {
        // New here, but a baseUrl without its own key would route this computer's key (from
        // the environment, for a built-in provider) to that URL: it needs confirming too.
        actions[id] = baseUrlChange(id, item, undefined, undefined) && !confirmed.has(id) ? 'hold' : 'add';
        continue;
      }
      const same = (item.auth === undefined || sameJson(item.auth, authEntry)) && (item.models === undefined || sameJson(item.models, modelsEntry));
      if (same) { actions[id] = 'skip'; continue; }
      if ((own(providerDecisions, id) ? providerDecisions[id] : 'keep') !== 'replace') { actions[id] = 'keep'; continue; }
      actions[id] = baseUrlChange(id, item, authEntry, modelsEntry) && !confirmed.has(id) ? 'hold' : 'replace';
    }
    const writes = (part) => Object.keys(actions).filter((id) => (actions[id] === 'add' || actions[id] === 'replace') && incoming.providers[id][part] !== undefined);
    // An added part is only written if the file still lacks it when re-read.
    const mergePart = (part, target) => {
      let changed = false;
      for (const id of writes(part)) {
        if (actions[id] === 'add' && own(target, id)) continue;
        if (own(target, id) && sameJson(target[id], incoming.providers[id][part])) continue;
        target[id] = clone(incoming.providers[id][part]);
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
        // Only selection entries for providers usable here after the copy.
        const { selection, leftOut } = limitSelection(incoming.selection, usableProviders(authData, modelProviders));
        result.selection.leftOut = leftOut;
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
      const bucket = { add: 'added', replace: 'replaced', keep: 'kept', skip: 'skipped' }[actions[id]];
      if (bucket) result.providers[bucket].push(id);
      else result.providers.held.push({ provider: id, reason: 'confirm_base_url' });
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

module.exports = {
  piModelsCheck,
  summary, agentDir, exportItems, validateItems, checkImport, apply,
  FILES, SUMMARY_VERSION, ITEMS_VERSION, MAX_IMPORT_BYTES, canonicalJson, envNames, stripJsonComments,
};
