// The workspace bridge's main-process handlers. No Electron imports, so Node can test
// them directly. None of them accepts a filesystem path from the renderer.
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { validateSessionId } = require('./session-store.cjs');

const ENTRY_FIELDS = ['id', 'title', 'cwd', 'modelId', 'effort', 'createdAt', 'updatedAt', 'state'];
const TURN_FIELDS = ['id', 'prompt', 'modelId', 'modelName', 'effort', 'delivery', 'text', 'activity', 'status', 'startedAt', 'settledAt'];
const pick = (record, fields) => Object.fromEntries(fields.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]));

const optionalHostId = (hostId) => {
  if (hostId !== undefined && hostId !== null && typeof hostId !== 'string') throw new Error('Invalid host identifier.');
  return hostId ?? undefined;
};

// With a host registry, session methods are routed to each session's host (from the cache,
// or the hostId given for a new session) and the hosts:* methods are added.
function createHostHandlers({ hosts, store, chooseFolder }) {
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
    'local:open-session': async (sessionId, hostId) => hosts.openSession(sessionId === null ? null : sessionId, optionalHostId(hostId)),
    'local:list-sessions': async () => (store ? store.list() : [])
      .filter((entry) => entry.host?.kind === 'local' || (entry.host?.kind === 'ssh' && typeof entry.host.id === 'string'))
      .map((entry) => ({ ...pick(entry, ENTRY_FIELDS), ...(entry.host.kind === 'ssh' ? { hostId: entry.host.id } : {}) })),
    'local:load-session': async (sessionId) => {
      validateSessionId(sessionId);
      if (!store) throw new Error('This session is not saved.');
      return { turns: store.readTranscript(sessionId).turns.map((turn) => pick(turn, TURN_FIELDS)) };
    },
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
  };
  return Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, async (...args) => handler(...args)]));
}

function createLocalHandlers({ server, store, chooseFolder, hosts }) {
  if (hosts) return createHostHandlers({ hosts, store, chooseFolder });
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
    'local:list-sessions': async () => (store ? store.list() : [])
      .filter((entry) => entry.host?.kind === 'local')
      .map((entry) => pick(entry, ENTRY_FIELDS)),
    'local:load-session': async (sessionId) => {
      validateSessionId(sessionId);
      if (!store) throw new Error('This session is not saved.');
      return { turns: store.readTranscript(sessionId).turns.map((turn) => pick(turn, TURN_FIELDS)) };
    },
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

module.exports = { createLocalHandlers, registerLocalHandlers };
