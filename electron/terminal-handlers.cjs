// The terminals:* bridge handlers. The renderer names a session, never a folder: main looks up
// the session's local project folder. Each terminal belongs to the window (webContents) that
// opened it, and only that window can type into, resize, check or close it. For a session on a
// remote host the relay there runs the shell in the session's recorded folder
// (electron/remote-terminals.cjs); such a terminal outlives the window, which can attach to it
// again (terminals:list, terminals:attach).
//
// E2: a host's page opens terminals by host ID instead (terminals:open-home, list-home,
// attach-home). Their folder is always the host's home: this computer's (os.homedir(), from
// main) for 'local', or the one the relay on a remote host resolves as its own. The window never
// sends a folder. Typing, resizing and closing then go by terminal ID, as for any terminal.
// No Electron imports, so Node can test these directly.
const os = require('node:os');
const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { createFolderLookup } = require('./session-folder.cjs');
const { TERMINAL_ID } = require('../runner/terminal.cjs');
const { validateSessionId } = require('./session-store.cjs');
const { remoteError } = require('./remote-terminals.cjs');
const { RelayError } = require('../relay/client.cjs');
const { HostError } = require('./ssh-host.cjs');
const { validateHostId, LOCAL } = require('./hosts.cjs');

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
 * @param {import('./remote-terminals.cjs').RemoteTerminals} [options.remote] remote sessions' and hosts' terminals
 * @param {string} [options.home] this computer's home folder, for its host terminals
 */
function createTerminalHandlers({ terminals, store, server, remote, home = os.homedir() }) {
  const sessionFolder = createFolderLookup({
    store,
    server,
    messages: { remote: 'Terminals for remote sessions are not available in this window.', none: 'Send a first message in this session to open a terminal in its folder.' },
  });
  const remoteSession = (sessionId) => {
    validateSessionId(sessionId);
    return Boolean(remote?.isRemoteSession(sessionId));
  };
  // E2: 'local' for this computer, or a remote host's ID.
  const hostTarget = (hostId) => {
    if (hostId === LOCAL) return LOCAL;
    try { return validateHostId(hostId); } catch { throw new Error('Invalid host.'); }
  };
  // A remote terminal's ID is known here once a window opened or attached it.
  const isRemote = (id) => Boolean(remote?.has(id));

  const handlers = {
    'terminals:open': async (owner, sessionId, cols, rows) => {
      const columns = size(cols);
      const lines = size(rows);
      if (remoteSession(sessionId)) return remote.open(owner, sessionId, columns, lines);
      const cwd = await sessionFolder(sessionId);
      return terminals.open({ owner, cwd, cols: columns, rows: lines });
    },
    // E2: a host terminal, in the host's home folder.
    'terminals:open-home': async (owner, hostId, cols, rows) => {
      const host = hostTarget(hostId);
      const columns = size(cols);
      const lines = size(rows);
      if (host === LOCAL) return terminals.open({ owner, cwd: home, cols: columns, rows: lines });
      if (!remote) throw new Error('Terminals on remote hosts are not available in this window.');
      return remote.openHome(owner, host, columns, lines);
    },
    // A remote host's terminals still running there; this computer's end with the window.
    'terminals:list-home': async (owner, hostId) => {
      const host = hostTarget(hostId);
      if (host === LOCAL || !remote) return { terminals: [] };
      return remote.listHome(host);
    },
    'terminals:attach-home': async (owner, hostId, id) => {
      const host = hostTarget(hostId);
      const checked = terminalId(id);
      if (host === LOCAL || !remote) throw new Error('This terminal has closed.');
      return remote.attachHome(owner, host, checked);
    },
    // A remote session's terminals that are still running on its host.
    'terminals:list': async (owner, sessionId) => {
      if (!remoteSession(sessionId)) return { terminals: [] };
      return remote.list(sessionId);
    },
    'terminals:attach': async (owner, sessionId, id) => {
      const checked = terminalId(id);
      if (!remoteSession(sessionId)) throw new Error('This terminal has closed.');
      return remote.attach(owner, sessionId, checked);
    },
    'terminals:input': async (owner, id, data) => {
      if (typeof data !== 'string' || data.length > MAX_INPUT) throw new Error('Invalid terminal input.');
      const checked = terminalId(id);
      if (isRemote(checked)) return remote.write(owner, checked, data);
      terminals.write(owner, checked, data);
    },
    'terminals:resize': async (owner, id, cols, rows) => {
      const checked = terminalId(id);
      if (isRemote(checked)) return remote.resize(owner, checked, size(cols), size(rows));
      terminals.resize(owner, checked, size(cols), size(rows));
    },
    'terminals:ack': async (owner, id, count) => {
      if (!Number.isInteger(count) || count < 0 || count > MAX_ACK) throw new Error('Invalid acknowledgement.');
      const checked = terminalId(id);
      if (isRemote(checked)) return remote.ack(owner, checked, count);
      terminals.ack(owner, checked, count);
    },
    'terminals:busy': async (owner, id) => {
      const checked = terminalId(id);
      return isRemote(checked) ? remote.busy(owner, checked) : terminals.busy(owner, checked);
    },
    'terminals:close': async (owner, id) => {
      const checked = terminalId(id);
      return isRemote(checked) ? remote.close(owner, checked) : terminals.close(owner, checked);
    },
  };
  // Remote failures reach the window as short, safe messages.
  return Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof Error && !(error instanceof RelayError) && !(error instanceof HostError)) throw error;
      throw remoteError(error, 'The terminal could not be reached.');
    }
  }]));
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
