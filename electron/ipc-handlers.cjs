// The workspace bridge's main-process handlers. No Electron imports, so Node can test
// them directly. None of them accepts a filesystem path from the renderer.
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { validateSessionId } = require('./session-store.cjs');

const ENTRY_FIELDS = ['id', 'title', 'cwd', 'modelId', 'effort', 'createdAt', 'updatedAt', 'state'];
const TURN_FIELDS = ['id', 'prompt', 'modelId', 'modelName', 'effort', 'delivery', 'text', 'activity', 'status', 'startedAt', 'settledAt'];
const pick = (record, fields) => Object.fromEntries(fields.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]));

function createLocalHandlers({ server, store, chooseFolder }) {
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
