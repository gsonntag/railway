// The workspace bridge's main-process handlers. No Electron imports, so Node can test
// them directly. None of them accepts a filesystem path from the renderer.
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { validateSessionId } = require('./session-store.cjs');
const { validateHostId } = require('./hosts.cjs');
const { TERMINAL_ID_PATTERN, cleanSessionName, sessionCommandArgs } = require('../relay/protocol.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

const ENTRY_FIELDS = ['id', 'title', 'titleSource', 'titlePending', 'cwd', 'modelId', 'effort', 'createdAt', 'updatedAt', 'state', 'archivedAt'];
const TURN_FIELDS = ['id', 'prompt', 'modelId', 'modelName', 'effort', 'delivery', 'text', 'activity', 'status', 'startedAt', 'settledAt', 'errorMessage'];
const pick = (record, fields) => Object.fromEntries(fields.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]));

const optionalHostId = (hostId) => {
  if (hostId !== undefined && hostId !== null && typeof hostId !== 'string') throw new Error('Invalid host identifier.');
  return hostId ?? undefined;
};

// Copying a Pi setup: the renderer sends only a host ID, a direction, the plan's opaque token
// and the rows (provider parts) it checked. Every value is checked here before main sees it.
const COPY_DIRECTIONS = new Set(['to_host', 'from_host']);
const COPY_SELECTIONS = new Set(['add', 'replace', 'keep', 'skip']);
const COPY_TOKEN = /^[A-Za-z0-9_-]{32}$/u;
const PROVIDER_ID = /^[A-Za-z0-9][\w.@:-]{0,99}$/u;
// A checked row: `<provider>/<part>` (the provider's key, its models or its base URL).
const COPY_ROW_ID = /^[A-Za-z0-9][\w.@:-]{0,99}\/(?:key|models|baseUrl)$/u;
const MAX_COPY_PROVIDERS = 200;

function validateCopyToken(token) {
  if (typeof token !== 'string' || !COPY_TOKEN.test(token)) throw new Error('Invalid copy token.');
  return token;
}

function providerIds(value, what, pattern = PROVIDER_ID) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_COPY_PROVIDERS * 3) throw new Error(`Invalid ${what}.`);
  for (const id of value) if (typeof id !== 'string' || !pattern.test(id)) throw new Error(`Invalid ${what}.`);
  return [...new Set(value)];
}

// Returns a fresh object with only the known fields, so nothing else reaches the copy.
function validateCopyChoices(choices) {
  if (!choices || typeof choices !== 'object' || Array.isArray(choices) || Object.getPrototypeOf(choices) !== Object.prototype) throw new Error('Invalid copy choices.');
  for (const key of Object.keys(choices)) if (!['providers', 'selection', 'confirmedBaseUrls'].includes(key)) throw new Error('Invalid copy choices.');
  if (!Array.isArray(choices.providers)) throw new Error('Invalid providers.');
  const providers = providerIds(choices.providers, 'providers', COPY_ROW_ID);
  const confirmedBaseUrls = providerIds(choices.confirmedBaseUrls, 'confirmed providers');
  if (choices.selection !== undefined && !COPY_SELECTIONS.has(choices.selection)) throw new Error('Invalid model selection choice.');
  return { providers, ...(choices.selection !== undefined ? { selection: choices.selection } : {}), confirmedBaseUrls };
}

// A1: archiving only sets archivedAt in Railyard's session cache; nothing is deleted. The
// renderer sends a session ID and nothing else. Stopping Pi and closing the window's own
// terminal tabs happen first, in the renderer, through the existing stop and close methods.
function archiveHandlers(store, hosts) {
  const saved = (sessionId) => {
    validateSessionId(sessionId);
    if (!store || !store.get(sessionId)) throw new Error('This session is not saved.');
    return sessionId;
  };
  return {
    'local:archive-session': async (sessionId) => {
      saved(sessionId);
      const archivedAt = store.setArchived(sessionId, true);
      // A remote session's terminals on its host would keep the relay there running.
      if (hosts) await hosts.closeSessionTerminals(sessionId).catch(() => {});
      return { archivedAt };
    },
    'local:unarchive-session': async (sessionId) => {
      saved(sessionId);
      store.setArchived(sessionId, false);
      // Auto-reconnect (R7) ignored the session while it was archived.
      const reconnecting = hosts ? hosts.sessionUnarchived(sessionId) : false;
      return { archivedAt: null, reconnecting };
    },
  };
}

// J: renaming by hand. The renderer sends a session ID and a name; the name is cleaned here
// (one line, no control characters, at most 200 characters) before main sees it.
function renameArgs(sessionId, name) {
  validateSessionId(sessionId);
  const title = cleanSessionName(name);
  if (title === undefined) throw new Error('Enter a session name.');
  return [sessionId, title];
}

// K2: a slash command by session ID: a command name from a fixed set and only that command's
// arguments (relay/protocol.cjs sessionCommandArgs), checked here before main sees them. No
// command takes a path: an export's file is chosen in main's save dialog.
function commandArgs(sessionId, command, args) {
  validateSessionId(sessionId);
  return [sessionId, command, sessionCommandArgs(command, args)];
}

// With a host registry, session methods are routed to each session's host (from the cache,
// or the hostId given for a new session) and the hosts:* methods are added.
function createHostHandlers({ hosts, store, chooseFolder, chooseExportPath }) {
  // Every handler is async, so invalid input always becomes a rejected promise.
  const handlers = {
    'local:inspect': (hostId) => hosts.inspect(optionalHostId(hostId)),
    'local:check-auth': (modelId, hostId) => hosts.checkAuth(optionalHostId(hostId), modelId),
    'local:thinking-levels': (modelId, hostId) => hosts.thinkingLevels(optionalHostId(hostId), modelId),
    'local:choose-project': async () => {
      const folder = await chooseFolder();
      return folder ? hosts.local.chooseFolder(folder) : null;
    },
    'local:start-session': (options) => hosts.startSession(options),
    'local:prompt': (options) => hosts.prompt(options),
    'local:stop-session': (sessionId) => hosts.stopSession(sessionId),
    'local:rename-session': async (sessionId, name) => hosts.renameSession(...renameArgs(sessionId, name)),
    'local:run-command': async (sessionId, command, args) => hosts.runCommand(...commandArgs(sessionId, command, args), chooseExportPath),
    'local:project-from-session': async (sessionId) => hosts.projectFromSession(validateSessionId(sessionId)),
    // K3: Pi's own commands for a session whose Pi runs (names and descriptions, no paths).
    'local:list-commands': async (sessionId) => hosts.listCommands(validateSessionId(sessionId)),
    'local:open-session': async (sessionId, hostId) => hosts.openSession(sessionId === null ? null : sessionId, optionalHostId(hostId)),
    'local:list-sessions': async () => (store ? store.list() : [])
      .filter((entry) => entry.host?.kind === 'local' || (entry.host?.kind === 'ssh' && typeof entry.host.id === 'string'))
      .map((entry) => ({ ...pick(entry, ENTRY_FIELDS), ...(entry.host.kind === 'ssh' ? { hostId: entry.host.id } : {}) })),
    'local:load-session': async (sessionId) => {
      validateSessionId(sessionId);
      if (!store) throw new Error('This session is not saved.');
      return { turns: store.readTranscript(sessionId).turns.map((turn) => pick(turn, TURN_FIELDS)) };
    },
    ...archiveHandlers(store, hosts),
    'hosts:list': async () => hosts.list(),
    'hosts:add': (alias, label) => hosts.add(alias, label),
    'hosts:remove': async (hostId, confirm) => {
      if (confirm !== undefined && typeof confirm !== 'boolean') throw new Error('Invalid confirmation.');
      return hosts.remove(hostId, { confirm: confirm === true });
    },
    'hosts:connect': (hostId) => hosts.connect(hostId),
    'hosts:disconnect': async (hostId) => hosts.disconnect(hostId),
    'hosts:list-directories': (hostId, path) => hosts.listDirectories(hostId, path),
    'hosts:set-auto-reconnect': async (hostId, enabled) => hosts.setAutoReconnect(hostId, enabled),
    // K3: "Load Pi extensions on <host>", for 'local' (This computer) or a saved host's ID.
    'hosts:set-extensions': async (hostId, enabled) => {
      if (hostId !== 'local') validateHostId(hostId);
      if (typeof enabled !== 'boolean') throw new Error('Invalid setting.');
      return hosts.setExtensions(hostId, enabled);
    },
    // The host panel's list of terminals still open on a host, and closing one. No output.
    'hosts:terminals': async (hostId) => hosts.listTerminals(hostId),
    'hosts:close-terminal': async (hostId, terminalId) => {
      validateHostId(hostId);
      if (typeof terminalId !== 'string' || !TERMINAL_ID_PATTERN.test(terminalId)) throw new Error('Invalid terminal.');
      return hosts.closeTerminal(hostId, terminalId);
    },
    'hosts:plan-pi-setup-copy': async (hostId, direction) => {
      validateHostId(hostId);
      if (!COPY_DIRECTIONS.has(direction)) throw new Error('Invalid copy direction.');
      return hosts.planPiSetupCopy(hostId, direction);
    },
    // One-click fixes (H4): by host ID only. The host key accepted is the one main showed.
    'hosts:scan-host-key': async (hostId) => hosts.scanHostKey(validateHostId(hostId)),
    'hosts:accept-host-key': async (hostId) => hosts.acceptHostKey(validateHostId(hostId)),
    'hosts:cancel-host-key': async (hostId) => hosts.cancelHostKey(validateHostId(hostId)),
    'hosts:enable-linger': async (hostId) => hosts.enableLinger(validateHostId(hostId)),
    // H6 host panel actions, by host ID only. Removal needs an explicit confirmation.
    'hosts:reload-environment': async (hostId) => hosts.reloadEnvironment(validateHostId(hostId)),
    'hosts:test-pi': async (hostId) => hosts.testPi(validateHostId(hostId)),
    'hosts:remove-railyard': async (hostId, confirm) => {
      validateHostId(hostId);
      if (confirm !== true) throw new Error(`Confirm removing ${PRODUCT_NAME} from this host first.`);
      return hosts.removeRailyard(hostId, { confirm: true });
    },
    'hosts:apply-pi-setup-copy': async (token, choices) => hosts.applyPiSetupCopy(validateCopyToken(token), validateCopyChoices(choices)),
    'hosts:cancel-pi-setup-copy': async (token) => hosts.cancelPiSetupCopy(validateCopyToken(token)),
  };
  return Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, async (...args) => handler(...args)]));
}

function createLocalHandlers({ server, store, chooseFolder, chooseExportPath, hosts }) {
  if (hosts) return createHostHandlers({ hosts, store, chooseFolder, chooseExportPath });
  return {
    'local:inspect': () => server.inspect(),
    'local:check-auth': (modelId) => server.checkAuth(modelId),
    'local:thinking-levels': (modelId) => server.thinkingLevels(modelId),
    'local:choose-project': async () => {
      const folder = await chooseFolder();
      return folder ? server.selectProject(folder) : null;
    },
    'local:start-session': (options) => server.startSession(options),
    'local:prompt': (options) => server.prompt(options),
    'local:stop-session': (sessionId) => server.stopSession(sessionId),
    'local:rename-session': async (sessionId, name) => server.renameSession(...renameArgs(sessionId, name)),
    'local:run-command': async (sessionId, command, args) => server.runSessionCommand(...commandArgs(sessionId, command, args), chooseExportPath),
    'local:project-from-session': async (sessionId) => { validateSessionId(sessionId); return server.projectFromSession(sessionId); },
    'local:list-commands': async (sessionId) => server.listCommands(validateSessionId(sessionId)),
    'local:list-sessions': async () => (store ? store.list() : [])
      .filter((entry) => entry.host?.kind === 'local')
      .map((entry) => pick(entry, ENTRY_FIELDS)),
    'local:load-session': async (sessionId) => {
      validateSessionId(sessionId);
      if (!store) throw new Error('This session is not saved.');
      return { turns: store.readTranscript(sessionId).turns.map((turn) => pick(turn, TURN_FIELDS)) };
    },
    ...archiveHandlers(store, null),
  };
}

function registerLocalHandlers(ipcMain, handlers, getWindow) {
  for (const [channel, operation] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, ...args) => {
      assertWorkspaceFrame(event, getWindow());
      return operation(...args);
    });
  }
}

module.exports = { createLocalHandlers, registerLocalHandlers, validateCopyChoices };
