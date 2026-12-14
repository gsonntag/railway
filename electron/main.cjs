const { app, BrowserWindow, dialog, ipcMain, net, protocol, session } = require('electron');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const { createLocalHandlers, registerLocalHandlers } = require('./ipc-handlers.cjs');
const { LocalServer } = require('./local-server.cjs');
const { SessionStore } = require('./session-store.cjs');
const { HostRegistry } = require('./hosts.cjs');
const { createTerminalHandlers, registerTerminalHandlers } = require('./terminal-handlers.cjs');
const { createGitHandlers, registerGitHandlers, createCommitMessageHandlers, registerOwnedHandlers } = require('./git-handlers.cjs');
const { TerminalService } = require('../runner/terminal.cjs');
const { RemoteTerminals } = require('./remote-terminals.cjs');
const { createAssistHandlers } = require('./host-assist.cjs');
const { APP_URL, guardNavigation } = require('./navigation-guard.cjs');
const { PRODUCT_NAME } = require('../product.cjs');

// xterm.js sets its theme and cell sizes in <style> elements, hence style-src-elem. default-src
// 'none' still blocks every font, image and connection a style could load.
const contentPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// The default menus (About and Quit on macOS) and the dock read the app's name. The user data
// folder is pinned to its original name, so renaming the product doesn't lose saved sessions
// and hosts (README: Renaming). --user-data-dir (tests) still wins.
const USER_DATA_FOLDER = 'Railyard';
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', join(app.getPath('appData'), USER_DATA_FOLDER));
app.setName(PRODUCT_NAME);
app.setAboutPanelOptions({ applicationName: PRODUCT_NAME });
protocol.registerSchemesAsPrivileged([{ scheme: 'railyard', privileges: { standard: true, secure: true } }]);

let mainWindow;
let localServer;
let sessionStore;
let hostRegistry;
let terminals;
let remoteTerminals;
let commitMessages;
let closingServer = false;

function serveBundle(browserSession) {
  const dist = join(app.getAppPath(), 'dist');
  const assets = join(dist, 'assets');
  const files = new Map([['/', join(dist, 'index.html')]]);
  for (const file of readdirSync(assets, { withFileTypes: true })) {
    if (file.isFile()) files.set(`/assets/${file.name}`, join(assets, file.name));
  }
  browserSession.protocol.handle('railyard', async ({ url, method }) => {
    const { protocol, host, pathname, username, password, search } = new URL(url);
    const path = files.get(pathname);
    if (method !== 'GET' || protocol !== 'railyard:' || host !== 'workspace' || username || password || search || !path) {
      return new Response(null, { status: 404 });
    }
    const response = await net.fetch(pathToFileURL(path).href);
    const headers = new Headers(response.headers);
    headers.set('Content-Security-Policy', contentPolicy);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(response.body, { status: response.status, headers });
  });
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
}

function createWindow() {
  const window = new BrowserWindow({
    title: PRODUCT_NAME,
    useContentSize: true,
    width: 1280,
    height: 800,
    backgroundColor: '#1a1b1e',
    show: false,
    webPreferences: {
      partition: 'railyard-preview',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      preload: join(__dirname, 'preload.cjs'),
    },
  });
  mainWindow = window;
  const [width, height] = window.getSize();
  const [contentWidth, contentHeight] = window.getContentSize();
  window.setMinimumSize(850 + width - contentWidth, 560 + height - contentHeight);
  guardNavigation(window.webContents);
  // A window's terminals end with it, and when its page loads again (they could not be reached).
  const contents = window.webContents;
  // A window's remote terminals keep running on their hosts; the window only lets go of them.
  contents.on('did-start-loading', () => {
    terminals?.closeOwner(contents).catch(() => {});
    remoteTerminals?.closeOwner(contents);
    commitMessages?.cancelOwner(contents);
  });
  contents.once('destroyed', () => {
    terminals?.closeOwner(contents).catch(() => {});
    remoteTerminals?.closeOwner(contents);
    commitMessages?.cancelOwner(contents);
  });
  window.once('ready-to-show', () => window.show());
  return window.loadURL(APP_URL);
}

app.whenReady().then(async () => {
  serveBundle(session.fromPartition('railyard-preview'));
  sessionStore = new SessionStore({
    dir: join(app.getPath('userData'), 'sessions'),
    onError: (error) => console.error(`Could not update the ${PRODUCT_NAME} session cache:`, error.message),
  });
  sessionStore.load();
  const send = (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('local:event', event);
  };
  localServer = new LocalServer({ store: sessionStore, emit: send });
  hostRegistry = new HostRegistry({ dir: app.getPath('userData'), localServer, store: sessionStore, relay: bundledRelay(), emit: send });
  hostRegistry.load();
  // Local terminals. Their output goes only to the window that opened them, and is never logged.
  const terminalEvent = (contents, event) => {
    if (!contents.isDestroyed()) contents.send('terminals:event', event);
  };
  terminals = new TerminalService({ emit: terminalEvent });
  // Remote sessions' terminals run in the relay on their host and survive Railyard quitting.
  remoteTerminals = new RemoteTerminals({ hosts: hostRegistry, emit: terminalEvent });
  registerTerminalHandlers(ipcMain, createTerminalHandlers({ terminals, store: sessionStore, server: localServer, remote: remoteTerminals }), () => mainWindow);
  // Host setup's assisted fixes (H5): a local terminal running the exact command, in the home
  // folder, owned by the window like any terminal. Main learns only its exit code.
  registerTerminalHandlers(ipcMain, createAssistHandlers({ terminals, hosts: hostRegistry, home: app.getPath('home') }), () => mainWindow);
  // The Diff tab's git operations, by session ID: here, or on a remote session's host through
  // its relay. Diffs and commit messages are never logged.
  registerGitHandlers(ipcMain, createGitHandlers({ store: sessionStore, server: localServer, hosts: hostRegistry }), () => mainWindow);
  // "Let AI write it": one Pi call with no session and no tools, using the session's model (Pi on
  // the session's host for a remote one). Only the window that started a request can cancel it,
  // and its requests end with it.
  commitMessages = createCommitMessageHandlers({ store: sessionStore, server: localServer, hosts: hostRegistry });
  registerOwnedHandlers(ipcMain, commitMessages, () => mainWindow);
  registerLocalHandlers(ipcMain, createLocalHandlers({
    server: localServer,
    store: sessionStore,
    hosts: hostRegistry,
    chooseFolder: async () => {
      const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : result.filePaths[0];
    },
    // K2: /export of a local session: the user picks the file here; the window never names it.
    chooseExportPath: async (name) => {
      const result = await dialog.showSaveDialog(mainWindow, { defaultPath: join(app.getPath('documents'), name), filters: [{ name: 'Web page', extensions: ['html'] }], properties: ['createDirectory', 'showOverwriteConfirmation'] });
      return result.canceled || !result.filePath ? null : result.filePath;
    },
  }), () => mainWindow);
  await createWindow();
  // No host is contacted at launch, except hosts with auto-reconnect on and a session last seen working.
  hostRegistry.start();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow().catch(fail);
  });
}).catch(fail);

app.on('before-quit', (event) => {
  if (!localServer || closingServer) return;
  event.preventDefault();
  closingServer = true;
  commitMessages?.cancelOwner();
  // Remote work keeps running on its host: closing only ends the SSH connections.
  // Local terminals end with Railyard, with everything started in them.
  Promise.allSettled([
    hostRegistry ? hostRegistry.close() : localServer.close(),
    terminals?.closeAll(),
  ]).finally(() => app.quit());
});

// If Railyard exits without the shutdown above, no shell is left behind.
process.on('exit', () => terminals?.killAllSync());

// The relay Railyard installs on remote hosts, built into dist-relay/ by npm run build, with the
// node-pty macOS hosts get next to it (null when missing or changed: a macOS host then gets a
// "reinstall Railyard" message, other hosts are unaffected).
function bundledRelay() {
  try {
    const dir = join(app.getAppPath(), 'dist-relay');
    const meta = JSON.parse(readFileSync(join(dir, 'railyard-relay.json'), 'utf8'));
    const nodePty = require('./relay-pty.cjs').readNodePty(join(dir, 'node-pty'), meta.nodePty);
    return { version: meta.version, sha256: meta.sha256, source: readFileSync(join(dir, 'railyard-relay.cjs')), nodePty };
  } catch {
    return null;
  }
}

function fail(error) {
  console.error(`Could not launch ${PRODUCT_NAME}:`, error);
  app.exit(1);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
  else localServer?.closeSessions().catch((error) => console.error('Could not stop closed local sessions:', error));
});
