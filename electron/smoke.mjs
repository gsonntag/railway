import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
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
// Resolve symlinks (macOS /var is /private/var) so paths match what Electron reports.
const root = await realpath(await mkdtemp(join(tmpdir(), 'railyard-app-')));
const profile = join(root, 'profile');
const fakePi = join(root, 'pi');
const firstProject = join(root, 'first-project');
const secondProject = join(root, 'second-project');
const argsLog = join(root, 'fake-pi-args.log');
const cache = join(profile, 'sessions');
await Promise.all([mkdir(profile), mkdir(firstProject), mkdir(secondProject)]);
await writeFile(fakePi, await readFile(join(import.meta.dirname, '..', 'tests', 'fake-pi.cjs')));
await chmod(fakePi, 0o755);
let app;

async function launch(delay) {
  app = await electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`],
    env: { ...process.env, RAILYARD_PI_PATH: fakePi, RAILYARD_FAKE_DELAY_MS: String(delay), RAILYARD_FAKE_ARGS_LOG: argsLog },
  });
  const page = await app.firstWindow();
  page.on('console', (message) => { if (message.type() === 'error') console.error(message.text()); });
  page.on('pageerror', (error) => console.error(error));
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile, 'the cache is written inside the test profile');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  return page;
}

// Quits the way a user does, so Railyard's before-quit shutdown runs, and waits for the process to end.
async function quit() {
  const exited = new Promise((resolve) => app.process().once('exit', resolve));
  await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
  await exited;
  app = undefined;
}

const sessionRows = (page) => page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button');
const readIndex = async () => JSON.parse(await readFile(join(cache, 'index.json'), 'utf8')).sessions;
const workerStarts = async () => (await readFile(argsLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  .filter((entry) => entry.args?.includes('--session-id'))
  .map((entry) => ({ sessionId: entry.args[entry.args.indexOf('--session-id') + 1], cwd: entry.cwd }));

try {
  const page = await launch(500);
  // Criterion 4: with no cache folder, launch looks as it did before saved sessions.
  await assert.rejects(stat(cache), 'no cache folder exists yet');
  await expect(page.getByRole('heading', { name: 'Choose a project' })).toBeVisible();
  await expect(sessionRows(page)).toHaveCount(1);
  await expect(sessionRows(page)).toHaveText(['New session']);
  await expect(page.locator('.local-banner')).toHaveCount(0);
  await expect(page.getByText('test · API key')).toBeVisible();

  const bridgeKeys = await page.evaluate(() => Object.keys(window.railyard ?? {}).sort());
  assert.deepEqual(bridgeKeys, ['checkAuth', 'chooseProject', 'hosts', 'inspect', 'listSessions', 'loadSession', 'onEvent', 'openSession', 'prompt', 'startSession', 'stopSession', 'thinkingLevels']);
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
  await expect(page.getByText('Pi is ready to work in', { exact: false })).toBeVisible();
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

  // A Pi crash fails that reply; the next message starts Pi again in the same session.
  await message.fill('simulate crash');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Pi stopped unexpectedly. Send a message to start it again', { exact: false })).toBeVisible();
  await message.fill('After the crash');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: After the crash (turn 1)')).toBeVisible();
  await expect(page.locator('.local-banner')).toHaveCount(0);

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

  // Saved sessions, criterion 1: quit, relaunch, and the conversation is in the sidebar.
  const savedIndex = await readIndex();
  const first = savedIndex.find((entry) => entry.title === 'Write the first fixture');
  assert.ok(first, 'the first session is in the cache');
  assert.equal(first.state, 'idle');
  assert.equal(first.cwd, await realpath(firstProject));
  assert.equal(savedIndex.find((entry) => entry.title === 'Write in the other project')?.state, 'idle');
  await quit();

  let relaunched = await launch(10_000);
  await expect(sessionRows(relaunched)).toHaveText(['New session', 'Write in the other project', 'Write the first fixture']);
  await expect(relaunched.getByRole('heading', { name: 'Choose a project' })).toBeVisible();
  await sessionRows(relaunched).filter({ hasText: 'Write the first fixture' }).click();
  await expect(relaunched.getByText('Fake Pi completed: Write the first fixture (turn 1)')).toBeVisible();
  await expect(relaunched.getByText('Fake Pi completed: Run after the current turn (turn 4)')).toBeVisible();
  await expect(relaunched.locator('.prompt', { hasText: 'Write the first fixture' })).toBeVisible();
  await expect(relaunched.locator('.local-folder')).toBeDisabled();
  await expect(relaunched.locator('.local-folder')).toContainText('first-project');
  await expect(relaunched.getByRole('heading', { level: 1 })).toHaveText('Write the first fixture');
  await expect(relaunched.getByLabel('Model')).toHaveValue(first.modelId);
  await expect(relaunched.getByLabel('Effort')).toHaveValue(first.effort);

  // Criterion 2: a follow-up goes to the same Pi session, in the same folder, with no projectId.
  const relaunchMessage = relaunched.getByRole('textbox', { name: 'Message', exact: true });
  await relaunchMessage.fill('Follow up after relaunch');
  await relaunched.keyboard.press('Enter');
  await expect(relaunched.getByText('Fake Pi completed: Follow up after relaunch (turn 1)')).toBeVisible();
  const starts = (await workerStarts()).filter((entry) => entry.sessionId === first.id);
  assert.equal(starts.length, 2, 'the session was started once per launch');
  assert.deepEqual(starts.map((entry) => entry.cwd), [first.cwd, first.cwd]);
  assert.equal(await readFile(join(firstProject, 'fake-pi.txt'), 'utf8'),
    'Write the first fixture\nKeep this session context\nStart a queued turn\nRun after the current turn\nFollow up after relaunch\n');

  // Criterion 3: quit while the reply is still streaming.
  assert.equal((await readIndex()).find((entry) => entry.id === first.id).state, 'working');
  await quit();
  assert.equal((await readIndex()).find((entry) => entry.id === first.id).state, 'interrupted');

  // Criterion 5: a long saved list at the minimum window size.
  const index = JSON.parse(await readFile(join(cache, 'index.json'), 'utf8'));
  for (let number = 1; number <= 20; number++) {
    index.sessions.push({
      id: `long-list-${number}`, host: { kind: 'local' }, title: `Saved session ${number} with a long title that needs truncating`,
      cwd: await realpath(secondProject), modelId: 'test/test-model', effort: 'low',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: `2026-01-01T00:00:${String(number).padStart(2, '0')}.000Z`, state: number === 3 ? 'failed' : 'idle',
    });
  }
  await writeFile(join(cache, 'index.json'), JSON.stringify(index));

  relaunched = await launch(500);
  const interruptedRow = sessionRows(relaunched).filter({ hasText: 'Write the first fixture' });
  await expect(interruptedRow.getByRole('img', { name: 'Interrupted' })).toBeVisible();
  await expect(sessionRows(relaunched).filter({ hasText: 'Saved session 3 with' }).getByRole('img', { name: 'Failed' })).toBeVisible();
  await expect(sessionRows(relaunched)).toHaveCount(23);
  await expect(sessionRows(relaunched).nth(1)).toHaveText('Write the first fixture', { useInnerText: true });
  await interruptedRow.click();
  const interruptedNotice = relaunched.getByText('Pi was working on this when Railyard closed. That work was stopped.');
  await expect(interruptedNotice).toBeVisible();
  await expect(relaunched.getByText('Fake Pi completed: Follow up after relaunch (turn 1)')).toBeVisible();
  await expect(relaunched.locator('.turn').last().locator('.activity')).toContainText('Stopped');

  await relaunched.evaluate(() => [innerWidth, innerHeight]);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(700, 450));
  await expect.poll(() => relaunched.evaluate(() => [innerWidth, innerHeight])).toEqual([850, 560]);
  const layout = await relaunched.evaluate(() => {
    const nav = document.querySelector('.session-nav');
    const status = document.querySelector('.sidebar-status').getBoundingClientRect();
    return { scrollWidth: document.documentElement.scrollWidth, navScrolls: nav.scrollHeight > nav.clientHeight, statusBottom: status.bottom };
  });
  assert.equal(layout.scrollWidth, 850);
  assert.equal(layout.navScrolls, true, 'the long list scrolls inside the sidebar');
  assert.ok(layout.statusBottom <= 560);
  await expect(relaunched.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
  await expect(interruptedNotice).toBeInViewport();
  await relaunched.screenshot({ path: join(import.meta.dirname, '..', 'review', `saved-sessions-850x560-${platform}.png`), caret: 'hide' });

  // The notice clears when the next message is sent.
  const finalMessage = relaunched.getByRole('textbox', { name: 'Message', exact: true });
  await finalMessage.fill('Continue after the interruption');
  await relaunched.keyboard.press('Enter');
  await expect(interruptedNotice).toHaveCount(0);
  await expect(relaunched.getByText('Fake Pi completed: Continue after the interruption (turn 1)')).toBeVisible();
  await expect(interruptedRow.getByRole('img', { name: 'Interrupted' })).toHaveCount(0);
  console.log(`Packaged Railyard passed on ${platform}: fake Pi sessions, separate workspaces, credential status, bundled assets, renderer isolation, 1280×800 / 850×560, and saved sessions across relaunches (restore, resume, interrupted, long list at 850×560).`);
} finally {
  try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
}
