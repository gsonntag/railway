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
const LEFT_OUT_REASONS = new Set(['account', 'env', 'command', 'unknown', 'missing', 'invalid_id', 'confirm_base_url']);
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
      || !KINDS.has(provider.kind) || typeof provider.custom !== 'boolean' || !count(provider.models)
      || typeof provider.fingerprint !== 'string' || !FINGERPRINT.test(provider.fingerprint)) throw invalid('Pi setup summary');
    seen.add(provider.id);
    const envVars = Array.isArray(provider.envVars) ? provider.envVars.filter((name) => typeof name === 'string' && ENV_NAME.test(name)).slice(0, 20) : undefined;
    return { id: provider.id, kind: provider.kind, custom: provider.custom, models: provider.models, fingerprint: provider.fingerprint, ...(envVars ? { envVars } : {}) };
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
    || !isObject(value.files) || !['models', 'auth', 'settings'].every((name) => value.files[name] === 'written' || value.files[name] === 'unchanged')
    || !Array.isArray(value.backups) || value.backups.length > 10 || !value.backups.every((path) => text(path, 4096))) throw invalid('Pi setup result');
  return {
    agentDirCreated: value.agentDirCreated === true,
    providers: {
      added: [...providers.added], replaced: [...providers.replaced], kept: [...providers.kept], skipped: [...providers.skipped],
      held: providers.held.map(({ provider, reason }) => ({ provider, reason })),
    },
    selection: { outcome: value.selection.outcome, leftOut: value.selection.leftOut },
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
// checkModels: piSetup.piModelsCheck(...) for this computer's Pi, or null.
function localEnd(dir, { checkModels = null } = {}) {
  return {
    kind: 'local',
    summary: (nonce) => piSetup.summary(dir, nonce),
    export: (choices) => piSetup.exportItems(dir, choices),
    checkImport: (items) => piSetup.checkImport(dir, items),
    async apply(items, decisions) {
      const checked = await piSetup.checkImport(dir, items);
      if (!checked.ok) throw new CopyError(checked.error, 'refused');
      try {
        return { result: await piSetup.apply(dir, checked.items, decisions, { checkModels }), reloaded: false };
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

const COPYABLE = (provider) => provider.kind === 'api_key' || (provider.kind === 'none' && provider.custom);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function providerLabel(provider) {
  const what = { api_key: 'API key', account: 'Account sign-in', env: 'Key from an environment variable', command: 'Key from a command', unknown: 'Not copied (unknown type)', none: 'Custom provider' }[provider.kind];
  return provider.models ? `${what} and ${plural(provider.models, 'model')}` : what;
}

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

// One row per source provider. `checkable` rows are copied when checked; the others are shown only.
function providerRows(source, destination, { direction, alias, baseUrlChanges }) {
  const destById = new Map(destination.providers.map((provider) => [provider.id, provider]));
  const changes = new Map(baseUrlChanges.map((change) => [change.provider, change]));
  return source.providers.map((provider) => {
    const dest = destById.get(provider.id);
    let status;
    if (provider.kind === 'account') status = 'account';
    else if (provider.kind === 'env') status = 'env';
    else if (!COPYABLE(provider)) status = 'other';
    else if (!dest) status = 'will_add';
    else status = dest.fingerprint === provider.fingerprint ? 'same' : 'different';
    const row = {
      id: provider.id, kind: provider.kind, status, label: providerLabel(provider), models: provider.models,
      checkable: status === 'will_add' || status === 'different', checked: status === 'will_add',
    };
    if (dest) row.destination = { kind: dest.kind, models: dest.models };
    if (status === 'env') row.envVars = provider.envVars ?? [];
    if (status === 'account') row.signIn = direction === 'to_host' ? `ssh -t ${alias} pi auth login ${provider.id}` : `pi auth login ${provider.id}`;
    const change = changes.get(provider.id);
    if (row.checkable && change) {
      row.baseUrlChange = { from: change.from.filter((url) => text(url, 2048)).map(displayUrl), to: change.to.filter((url) => text(url, 2048)).map(displayUrl), env: change.env.filter((name) => ENV_NAME.test(name)) };
      row.needsConfirmation = true;
    }
    return row;
  });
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
    let baseUrlChanges = [];
    if (direction === 'from_host') {
      // Which imported providers would send this computer's requests to a new URL. The export
      // is checked and dropped right away; apply() exports again.
      const candidates = sourceSummary.providers.filter(COPYABLE).map((provider) => provider.id);
      const exported = await source.export({ providers: candidates, selection: false });
      const checked = await ends.local.checkImport(exported.items);
      if (!checked.ok) throw new CopyError(`${host.label}'s Pi setup can't be imported. ${checked.error}`, 'refused');
      baseUrlChanges = checked.baseUrlChanges;
    }
    const rows = providerRows(sourceSummary, destinationSummary, { direction, alias: host.alias, baseUrlChanges });
    const selection = selectionPlan(sourceSummary.selection, destinationSummary.selection);
    const token = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + this.ttlMs;
    const timer = setTimeout(() => this.plans.delete(token), this.ttlMs);
    timer.unref?.();
    this.plans.set(token, { hostId: host.id, direction, rows, selection, timer, ends });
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

  // choices: { providers: string[] (checked rows), selection?: 'add'|'replace'|'keep'|'skip',
  // confirmedBaseUrls?: string[] (rows whose base URL change the user confirmed) }.
  // The token is used up whether or not the copy succeeds. Returns the secret-free result.
  async apply(token, choices) {
    const plan = typeof token === 'string' ? this.plans.get(token) : undefined;
    if (!plan) throw new CopyError('This copy has expired. Start it again.', 'expired');
    if (this.busy.has(plan.hostId)) throw new CopyError('A copy for this host is already running.', 'busy');
    this.cancel(token);
    const { providers: checkedIds, selection: selectionMode = plan.selection.defaultDecision, confirmedBaseUrls = [] } = isObject(choices) ? choices : {};
    if (!Array.isArray(checkedIds) || !Array.isArray(confirmedBaseUrls) || !SELECTION_MODES.has(selectionMode)) throw new CopyError('Invalid copy choices.', 'invalid_request');
    const rows = new Map(plan.rows.map((row) => [row.id, row]));
    for (const id of [...checkedIds, ...confirmedBaseUrls]) {
      if (typeof id !== 'string' || !rows.get(id)?.checkable) throw new CopyError('Only providers the plan offers can be copied.', 'invalid_request');
    }
    const confirmed = new Set(confirmedBaseUrls);
    // A provider whose base URL change wasn't confirmed is not copied at all (even when new).
    const held = [...new Set(checkedIds)].filter((id) => rows.get(id).needsConfirmation && !confirmed.has(id));
    const chosen = [...new Set(checkedIds)].filter((id) => !held.includes(id));
    const [source, destination] = plan.direction === 'to_host' ? [plan.ends.local, plan.ends.host] : [plan.ends.host, plan.ends.local];
    this.busy.add(plan.hostId);
    try {
      // The selection keeps the chosen providers and those the destination already has (the
      // destination drops any it can't use); an unchecked new provider stays out.
      const alsoSelect = plan.rows.filter((row) => row.destination && !chosen.includes(row.id)).map((row) => row.id);
      const exported = await source.export({ providers: chosen, selection: selectionMode !== 'skip', alsoSelect });
      const leftOut = checkLeftOut(exported.leftOut);
      const decisions = {
        providers: Object.fromEntries(chosen.filter((id) => rows.get(id).status === 'different').map((id) => [id, 'replace'])),
        selection: selectionMode === 'skip' ? 'keep' : selectionMode,
        // Copying to a host sends this computer's own provider settings, which the user chose
        // to replace; an import needs each base URL change confirmed in the plan.
        confirmedBaseUrls: plan.direction === 'to_host' ? chosen : chosen.filter((id) => confirmed.has(id)),
      };
      // The source may not be honest (an import): only providers the user chose go on, and
      // a skipped selection never does, whatever the export holds.
      const items = isObject(exported.items) ? exported.items : {};
      const providers = isObject(items.providers) ? items.providers : {};
      const scoped = {
        ...items,
        providers: Object.fromEntries(chosen.filter((id) => Object.prototype.hasOwnProperty.call(providers, id)).map((id) => [id, providers[id]])),
        selection: selectionMode === 'skip' ? null : items.selection ?? null,
      };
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

module.exports = { PiSetupCopies, localEnd, remoteEnd, checkSummary, checkExport, checkApplyResult, checkApplyReply, providerRows, selectionPlan, CopyError, PLAN_TTL_MS };
