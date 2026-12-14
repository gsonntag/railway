// Railyard's window shows one page, railyard://workspace/, and nothing may move it anywhere else:
// not a link, a form, a script, a meta refresh, a reload from the page, or a new window.
const APP_URL = 'railyard://workspace/';

function guardNavigation(contents) {
  const refuse = (event) => event.preventDefault();
  // The page is loaded once by main (loadURL emits none of these), so every navigation main is
  // asked about comes from the page or one of its frames, and is refused.
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) contents.on(name, refuse);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Chromium commits about:blank without will-navigate, and same-document changes never ask. The
  // preload cancels both in the page before they start; if one lands anyway, the window gets the
  // app page back (the bridge refuses any other URL, so the page is no use until then).
  const restore = () => contents.loadURL(APP_URL).catch(() => {});
  contents.on('did-navigate', (_event, url) => {
    if (url !== APP_URL) restore();
  });
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame && url !== APP_URL) restore();
  });
}

module.exports = { APP_URL, guardNavigation };

// Calls release() when the window's page is gone: the main frame committed another load (a
// reload, or the guard bringing the app page back), the renderer died, or the contents closed.
// Not on did-start-loading: a navigation that is refused or cancelled starts loading too.
function onPageGone(contents, release) {
  // did-navigate is emitted for main-frame commits only (reloads included), never for in-page ones.
  contents.on('did-navigate', () => release());
  contents.on('render-process-gone', () => release());
  contents.once('destroyed', () => release());
}

module.exports.onPageGone = onPageGone;
