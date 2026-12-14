// Copies a Pi setup (API keys, custom providers, model selection) between this computer and
// a host, in the direction the user picked, in two steps:
//   plan(): summarize both sides with one random nonce and build a secret-free plan for the
//           renderer, under a short-lived opaque token.
//   apply(token, choices): export the checked providers from the source, apply them on the
//           destination, and return a secret-free result.
// Exported items (which hold API keys) live only in this process, inside one apply() call, and
// the stdin of one `railyard-relay pi-setup` ssh command. Nothing is copied unless apply() runs.
// A host is not trusted: every summary, export and result from it is checked before use, and
// an import goes through runner/pi-setup.cjs's checkImport before anything is written here.
const { randomBytes } = require('node:crypto');
const piSetup = require('../runner/pi-setup.cjs');

const PLAN_TTL_MS = 10 * 60_000;
const DIRECTIONS = new Set(['to_host', 'from_host']);
const PROVIDER_ID = /^[A-Za-z0-9][\w.@:-]{0,99}$/u;
const KINDS = new Set(['api_key', 'account', 'env', 'command', 'unknown', 'none']);
const FILE_STATUSES = new Set(['ok', 'missing', 'unreadable', 'too_large', 'malformed', 'invalid']);
const SETUP_STATUSES = new Set(['ok', 'empty', 'missing', 'unreadable', 'not_a_directory']);
const SELECTION_MODES = new Set(['add', 'replace', 'keep', 'skip']);
const LEFT_OUT_REASONS = new Set(['account', 'env', 'command', 'unknown', 'missing', 'invalid_id', 'confirm_base_url', 'extension']);
const KEY_SOURCES = new Set(['auth', 'models', 'env']);
const DEFINITION_KINDS = new Set(['literal', 'env', 'command', 'unknown', 'account']);
const PARTS = ['key', 'models', 'baseUrl'];
const SELECTION_OUTCOMES = new Set(['none', 'added', 'replaced', 'kept', 'skipped', 'added_missing']);
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;
const FINGERPRINT = /^[0-9a-f]{64}$/u;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const count = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100_000;
const text = (value, max = 200) => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);

class CopyError extends Error {
  constructor(message, code = 'pi_setup') {
    super(message);
    this.code = code;
  }
}

const invalid = (what) => new CopyError(`The host sent an invalid ${what}.`, 'invalid_response');

// ---- Checking what a host sends ----------------------------------------------------------

function checkSummary(value) {
  if (!isObject(value) || value.version !== piSetup.SUMMARY_VERSION || !SETUP_STATUSES.has(value.status)) throw invalid('Pi setup summary');
  if (!isObject(value.files) || !['auth', 'models', 'settings'].every((name) => FILE_STATUSES.has(value.files[name]))) throw invalid('Pi setup summary');
  if (!Array.isArray(value.providers) || value.providers.length > 1000 || !count(value.skippedProviders)) throw invalid('Pi setup summary');
  const seen = new Set();
  const providers = value.providers.map((provider) => {
    if (!isObject(provider) || typeof provider.id !== 'string' || !PROVIDER_ID.test(provider.id) || seen.has(provider.id)
      || !KINDS.has(provider.kind) || typeof provider.custom !== 'boolean' || !count(provider.models) || typeof provider.extension !== 'boolean'
      || typeof provider.fingerprint !== 'string' || !FINGERPRINT.test(provider.fingerprint)
      || !(provider.key === null || (typeof provider.key === 'string' && FINGERPRINT.test(provider.key)))
      || !(provider.definition === null || (isObject(provider.definition) && DEFINITION_KINDS.has(provider.definition.kind) && count(provider.definition.models)
        && typeof provider.definition.fingerprint === 'string' && FINGERPRINT.test(provider.definition.fingerprint)))
      || !(provider.baseUrl === null || (isObject(provider.baseUrl) && (provider.baseUrl.source === 'env' || provider.baseUrl.source === 'models')
        && typeof provider.baseUrl.fingerprint === 'string' && FINGERPRINT.test(provider.baseUrl.fingerprint)))) throw invalid('Pi setup summary');
    seen.add(provider.id);
    const envVars = Array.isArray(provider.envVars) ? provider.envVars.filter((name) => typeof name === 'string' && ENV_NAME.test(name)).slice(0, 20) : undefined;
    // A base URL from the environment is offered only when it is a plain http(s) URL and its
    // variable has a plain name; anything else is shown as "set there".
    let baseUrl = null;
    if (provider.baseUrl) {
      const { source, envVar, url, alsoModels, fingerprint } = provider.baseUrl;
      baseUrl = { source, fingerprint };
      if (source === 'env') {
        baseUrl.envVar = typeof envVar === 'string' && ENV_NAME.test(envVar) ? envVar : null;
        baseUrl.url = text(url, 2048) && /^https?:\/\//u.test(url) ? url : null;
        baseUrl.alsoModels = alsoModels === true;
      }
    }
    return {
      id: provider.id, kind: provider.kind, keySource: KEY_SOURCES.has(provider.keySource) ? provider.keySource : null, custom: provider.custom,
      models: provider.models, extension: provider.extension, fingerprint: provider.fingerprint, key: provider.key,
      definition: provider.definition ? { kind: provider.definition.kind, models: provider.definition.models, fingerprint: provider.definition.fingerprint } : null,
      baseUrl, ...(envVars ? { envVars } : {}),
    };
  });
  const selection = value.selection;
  if (!isObject(selection) || typeof selection.fingerprint !== 'string' || !FINGERPRINT.test(selection.fingerprint)) throw invalid('Pi setup summary');
  const optionalText = (item) => (text(item) ? item : null);
  const enabledModels = Array.isArray(selection.enabledModels) ? selection.enabledModels.filter((item) => text(item)).slice(0, 5000) : null;
  return {
    status: value.status, files: { auth: value.files.auth, models: value.files.models, settings: value.files.settings }, providers,
    skippedProviders: value.skippedProviders,
    selection: { enabledModels, defaultProvider: optionalText(selection.defaultProvider), defaultModel: optionalText(selection.defaultModel),
      defaultThinkingLevel: optionalText(selection.defaultThinkingLevel), fingerprint: selection.fingerprint },
  };
}

function checkLeftOut(value) {
  if (!isObject(value) || !Array.isArray(value.providers) || value.providers.length > 1000) throw invalid('Pi setup export');
  return {
    providers: value.providers.map((entry) => {
      if (!isObject(entry) || !LEFT_OUT_REASONS.has(entry.reason) || !(entry.provider === null || (typeof entry.provider === 'string' && PROVIDER_ID.test(entry.provider)))) throw invalid('Pi setup export');
      return { provider: entry.provider, reason: entry.reason };
    }),
    selection: count(value.selection) ? value.selection : 0,
  };
}

// The items are checked by checkImport() before use; only their envelope is checked here.
function checkExport(value) {
  if (!isObject(value) || !isObject(value.items)) throw invalid('Pi setup export');
  return { items: value.items, leftOut: checkLeftOut(value.leftOut) };
}

const providerList = (value) => Array.isArray(value) && value.length <= 1000 && value.every((id) => typeof id === 'string' && PROVIDER_ID.test(id));

// A secret-free apply result, from runner/pi-setup.cjs apply() here or on a host.
function checkApplyResult(value) {
  const providers = value?.providers;
  if (!isObject(value) || !isObject(providers) || !['added', 'replaced', 'kept', 'skipped'].every((key) => providerList(providers[key]))
    || !Array.isArray(providers.held) || providers.held.length > 1000
    || !providers.held.every((entry) => isObject(entry) && typeof entry.provider === 'string' && PROVIDER_ID.test(entry.provider) && entry.reason === 'confirm_base_url')
    || !isObject(value.selection) || !SELECTION_OUTCOMES.has(value.selection.outcome) || !count(value.selection.leftOut)
    || !(value.selection.notDefined === undefined || (Array.isArray(value.selection.notDefined) && value.selection.notDefined.length <= 1000 && value.selection.notDefined.every((item) => text(item))))
    || !isObject(value.files) || !['models', 'auth', 'settings'].every((name) => value.files[name] === 'written' || value.files[name] === 'unchanged')
    || !Array.isArray(value.backups) || value.backups.length > 10 || !value.backups.every((path) => text(path, 4096))) throw invalid('Pi setup result');
  return {
    agentDirCreated: value.agentDirCreated === true,
    providers: {
      added: [...providers.added], replaced: [...providers.replaced], kept: [...providers.kept], skipped: [...providers.skipped],
      held: providers.held.map(({ provider, reason }) => ({ provider, reason })),
    },
    selection: { outcome: value.selection.outcome, leftOut: value.selection.leftOut, notDefined: [...(value.selection.notDefined ?? [])] },
    files: { models: value.files.models, auth: value.files.auth, settings: value.files.settings },
    backups: [...value.backups],
  };
}

function checkApplyReply(value) {
  if (!isObject(value) || typeof value.reloaded !== 'boolean') throw invalid('Pi setup result');
  return { result: checkApplyResult(value.result), reloaded: value.reloaded };
}

// ---- The two ends of a copy -----------------------------------------------------------

// This computer's Pi agent folder. An import is checked as untrusted before it is applied.
// checkModels, listModels: piSetup.piModelsCheck(...) and piSetup.piModelList(...) for this
// computer's Pi, or null. env: main's environment, for keys and base URLs set there.
function localEnd(dir, { checkModels = null, listModels = null, env = {} } = {}) {
  const catalog = listModels ? (providers) => listModels(null, providers) : null;
  return {
    kind: 'local',
    summary: (nonce) => piSetup.summary(dir, nonce, { env, catalog }),
    export: (choices) => piSetup.exportItems(dir, choices, { env, catalog }),
    checkImport: (items) => piSetup.checkImport(dir, items),
    async apply(items, decisions) {
      const checked = await piSetup.checkImport(dir, items);
      if (!checked.ok) throw new CopyError(checked.error, 'refused');
      try {
        return { result: await piSetup.apply(dir, checked.items, decisions, { checkModels, listModels }), reloaded: false };
      } catch (error) {
        throw new CopyError(error.message, 'apply_failed');
      }
    },
  };
}

// A host, through `railyard-relay pi-setup` over ssh (SshHost.piSetup).
function remoteEnd(ssh) {
  return {
    kind: 'host',
    summary: async (nonce) => checkSummary(await ssh.piSetup('summary', { nonce })),
    export: async (choices) => checkExport(await ssh.piSetup('export', { choices })),
    apply: async (items, decisions) => checkApplyReply(await ssh.piSetup('apply', { items, decisions })),
  };
}

// ---- The plan ---------------------------------------------------------------------------

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function selectionPlan(source, destination) {
  const has = (selection) => selection.enabledModels !== null || Boolean(selection.defaultProvider || selection.defaultModel || selection.defaultThinkingLevel);
  if (!has(source)) return { status: 'none', models: 0, missingModels: 0, defaultDecision: 'skip' };
  const models = source.enabledModels?.length ?? 0;
  if (!has(destination)) return { status: 'will_add', models, missingModels: models, defaultDecision: 'add' };
  if (source.fingerprint === destination.fingerprint) return { status: 'same', models, missingModels: 0, defaultDecision: 'skip' };
  // No enabledModels at the destination means every model is enabled there already.
  const missingModels = destination.enabledModels === null ? 0 : (source.enabledModels ?? []).filter((item) => !destination.enabledModels.includes(item)).length;
  return { status: 'different', models, missingModels, defaultDecision: missingModels ? 'add' : 'keep' };
}

// A base URL as the dialog shows it: a user name, password, query or fragment could carry a
// secret, so they are replaced with `…`. The full URL is compared, never shown.
function displayUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return url; }
  const hidden = parsed.username || parsed.password;
  const tail = parsed.search || parsed.hash ? '?…' : '';
  return `${parsed.protocol}//${hidden ? '…@' : ''}${parsed.host}${parsed.pathname}${tail}`;
}

const shownChange = (change) => ({
  from: change.from.filter((url) => text(url, 2048)).map(displayUrl),
  to: change.to.filter((url) => text(url, 2048)).map(displayUrl),
  env: change.env.filter((name) => ENV_NAME.test(name)),
});

// The rows of one part. A part that is missing on the destination starts checked; one that
// differs starts unchecked (checking it replaces the destination's); one that is the same, or
// can't be copied, has no checkbox.
function partRow(provider, part, status, label, extra = {}) {
  const checkable = status === 'will_add' || status === 'different';
  return { id: `${provider.id}/${part}`, provider: provider.id, part, kind: provider.kind, status, label, models: 0, checkable, checked: status === 'will_add', ...extra };
}

// Rows for each source provider, one per part: its key, its definition (models.json) and a base
// URL that only an environment variable sets. Account sign-ins and providers only a Pi extension
// provides get one row without a checkbox. `changes`: { keyOnly, noKey, full } maps of provider
// → base URL change (imports only).
function providerRows(source, destination, { direction, alias, changes = {} }) {
  const destById = new Map(destination.providers.map((provider) => [provider.id, provider]));
  const rows = [];
  for (const provider of source.providers) {
    const dest = destById.get(provider.id);
    const destination = dest ? { kind: dest.kind, models: dest.definition ? dest.definition.models : 0 } : undefined;
    const base = { id: provider.id, provider: provider.id, part: null, kind: provider.kind, models: 0, checkable: false, checked: false, ...(destination ? { destination } : {}) };
    if (provider.extension) {
      rows.push({ ...base, status: 'extension', label: 'Needs a Pi extension, not copied' });
      continue;
    }
    const providerRows = [];
    // The key.
    if (provider.kind === 'account') {
      providerRows.push({ ...base, status: 'account', label: 'Account sign-in',
        signIn: direction === 'to_host' ? `ssh -t ${alias} pi auth login ${provider.id}` : `pi auth login ${provider.id}` });
    } else if (provider.key) {
      const label = provider.keySource === 'env' && provider.envVars?.length ? `API key from ${provider.envVars[0]}` : 'API key';
      const destHasKey = dest && dest.kind !== 'none';
      const status = !destHasKey ? 'will_add' : dest.key === provider.key ? 'same' : 'different';
      // An account sign-in on the destination is never overwritten by a key.
      if (status === 'different' && dest.kind === 'account') {
        providerRows.push({ ...base, id: `${provider.id}/key`, part: 'key', status: 'other', label: `${label}; the destination is signed in with an account` });
      } else providerRows.push(partRow(provider, 'key', status, label, { ...(destination ? { destination } : {}), ...(provider.keySource === 'env' && provider.envVars ? { envVars: provider.envVars } : {}) }));
    } else if (provider.kind === 'env') {
      providerRows.push({ ...base, id: `${provider.id}/key`, part: 'key', status: 'env', label: 'Key from an environment variable', envVars: provider.envVars ?? [] });
    } else if (provider.kind === 'command' || provider.kind === 'unknown') {
      providerRows.push({ ...base, id: `${provider.id}/key`, part: 'key', status: 'other', label: provider.kind === 'command' ? 'Key from a command' : 'Key of an unknown type' });
    }
    // The definition.
    if (provider.definition) {
      const models = provider.definition.models;
      const label = models ? plural(models, 'model') : 'Custom provider settings';
      if (provider.definition.kind === 'literal') {
        const status = !dest?.definition ? 'will_add' : dest.definition.fingerprint === provider.definition.fingerprint ? 'same' : 'different';
        providerRows.push(partRow(provider, 'models', status, label, { models, ...(destination ? { destination } : {}) }));
      } else if (provider.definition.kind !== 'account') {
        providerRows.push({ ...base, id: `${provider.id}/models`, part: 'models', models, status: 'other',
          label: `${label}, with headers from ${provider.definition.kind === 'env' ? 'environment variables' : provider.definition.kind === 'command' ? 'a command' : 'an unknown type'}` });
      }
    }
    // A base URL only an environment variable sets: it would be lost on the destination.
    const url = provider.baseUrl;
    if (url && url.source === 'env' && !url.alsoModels && url.url && url.envVar) {
      const destUrl = dest?.baseUrl;
      const label = `${displayUrl(url.url)}`;
      const extra = { envVar: url.envVar, url: displayUrl(url.url), ...(destination ? { destination } : {}) };
      if (destUrl && destUrl.source === 'env' && destUrl.fingerprint !== url.fingerprint) {
        providerRows.push({ ...base, id: `${provider.id}/baseUrl`, part: 'baseUrl', status: 'other', label, ...extra, destEnvVar: destUrl.envVar ?? null });
      } else {
        const status = !destUrl ? 'will_add' : destUrl.fingerprint === url.fingerprint ? 'same' : 'different';
        providerRows.push(partRow(provider, 'baseUrl', status, label, extra));
      }
    }
    // An import that would send requests somewhere new needs its own confirmation.
    for (const row of providerRows) {
      if (!row.checkable) continue;
      const change = row.part === 'key' ? changes.keyOnly?.get(provider.id) : changes.noKey?.get(provider.id);
      if (!change) continue;
      row.baseUrlChange = shownChange(change);
      row.needsConfirmation = true;
      // A provider that is new here and brings its own key is exempt: only that key can be sent.
      if (row.part !== 'key' && !changes.full?.get(provider.id)) row.unlessKey = true;
    }
    rows.push(...providerRows);
  }
  return rows;
}

// Whether the checked rows of one provider need its base URL change confirmed.
function needsConfirming(rows, checked) {
  const keyChecked = rows.some((row) => row.part === 'key' && checked.has(row.id));
  return rows.some((row) => checked.has(row.id) && row.needsConfirmation && !(row.unlessKey && keyChecked));
}

class PiSetupCopies {
  constructor({ ttlMs = PLAN_TTL_MS } = {}) {
    this.ttlMs = ttlMs;
    this.plans = new Map(); // token → { hostId, direction, source, destination, rows, selection, timer }
    this.busy = new Set(); // hostIds with a copy being applied
  }

  // ends: { local, host } from localEnd() and remoteEnd(). host: { id, label, alias }.
  async plan({ direction, host, ends }) {
    if (!DIRECTIONS.has(direction)) throw new CopyError('Choose to copy to this host or import from it.', 'invalid_request');
    const [source, destination] = direction === 'to_host' ? [ends.local, ends.host] : [ends.host, ends.local];
    const nonce = randomBytes(32).toString('hex');
    const [sourceSummary, destinationSummary] = await Promise.all([source.summary(nonce), destination.summary(nonce)]);
    const changes = {};
    if (direction === 'from_host') {
      // Which imported parts would send this computer's requests to a new URL. The export is
      // checked and dropped right away; apply() exports again. Each provider is checked with
      // only its key, without its key, and whole (a new provider with its own key is exempt).
      const candidates = sourceSummary.providers.filter((provider) => !provider.extension).map((provider) => provider.id);
      const exported = await source.export({ providers: candidates, selection: false });
      const items = isObject(exported.items) ? exported.items : {};
      const all = isObject(items.providers) ? items.providers : {};
      const variant = (pick) => ({ ...items, providers: Object.fromEntries(Object.entries(all).map(([id, item]) => [id, pick(item)]).filter(([, item]) => item && Object.keys(item).length)) });
      for (const [name, pick] of [['full', (item) => item], ['keyOnly', (item) => (item?.auth ? { auth: item.auth } : null)], ['noKey', (item) => (item?.models ? { models: item.models } : null)]]) {
        const checked = await ends.local.checkImport(variant(pick));
        if (!checked.ok) throw new CopyError(`${host.label}'s Pi setup can't be imported. ${checked.error}`, 'refused');
        changes[name] = new Map(checked.baseUrlChanges.map((change) => [change.provider, change]));
      }
    }
    const rows = providerRows(sourceSummary, destinationSummary, { direction, alias: host.alias, changes });
    const selection = selectionPlan(sourceSummary.selection, destinationSummary.selection);
    const token = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + this.ttlMs;
    const timer = setTimeout(() => this.plans.delete(token), this.ttlMs);
    timer.unref?.();
    // Providers the destination already has (not only through an extension): the copied
    // selection keeps their entries even when none of their parts is copied.
    const destinationHas = destinationSummary.providers.filter((provider) => !provider.extension).map((provider) => provider.id);
    this.plans.set(token, { hostId: host.id, direction, rows, selection, timer, ends, destinationHas });
    return {
      token, direction, hostId: host.id, hostLabel: host.label, expiresAt,
      source: { status: sourceSummary.status, files: sourceSummary.files, skippedProviders: sourceSummary.skippedProviders },
      destination: { status: destinationSummary.status, files: destinationSummary.files },
      providers: rows, selection,
    };
  }

  cancel(token) {
    const plan = typeof token === 'string' ? this.plans.get(token) : undefined;
    if (!plan) return { cancelled: false };
    clearTimeout(plan.timer);
    this.plans.delete(token);
    return { cancelled: true };
  }

  // choices: { providers: string[] (the checked rows' IDs, `<provider>/<part>`),
  // selection?: 'add'|'replace'|'keep'|'skip', confirmedBaseUrls?: string[] (providers whose base
  // URL change the user confirmed) }. The token is used up whether or not the copy succeeds.
  // Returns the secret-free result.
  async apply(token, choices) {
    const plan = typeof token === 'string' ? this.plans.get(token) : undefined;
    if (!plan) throw new CopyError('This copy has expired. Start it again.', 'expired');
    if (this.busy.has(plan.hostId)) throw new CopyError('A copy for this host is already running.', 'busy');
    this.cancel(token);
    const { providers: checkedIds, selection: selectionMode = plan.selection.defaultDecision, confirmedBaseUrls = [] } = isObject(choices) ? choices : {};
    if (!Array.isArray(checkedIds) || !Array.isArray(confirmedBaseUrls) || !SELECTION_MODES.has(selectionMode)) throw new CopyError('Invalid copy choices.', 'invalid_request');
    const rows = new Map(plan.rows.map((row) => [row.id, row]));
    for (const id of checkedIds) {
      if (typeof id !== 'string' || !rows.get(id)?.checkable) throw new CopyError('Only parts the plan offers can be copied.', 'invalid_request');
    }
    const offered = new Set(plan.rows.filter((row) => row.checkable).map((row) => row.provider));
    for (const id of confirmedBaseUrls) if (typeof id !== 'string' || !offered.has(id)) throw new CopyError('Only providers the plan offers can be copied.', 'invalid_request');
    const checked = new Set(checkedIds);
    const confirmed = new Set(confirmedBaseUrls);
    const byProvider = new Map();
    for (const row of plan.rows) if (checked.has(row.id)) byProvider.set(row.provider, [...(byProvider.get(row.provider) ?? []), row]);
    // A provider whose base URL change wasn't confirmed is not copied at all (even when new).
    const held = [...byProvider.keys()].filter((id) => needsConfirming(plan.rows.filter((row) => row.provider === id), checked) && !confirmed.has(id));
    const chosen = [...byProvider.keys()].filter((id) => !held.includes(id));
    const parts = Object.fromEntries(chosen.map((id) => [id, byProvider.get(id).map((row) => row.part)]));
    const [source, destination] = plan.direction === 'to_host' ? [plan.ends.local, plan.ends.host] : [plan.ends.host, plan.ends.local];
    this.busy.add(plan.hostId);
    try {
      // The selection keeps the chosen providers and those the destination already has (the
      // destination drops any it can't use); an unchecked new provider stays out.
      const alsoSelect = plan.destinationHas.filter((id) => !chosen.includes(id));
      const exported = await source.export({ providers: chosen, parts, selection: selectionMode !== 'skip', alsoSelect });
      const leftOut = checkLeftOut(exported.leftOut);
      const replace = (id, part) => (byProvider.get(id).some((row) => row.status === 'different' && (part === 'key' ? row.part === 'key' : row.part !== 'key')) ? 'replace' : 'keep');
      const decisions = {
        providers: Object.fromEntries(chosen.map((id) => [id, { key: replace(id, 'key'), models: replace(id, 'models') }])),
        selection: selectionMode === 'skip' ? 'keep' : selectionMode,
        // Copying to a host sends this computer's own provider settings, which the user chose
        // to replace; an import needs each base URL change confirmed in the plan.
        confirmedBaseUrls: plan.direction === 'to_host' ? chosen : chosen.filter((id) => confirmed.has(id)),
      };
      // The source may not be honest (an import): only the parts the user chose go on, and a
      // skipped selection never does, whatever the export holds.
      const items = isObject(exported.items) ? exported.items : {};
      const providers = isObject(items.providers) ? items.providers : {};
      const scopedProviders = {};
      for (const id of chosen) {
        const item = Object.prototype.hasOwnProperty.call(providers, id) && isObject(providers[id]) ? providers[id] : {};
        const scoped = {};
        if (parts[id].includes('key') && item.auth !== undefined) scoped.auth = item.auth;
        if (isObject(item.models)) {
          const fields = Object.entries(item.models).filter(([field]) => (field === 'baseUrl' ? parts[id].includes('models') || parts[id].includes('baseUrl')
            : field !== 'apiKey' && parts[id].includes('models')));
          if (fields.length) scoped.models = Object.fromEntries(fields);
        }
        if (Object.keys(scoped).length) scopedProviders[id] = scoped;
      }
      const scoped = { ...items, providers: scopedProviders, selection: selectionMode === 'skip' ? null : items.selection ?? null };
      // The items leave this function only through destination.apply(); nothing keeps them.
      const applied = await destination.apply(scoped, decisions);
      exported.items = null;
      const result = checkApplyResult(applied.result);
      for (const id of held) result.providers.held.push({ provider: id, reason: 'confirm_base_url' });
      return { direction: plan.direction, hostId: plan.hostId, ...result, leftOut, reloaded: applied.reloaded };
    } finally {
      this.busy.delete(plan.hostId);
    }
  }
}

module.exports = { PiSetupCopies, localEnd, remoteEnd, checkSummary, checkExport, checkApplyResult, checkApplyReply, providerRows, needsConfirming, selectionPlan, displayUrl, CopyError, PLAN_TTL_MS, PARTS };
