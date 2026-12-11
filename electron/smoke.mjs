import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const executablePath = join(import.meta.dirname, '..', 'out', `Railyard-darwin-${process.arch}`, 'Railyard.app', 'Contents', 'MacOS', 'Railyard');
await access(executablePath);
const profile = await mkdtemp(join(tmpdir(), 'railyard-app-'));
let app;
try {
  app = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`] });
  const page = await app.firstWindow();
  page.on('console', (message) => { if (message.type() === 'error') console.error(message.text()); });
  page.on('pageerror', (error) => console.error(error));
  await expect(page.getByRole('heading', { name: 'Release checklist' })).toBeVisible();
  const resources = await page.evaluate(() => ({
    scripts: [...document.querySelectorAll('script[src]')].map((script) => script.src),
    styles: [...document.styleSheets].map((sheet) => sheet.href),
    composerDisplay: getComputedStyle(document.querySelector('.composer')).backgroundColor,
  }));
  assert.equal(page.url(), 'railyard://workspace/');
  assert.ok(resources.scripts.length > 0 && resources.styles.length > 0);
  assert.ok([...resources.scripts, ...resources.styles].every((url) => url?.startsWith('railyard://workspace/assets/')));
  assert.equal(resources.composerDisplay, 'rgb(34, 36, 41)');
  const main = await app.evaluate(({ app, BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    return { packaged: app.isPackaged, count: windows.length, prefs: windows[0].webContents.getLastWebPreferences() };
  });
  assert.equal(main.packaged, true);
  assert.equal(main.count, 1);
  assert.equal(main.prefs.sandbox, true);
  assert.equal(main.prefs.contextIsolation, true);
  assert.equal(main.prefs.nodeIntegration, false);
  assert.equal(main.prefs.webSecurity, true);
  assert.equal(main.prefs.webviewTag, false);
  assert.equal(main.prefs.preload, undefined);
  assert.deepEqual(await page.evaluate(() => [typeof globalThis.require, typeof globalThis.process, typeof globalThis.electron]), ['undefined', 'undefined', 'undefined']);

  const viewport = () => page.evaluate(() => [innerWidth, innerHeight]);
  const resize = (width, height) => app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0].setContentSize(...size);
  }, [width, height]);
  await expect.poll(viewport).toEqual([1280, 800]);
  await resize(700, 450);
  await expect.poll(viewport).toEqual([850, 560]);
  await expect(page.getByText('Reviewed release notes and preview scope')).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Send' })).toBeInViewport();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 850);
  const divider = page.getByRole('separator', { name: 'Sidebar width' });
  await divider.focus();
  await page.keyboard.press('ArrowRight');
  await expect(divider).toHaveAttribute('aria-valuenow', '256');
  await page.keyboard.press('Meta+n');
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await expect(page.getByRole('heading', { name: 'Start a conversation' })).toBeVisible();
  await expect(message).toBeFocused();
  const folders = page.getByRole('button', { name: /^Allowed folders/ });
  await folders.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Folder path' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(folders).toBeFocused();
  await message.focus();
  await page.keyboard.type('First line');
  await page.keyboard.press('Meta+Enter');
  await page.keyboard.type('Second line');
  await expect(message).toHaveValue('First line\nSecond line');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Preparing a mock response…')).toBeVisible();
  await message.fill('A queued follow-up');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('list', { name: 'Queued messages' })).toContainText('A queued follow-up');
  await page.getByRole('button', { name: 'Steer now' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Received · waiting for the current work to finish')).toBeVisible();
  await resize(1280, 800);
  await expect.poll(viewport).toEqual([1280, 800]);

  const navigation = await page.evaluate(() => {
    const opened = window.open('about:blank');
    const link = document.createElement('a');
    link.href = 'about:blank';
    link.click();
    return opened === null;
  });
  assert.equal(navigation, true);
  assert.equal(page.url(), 'railyard://workspace/');
  assert.equal(app.windows().length, 1);
  console.log('Packaged Railyard passed: bundled assets, renderer isolation, 1280×800 and 850×560, keyboard and queue workflow.');
} finally {
  try { await app?.close(); } finally { await rm(profile, { recursive: true, force: true }); }
}
