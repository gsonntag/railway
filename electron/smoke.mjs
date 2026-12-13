import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const platform = process.platform;
if (!['darwin', 'linux'].includes(platform)) throw new Error(`Unsupported smoke-test platform: ${platform}`);
const packaged = join(import.meta.dirname, '..', 'out', `Railyard-${platform}-${process.arch}`);
const executablePath = platform === 'darwin'
  ? join(packaged, 'Railyard.app', 'Contents', 'MacOS', 'Railyard')
  : join(packaged, 'Railyard');
await access(executablePath);
const root = await mkdtemp(join(tmpdir(), 'railyard-app-'));
const profile = join(root, 'profile');
const fakePi = join(root, 'pi');
const firstProject = join(root, 'first-project');
const secondProject = join(root, 'second-project');
await Promise.all([mkdir(profile), mkdir(firstProject), mkdir(secondProject)]);
await writeFile(fakePi, await readFile(join(import.meta.dirname, '..', 'tests', 'fake-pi.cjs')));
await chmod(fakePi, 0o755);
let app;
try {
  app = await electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`],
    env: { ...process.env, RAILYARD_PI_PATH: fakePi, RAILYARD_FAKE_DELAY_MS: '500' },
  });
  const page = await app.firstWindow();
  page.on('console', (message) => { if (message.type() === 'error') console.error(message.text()); });
  page.on('pageerror', (error) => console.error(error));
  await expect(page.getByRole('heading', { name: 'Choose a project' })).toBeVisible();
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await expect(page.getByText('test · API key')).toBeVisible();

  const bridgeKeys = await page.evaluate(() => Object.keys(window.railyard ?? {}).sort());
  assert.deepEqual(bridgeKeys, ['checkAuth', 'chooseProject', 'inspect', 'onEvent', 'prompt', 'startSession', 'stopSession', 'thinkingLevels']);
  const resources = await page.evaluate(() => ({
    scripts: [...document.querySelectorAll('script[src]')].map((script) => script.src),
    styles: [...document.styleSheets].map((sheet) => sheet.href),
    composerDisplay: getComputedStyle(document.querySelector('.composer')).backgroundColor,
  }));
  assert.equal(page.url(), 'railyard://workspace/');
  assert.ok(resources.scripts.length > 0 && resources.styles.length > 0);
  assert.ok([...resources.scripts, ...resources.styles].every((url) => url?.startsWith('railyard://workspace/assets/')));
  assert.equal(resources.composerDisplay, 'rgb(34, 36, 41)');

  const main = await app.evaluate(({ app, BrowserWindow }, folder) => {
    const windows = BrowserWindow.getAllWindows();
    return {
      packaged: app.isPackaged, count: windows.length,
      prefs: windows[0].webContents.getLastWebPreferences(),
    };
  }, firstProject);
  assert.equal(main.packaged, true);
  assert.equal(main.count, 1);
  assert.equal(main.prefs.sandbox, true);
  assert.equal(main.prefs.contextIsolation, true);
  assert.equal(main.prefs.nodeIntegration, false);
  assert.equal(main.prefs.webSecurity, true);
  assert.equal(main.prefs.webviewTag, false);
  assert.deepEqual(await page.evaluate(() => [typeof globalThis.require, typeof globalThis.process, typeof globalThis.electron]), ['undefined', 'undefined', 'undefined']);

  const setFolderDialogResult = (folder) => app.evaluate(({ dialog }, selectedFolder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedFolder] });
  }, folder);
  await setFolderDialogResult(firstProject);
  await page.getByRole('button', { name: 'Choose project folder' }).click();
  const message = page.getByRole('textbox', { name: 'Message', exact: true });
  await expect(page.getByText('Pi can read, edit, and run commands', { exact: false })).toBeVisible();
  await message.fill('Write the first fixture');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: Write the first fixture (turn 1)')).toBeVisible();
  assert.equal(await readFile(join(firstProject, 'fake-pi.txt'), 'utf8'), 'Write the first fixture\n');

  await message.fill('Keep this session context');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: Keep this session context (turn 2)')).toBeVisible();
  assert.equal(await readFile(join(firstProject, 'fake-pi.txt'), 'utf8'), 'Write the first fixture\nKeep this session context\n');

  await message.fill('Start a queued turn');
  await page.keyboard.press('Enter');
  await message.fill('Run after the current turn');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('list', { name: 'Queued messages' })).toContainText('Run after the current turn');
  await expect(page.getByText('Fake Pi completed: Run after the current turn (turn 4)')).toBeVisible();

  await page.getByRole('button', { name: 'New Session' }).click();
  await setFolderDialogResult(secondProject);
  await page.getByRole('button', { name: 'Choose project folder' }).click();
  await message.fill('Write in the other project');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: Write in the other project (turn 1)')).toBeVisible();
  assert.equal(await readFile(join(secondProject, 'fake-pi.txt'), 'utf8'), 'Write in the other project\n');

  await message.fill('simulate failure');
  await page.keyboard.press('Enter');
  await message.fill('Run after failure');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Resume queue' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Queued messages' })).toContainText('Run after failure');
  assert.equal(await readFile(join(secondProject, 'fake-pi.txt'), 'utf8'), 'Write in the other project\n');
  await page.getByRole('button', { name: 'Resume queue' }).click();
  await expect(page.getByText('Fake Pi completed: Run after failure (turn 3)')).toBeVisible();

  const viewport = () => page.evaluate(() => [innerWidth, innerHeight]);
  const resize = (width, height) => app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0].setContentSize(...size);
  }, [width, height]);
  await expect.poll(viewport).toEqual([1280, 800]);
  await resize(700, 450);
  await expect.poll(viewport).toEqual([850, 560]);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 850);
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
  console.log(`Packaged Railyard passed on ${platform}: fake Pi sessions, separate workspaces, credential status, bundled assets, renderer isolation, and 1280×800 / 850×560.`);
} finally {
  try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
}
