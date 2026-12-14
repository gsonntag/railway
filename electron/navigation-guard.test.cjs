// The window's navigation guard: nothing moves the window off railyard://workspace/.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { APP_URL, guardNavigation, onPageGone } = require('./navigation-guard.cjs');

function fakeContents() {
  const contents = new EventEmitter();
  contents.loads = [];
  contents.loadURL = async (url) => { contents.loads.push(url); };
  contents.setWindowOpenHandler = (handler) => { contents.openHandler = handler; };
  return contents;
}

function attempt(contents, name, url, ...args) {
  let prevented = false;
  contents.emit(name, { url, preventDefault: () => { prevented = true; } }, url, ...args);
  return prevented;
}

test('every navigation main is asked about is refused, even to the app page itself', () => {
  const contents = fakeContents();
  guardNavigation(contents);
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
    for (const url of ['about:blank', 'https://example.com/', 'railyard://workspace/assets/x', APP_URL]) {
      assert.equal(attempt(contents, name, url), true, `${name} ${url}`);
    }
  }
  assert.equal(attempt(contents, 'will-attach-webview', 'about:blank'), true);
  assert.deepEqual(contents.loads, []);
});

test('window.open is denied', () => {
  const contents = fakeContents();
  guardNavigation(contents);
  for (const url of ['about:blank', 'https://example.com/', APP_URL]) {
    assert.deepEqual(contents.openHandler({ url }), { action: 'deny' });
  }
});

test('a navigation that lands anyway (about:blank skips will-navigate) brings the app page back', () => {
  const contents = fakeContents();
  guardNavigation(contents);
  contents.emit('did-navigate', {}, APP_URL, 200, 'OK');
  assert.deepEqual(contents.loads, []);
  contents.emit('did-navigate', {}, 'about:blank', -1, '');
  assert.deepEqual(contents.loads, [APP_URL]);
  contents.emit('did-navigate-in-page', {}, 'railyard://workspace/#elsewhere', true, 1, 1);
  assert.deepEqual(contents.loads, [APP_URL, APP_URL]);
  // A frame inside the page is not the window's page (and CSP allows no frames).
  contents.emit('did-navigate-in-page', {}, 'about:blank#x', false, 1, 2);
  contents.emit('did-navigate-in-page', {}, APP_URL, true, 1, 1);
  assert.deepEqual(contents.loads, [APP_URL, APP_URL]);
});

test('a failed reload of the app page is not an unhandled rejection', async () => {
  const contents = fakeContents();
  contents.loadURL = async () => { throw new Error('ERR_ABORTED'); };
  guardNavigation(contents);
  contents.emit('did-navigate', {}, 'about:blank', -1, '');
  await new Promise((resolve) => setImmediate(resolve));
});

test("the page's terminals are let go only when the page is really gone, not when a navigation is refused", () => {
  const contents = fakeContents();
  guardNavigation(contents);
  let released = 0;
  onPageGone(contents, () => { released += 1; });
  // A navigation the guard refuses still starts loading in Chromium.
  assert.equal(attempt(contents, 'will-navigate', 'https://example.com/'), true);
  contents.emit('did-start-loading');
  contents.emit('did-stop-loading');
  contents.emit('did-navigate-in-page', {}, APP_URL, true, 1, 1);
  // A subframe committing is not the page going away.
  contents.emit('did-frame-navigate', {}, 'about:blank', -1, '', false, 1, 2);
  assert.equal(released, 0);
  // A reload commits a new main-frame document.
  contents.emit('did-navigate', {}, APP_URL, 200, 'OK');
  assert.equal(released, 1);
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  assert.equal(released, 2);
  contents.emit('destroyed');
  assert.equal(released, 3);
});
