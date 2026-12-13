const { app, BrowserWindow, dialog, ipcMain, net, protocol, session } = require('electron');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const { assertWorkspaceFrame } = require('./bridge-guard.cjs');
const { LocalServer } = require('./local-server.cjs');

const origin = 'railyard://workspace';
const contentPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
protocol.registerSchemesAsPrivileged([{ scheme: 'railyard', privileges: { standard: true, secure: true } }]);

let mainWindow;
let localServer;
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
    title: 'Railyard',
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
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.once('ready-to-show', () => window.show());
  return window.loadURL(`${origin}/`);
}

function registerLocalHandlers() {
  const handle = (channel, operation) => ipcMain.handle(channel, async (event, ...args) => {
    assertWorkspaceFrame(event, mainWindow);
    return operation(...args);
  });
  handle('local:inspect', () => localServer.inspect());
  handle('local:check-auth', (modelId) => localServer.checkAuth(modelId));
  handle('local:thinking-levels', (modelId) => localServer.thinkingLevels(modelId));
  handle('local:choose-project', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : localServer.selectProject(result.filePaths[0]);
  });
  handle('local:start-session', (options) => localServer.startSession(options));
  handle('local:prompt', (options) => localServer.prompt(options));
  handle('local:stop-session', (sessionId) => localServer.stopSession(sessionId));
}

app.whenReady().then(async () => {
  serveBundle(session.fromPartition('railyard-preview'));
  localServer = new LocalServer({
    emit: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('local:event', event);
    },
  });
  registerLocalHandlers();
  await createWindow();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow().catch(fail);
  });
}).catch(fail);

app.on('before-quit', (event) => {
  if (!localServer || closingServer) return;
  event.preventDefault();
  closingServer = true;
  localServer.close().finally(() => app.quit());
});

function fail(error) {
  console.error('Could not launch Railyard:', error);
  app.exit(1);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
  else localServer?.closeSessions().catch((error) => console.error('Could not stop closed local sessions:', error));
});
