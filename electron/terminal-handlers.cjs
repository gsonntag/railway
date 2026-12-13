// The terminals:* bridge handlers. The renderer names a session, never a folder: main looks up
// the session's local project folder. Each terminal belongs to the window (webContents) that
// opened it, and only that window can type into, resize, check or close it.
// No Electron imports, so Node can test these directly.
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { createFolderLookup } = require('./session-folder.cjs');
const { TERMINAL_ID } = require('../runner/terminal.cjs');

const MAX_INPUT = 1024 * 1024;
const MAX_ACK = 64 * 1024 * 1024;

function terminalId(value) {
  if (typeof value !== 'string' || !TERMINAL_ID.test(value)) throw new Error('Invalid terminal.');
  return value;
}

function size(value) {
  if (!Number.isInteger(value) || value < 1 || value > 1000) throw new Error('Invalid terminal size.');
  return value;
}

/**
 * @param {object} options
 * @param {import('../runner/terminal.cjs').TerminalService} options.terminals
 * @param {{ get(id: string): any }} [options.store] the session cache
 * @param {{ sessions?: Map<string, { cwd?: string }> }} [options.server] the local Pi runner
 */
function createTerminalHandlers({ terminals, store, server }) {
  const sessionFolder = createFolderLookup({
    store,
    server,
    messages: { remote: 'Terminals for remote sessions are not available yet.', none: 'Send a first message in this session to open a terminal in its folder.' },
  });

  const handlers = {
    'terminals:open': async (owner, sessionId, cols, rows) => {
      const columns = size(cols);
      const lines = size(rows);
      const cwd = await sessionFolder(sessionId);
      return terminals.open({ owner, cwd, cols: columns, rows: lines });
    },
    'terminals:input': async (owner, id, data) => {
      if (typeof data !== 'string' || data.length > MAX_INPUT) throw new Error('Invalid terminal input.');
      terminals.write(owner, terminalId(id), data);
    },
    'terminals:resize': async (owner, id, cols, rows) => {
      terminals.resize(owner, terminalId(id), size(cols), size(rows));
    },
    'terminals:ack': async (owner, id, count) => {
      if (!Number.isInteger(count) || count < 0 || count > MAX_ACK) throw new Error('Invalid acknowledgement.');
      terminals.ack(owner, terminalId(id), count);
    },
    'terminals:busy': async (owner, id) => terminals.busy(owner, terminalId(id)),
    'terminals:close': async (owner, id) => terminals.close(owner, terminalId(id)),
  };
  return handlers;
}

/** Registers the handlers. The owner of a terminal is the webContents that sent the request. */
function registerTerminalHandlers(ipcMain, handlers, getWindow) {
  for (const [channel, operation] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, ...args) => {
      assertWorkspaceFrame(event, getWindow());
      return operation(event.sender, ...args);
    });
  }
}

module.exports = { createTerminalHandlers, registerTerminalHandlers };
