import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const platform = process.platform;
if (!['darwin', 'linux'].includes(platform)) throw new Error(`Unsupported smoke-test platform: ${platform}`);
const { productName } = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
const packaged = join(import.meta.dirname, '..', 'out', `${productName}-${platform}-${process.arch}`);
const executablePath = platform === 'darwin'
  ? join(packaged, `${productName}.app`, 'Contents', 'MacOS', productName)
  : join(packaged, productName);
await access(executablePath);
// Resolve symlinks (macOS /var is /private/var) so paths match what Electron reports.
const root = await realpath(await mkdtemp(join(tmpdir(), 'railyard-app-')));
const profile = join(root, 'profile');
const fakePi = join(root, 'pi');
const firstProject = join(root, 'first-project');
const secondProject = join(root, 'second-project');
const argsLog = join(root, 'fake-pi-args.log');
const cache = join(profile, 'sessions');
// Terminals start the login shell from SHELL, with this HOME, so the prompt is predictable.
const home = join(root, 'home');
await Promise.all([mkdir(profile), mkdir(firstProject), mkdir(secondProject), mkdir(home)]);
// set +H: bash 3.2 (macOS) would history-expand the "!" in `echo $!`.
await writeFile(join(home, '.bash_profile'), "PS1='$ '\nunset HISTFILE\nset +H\n");
// git reads only this temporary HOME's config (no system or XDG config), so the user's is untouched.
await writeFile(join(home, '.gitconfig'), '[user]\n\tname = Smoke Test\n\temail = smoke@example.com\n[init]\n\tdefaultBranch = main\n');
const gitEnv = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1' };
await writeFile(fakePi, await readFile(join(import.meta.dirname, '..', 'tests', 'fake-pi.cjs')));
await chmod(fakePi, 0o755);
let app;
// H0: fake Pi's provider error for 'simulate provider error'. It may be in the transcript and the
// session cache, never in Railyard's console output (main process or renderer).
const azureError = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';
let consoleOutput = '';

async function launch(delay, extraEnv = {}) {
  app = await electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`],
    env: { ...process.env, ...gitEnv, SHELL: '/bin/bash', RAILYARD_PI_PATH: fakePi, RAILYARD_FAKE_DELAY_MS: String(delay), RAILYARD_FAKE_ARGS_LOG: argsLog, ...extraEnv },
  });
  app.process().stdout?.on('data', (chunk) => { consoleOutput += chunk; });
  app.process().stderr?.on('data', (chunk) => { consoleOutput += chunk; });
  const page = await app.firstWindow();
  page.on('console', (message) => {
    consoleOutput += `${message.text()}\n`;
    if (message.type() === 'error') console.error(message.text());
  });
  page.on('pageerror', (error) => console.error(error));
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile, 'the cache is written inside the test profile');
  // I: the product name from package.json names the app (default About and Quit menus) and the window.
  assert.equal(await app.evaluate(({ app }) => app.getName()), productName, 'the app is named after package.json productName');
  await expect(page).toHaveTitle(productName);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()), productName, 'the window title');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  // The picker shows a saved session's model before Pi is ready; a message sent then stays in
  // the composer. Wait for Pi, which can take a few seconds on a slower Mac.
  await expect(page.getByLabel('Model')).toBeEnabled({ timeout: 30_000 });
  return page;
}

// Quits the way a user does, so Railyard's before-quit shutdown runs, and waits for the process to end.
async function quit() {
  const exited = new Promise((resolve) => app.process().once('exit', resolve));
  await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
  await exited;
  app = undefined;
}

async function filesUnder(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

async function ended(pid, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { execFileSync('ps', ['-p', String(pid)], { stdio: 'ignore' }); } catch { return true; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

// The visible terminal's screen, one line per row.
const screen = (page) => page.locator('.side-panel-content:not([hidden]) .xterm-rows').evaluate((rows) => [...rows.children].map((row) => row.textContent.replace(/\u00a0/gu, ' ').trimEnd()).join('\n'));
let commandCount = 0;
// Types a command into the focused terminal and returns what it printed.
async function run(page, command, timeout = 15_000) {
  const mark = `M${++commandCount}X`;
  await page.keyboard.type(`clear; echo "${mark}"-start; ${command}; echo "${mark}"-end`);
  await page.keyboard.press('Enter');
  let output = null;
  await expect.poll(async () => {
    const match = (await screen(page)).match(new RegExp(`${mark}-start\\n([\\s\\S]*?)\\n?${mark}-end`, 'u'));
    output = match ? match[1] : null;
    return output !== null;
  }, { timeout }).toBe(true);
  return output.trim();
}

// Side panel T2: a terminal in the session's folder; returns the shell and child PIDs that
// must not outlive Railyard.
async function checkTerminals(page, folder) {
  const header = page.getByRole('group', { name: 'Side panel' });
  await header.getByRole('button', { name: 'Terminal' }).click();
  const first = page.locator('.side-panel-content:not([hidden]) .xterm');
  await expect(first).toBeVisible();
  await first.click();
  await expect.poll(() => screen(page)).toContain('$');
  // Criterion 1: node-pty loaded in the packaged app, and the login shell runs in the folder.
  // A long folder path (macOS's temp folder) wraps across rows: joined, as the path has no line breaks.
  assert.equal((await run(page, 'pwd')).replace(/\n/gu, ''), folder);
  assert.equal(await run(page, 'echo $SHELL'), '/bin/bash');
  assert.equal(await run(page, 'shopt -q login_shell && echo login'), 'login');
  const shell = Number(await run(page, 'echo $$'));
  const child = Number((await run(page, 'sleep 1000 & echo $!')).split('\n').at(-1));
  assert.ok(shell > 1 && child > 1);
  // Criterion 2: tput cols follows the panel width.
  const narrow = Number(await run(page, 'tput cols'));
  await page.getByRole('separator', { name: 'Side panel width' }).focus();
  await page.keyboard.press('End');
  await first.click();
  await expect.poll(async () => Number(await run(page, 'tput cols'))).toBeGreaterThan(narrow + 10);
  // Colors, a full-screen program and Ctrl-C.
  assert.equal(await run(page, "printf '\\033[31mRED-TEXT\\033[0m\\n'"), 'RED-TEXT');
  await expect(page.locator('.side-panel-content:not([hidden]) .xterm-rows span.xterm-fg-1', { hasText: 'RED-TEXT' })).toHaveCount(1);
  await page.screenshot({ path: join(import.meta.dirname, '..', 'review', `terminal-1280x800-${platform}.png`), caret: 'hide' });
  await page.keyboard.type('vi -u NONE');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await screen(page)).split('\n').filter((line) => line === '~').length).toBeGreaterThan(5);
  await page.keyboard.type(':q!');
  await page.keyboard.press('Enter');
  assert.equal(await run(page, 'echo back-from-vi'), 'back-from-vi');
  await page.keyboard.type('sleep 100');
  await page.keyboard.press('Enter');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await page.keyboard.press('Control+c');
  assert.equal(await run(page, 'echo railyard-terminal-secret'), 'railyard-terminal-secret');
  // Criterion 5: a 50 MB flood streams while the composer keeps taking input.
  await page.keyboard.type('yes | head -c 50000000; echo "FLOOD"-DONE');
  await page.keyboard.press('Enter');
  const message = page.getByRole('combobox', { name: 'Message', exact: true });
  const started = Date.now();
  await message.click();
  await page.keyboard.type('typing during the flood');
  await expect(message).toHaveValue('typing during the flood');
  assert.ok(Date.now() - started < 5000, `the composer took ${Date.now() - started} ms to take typing`);
  await expect.poll(() => screen(page), { timeout: 180_000 }).toContain('FLOOD-DONE');
  await message.fill('');
  // Criterion 3: a busy tab asks before closing, and closing ends its shell.
  await page.keyboard.press('Control+j');
  const second = page.locator('.side-panel-content:not([hidden]) .xterm');
  await expect(second).toBeVisible();
  await second.click();
  await expect.poll(() => screen(page)).toContain('$');
  const secondShell = Number(await run(page, 'echo $$'));
  await page.keyboard.type('sleep 1000');
  await page.keyboard.press('Enter');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await page.getByRole('button', { name: 'Close Terminal 2' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Close Terminal 2?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Close terminal' }).click();
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveCount(0);
  assert.ok(await ended(secondShell), 'closing the tab ended its shell');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  // C1: `exit` in a shell closes its tab (no "[Process exited]" left behind).
  await page.keyboard.press('Control+j');
  await expect(page.getByRole('tab', { name: 'Terminal 3' })).toHaveAttribute('aria-selected', 'true');
  const third = page.locator('.side-panel-content:not([hidden]) .xterm');
  await third.click();
  await expect.poll(() => screen(page)).toContain('$');
  const thirdShell = Number(await run(page, 'echo $$'));
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: 'Terminal 3' })).toHaveCount(0);
  assert.ok(await ended(thirdShell), 'exit ended the shell');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  return [shell, child];
}

// E2: terminals on This computer's page, by host ID, in the home folder main resolves (the
// launch's HOME), never a session's folder. Several at once; returns their shells' PIDs, which
// must not outlive Railyard.
async function checkHostTerminals(page, homeFolder) {
  await page.getByRole('region', { name: 'Hosts' }).getByRole('button', { name: /^This computer/u }).click();
  const area = page.getByRole('group', { name: 'Terminals on This computer' });
  await area.getByRole('button', { name: 'New terminal on This computer' }).click();
  await expect(area.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => screen(page)).toContain('$');
  assert.equal((await run(page, 'pwd')).replace(/\n/gu, ''), homeFolder);
  const first = Number(await run(page, 'echo $$'));
  await page.keyboard.press('Control+j');
  await expect(area.getByRole('tab', { name: 'Terminal 2' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => screen(page)).toContain('$');
  assert.equal((await run(page, 'pwd')).replace(/\n/gu, ''), homeFolder);
  const second = Number(await run(page, 'echo $$'));
  assert.ok(first > 1 && second > 1 && first !== second);
  await page.getByRole('button', { name: 'Close Terminal 2' }).click();
  await expect(area.getByRole('tab', { name: 'Terminal 2' })).toHaveCount(0);
  assert.ok(await ended(second), 'closing the tab ended its shell');
  await expect(area.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  return [first];
}

// Side panel T4: a temporary repository (feature branch, bare origin) changed by a Pi turn.
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, ...gitEnv, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
async function makeRepository() {
  const origin = join(root, 'origin.git');
  const work = join(root, 'git-project');
  git(root, 'init', '-q', '--bare', origin);
  git(root, 'clone', '-q', origin, work);
  await writeFile(join(work, 'README.md'), 'A repository for the smoke test.\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'Initial commit');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'remote', 'set-head', 'origin', 'main');
  git(work, 'switch', '-q', '-c', 'feature');
  return { origin, work };
}

async function checkDiff(page, setFolder) {
  const { origin, work } = await makeRepository();
  await page.getByRole('button', { name: /^New Session/u }).click();
  await setFolder(work);
  await page.getByRole('button', { name: 'Choose project folder' }).click();
  const message = page.getByRole('combobox', { name: 'Message', exact: true });
  await message.fill('Change the repository');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: Change the repository (turn 1)')).toBeVisible();
  await page.getByRole('group', { name: 'Side panel' }).getByRole('button', { name: 'Diff' }).click();
  const diff = page.getByRole('tabpanel', { name: 'Diff' });
  const section = (name) => diff.getByRole('region', { name });
  await expect(section(/^Uncommitted/u).getByRole('button', { name: 'fake-pi.txt, added, 1 added, 0 removed' })).toBeVisible();
  // Criterion 1: a change Pi makes shows once its turn settles, with no manual refresh.
  await message.fill('Change it again');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: Change it again (turn 2)')).toBeVisible();
  await expect(section(/^Uncommitted/u).getByRole('button', { name: 'fake-pi.txt, added, 2 added, 0 removed' })).toBeVisible();
  await expect(section(/^Unpushed/u)).toContainText('No unpushed commits.');
  // Criterion 2: commit with a typed message, then publish; Unpushed lists the commit and then empties.
  const text = 'Add the fake Pi file "railyard-commit-secret"\n\n$(not run) stays as typed.';
  await diff.getByRole('button', { name: 'Commit…' }).click();
  await expect(diff.getByRole('button', { name: 'Commit', exact: true })).toBeDisabled();
  await diff.getByRole('textbox', { name: 'Commit message' }).fill(text);
  await diff.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(section(/^Uncommitted/u)).toContainText('No uncommitted changes.');
  await expect(section(/^Unpushed/u).getByRole('list', { name: 'Unpushed commits' })).toContainText('Add the fake Pi file "railyard-commit-secret"');
  await expect(section(/^Unpushed/u).getByRole('button', { name: /^fake-pi\.txt/u })).toBeVisible();
  assert.equal(git(work, 'log', '-1', '--format=%B'), `${text}\n`);
  const publish = section(/^Unpushed/u).getByRole('button', { name: 'Publish feature to origin' });
  await expect(publish).toBeFocused();
  await publish.click();
  await expect(diff.getByText('Pushed to origin/feature.')).toBeVisible();
  await expect(section(/^Unpushed/u)).toContainText('No unpushed commits.');
  await expect(section(/^Unpushed/u).getByRole('button', { name: /^(Push|Publish)/u })).toHaveCount(0);
  await expect(section(/^Branch vs origin\/main/u).getByRole('button', { name: /^fake-pi\.txt/u })).toBeVisible();
  assert.equal(git(origin, 'rev-parse', 'feature'), git(work, 'rev-parse', 'HEAD'));
  assert.equal(git(work, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), 'origin/feature');
  await page.screenshot({ path: join(import.meta.dirname, '..', 'review', `diff-smoke-1280x800-${platform}.png`), caret: 'hide' });

  // Side panel T5: Let AI write it fills the box from a one-off Pi call; the edited text is committed.
  await writeFile(join(work, 'notes.txt'), 'railyard-diff-secret\n');
  await diff.getByRole('button', { name: 'Refresh diff' }).click();
  await expect(section(/^Uncommitted/u).getByRole('button', { name: /^notes\.txt/u })).toBeVisible();
  const startsBefore = (await readFile(argsLog, 'utf8')).trim().split('\n').length;
  await diff.getByRole('button', { name: 'Commit…' }).click();
  await diff.getByRole('button', { name: 'Let AI write it' }).click();
  const box = diff.getByRole('textbox', { name: 'Commit message' });
  await expect(box).toHaveValue('feat: update the project files\n\nWritten by the fake Pi from 1 changed file.');
  const edited = 'feat: add notes railyard-commit-secret\n\nEdited after Pi wrote it.';
  await box.fill(edited);
  await diff.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(section(/^Uncommitted/u)).toContainText('No uncommitted changes.');
  assert.equal(git(work, 'log', '-1', '--format=%B'), `${edited}\n`);
  const piRuns = (await readFile(argsLog, 'utf8')).trim().split('\n').slice(startsBefore).map((line) => JSON.parse(line)).filter((entry) => Array.isArray(entry.args));
  assert.equal(piRuns.length, 1, 'one Pi call wrote the message');
  for (const flag of ['--no-session', '--no-tools', '--no-context-files']) assert.ok(piRuns[0].args.includes(flag), `the call used ${flag}`);
  assert.ok(!JSON.stringify(piRuns[0].args).includes('railyard-diff-secret'), 'the diff is not in argv');
  await assert.rejects(stat(join(home, '.pi', 'agent', 'sessions')), 'no Pi session file was written');
}

// The session list's rows (not the Archive buttons beside them, nor the Archived section).
const sessionRows = (page) => page.getByRole('navigation', { name: 'Local sessions' }).locator('.local-session-list .session-row');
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
  // F1: Pi is signed in, so the composer shows no credential chip.
  await expect(page.getByLabel('Model')).toBeEnabled();
  await expect(page.locator('.credential-status')).toHaveCount(0);
  // F2: Pi here is ready, so the sidebar has no footer; This computer's row shows its Pi.
  await expect(page.locator('.sidebar-warning')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Hosts' }).getByRole('button', { name: /^This computer/u }).locator('.host-pi')).toHaveText('Pi 1.9.1');

  const bridgeKeys = await page.evaluate(() => Object.keys(window.railyard ?? {}).sort());
  assert.deepEqual(bridgeKeys, ['archiveSession', 'checkAuth', 'chooseProject', 'git', 'hosts', 'inspect', 'listCommands', 'listSessions', 'loadSession', 'onEvent', 'openSession', 'projectFromSession', 'prompt', 'renameSession', 'runCommand', 'startSession', 'stopSession', 'terminals', 'thinkingLevels', 'unarchiveSession']);
  assert.deepEqual(await page.evaluate(() => Object.keys(window.railyard.terminals).sort()), ['ack', 'attach', 'attachHome', 'busy', 'close', 'input', 'list', 'listHome', 'onEvent', 'open', 'openHome', 'resize']);
  assert.deepEqual(await page.evaluate(() => Object.keys(window.railyard.git).sort()), ['branches', 'cancelCommitMessage', 'commit', 'commitMessage', 'diff', 'push', 'status']);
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
  const message = page.getByRole('combobox', { name: 'Message', exact: true });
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

  // H0: a turn Pi fails with its own error shows that error under the turn and in the banner.
  // Wait for the reply above to settle, so this message is sent rather than queued.
  await expect(page.locator('.turn').last().locator('.activity')).toContainText('Completed');
  await message.fill('simulate provider error');
  await page.keyboard.press('Enter');
  await expect(page.locator('.turn').last().locator('.turn-error')).toHaveText(`Pi reported: ${azureError}`);
  await expect(page.locator('.local-banner')).toHaveText(`Pi could not finish this response: ${azureError}`);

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

  // D: ⌘/Ctrl+N three times gives one draft, at the top, with Discard draft and no Archive. It is
  // never saved, and a relaunch shows no draft.
  for (let press = 0; press < 3; press++) await page.keyboard.press('ControlOrMeta+n');
  await expect(sessionRows(page)).toHaveText(['New session', 'Write in the other project', 'Write the first fixture']);
  await expect(page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: 'Discard draft' })).toHaveCount(1);
  await expect(message).toBeFocused();
  await page.keyboard.type('railyard-unsent-draft');
  await expect(message).toHaveValue('railyard-unsent-draft');
  assert.deepEqual((await readIndex()).map((entry) => entry.title).sort(), ['Write in the other project', 'Write the first fixture'], 'the draft is not in the cache');

  // Nothing in the page can take the window off Railyard's page, or open another window. Each
  // attempt gets a second to land; then the window is still on the app page, the unsent draft is
  // still there (no reload), and the bridge still answers.
  const navigations = {
    'link to about:blank': () => Object.assign(document.createElement('a'), { href: 'about:blank' }).click(),
    'link to a website': () => Object.assign(document.createElement('a'), { href: 'https://example.com/' }).click(),
    'link to another app path': () => Object.assign(document.createElement('a'), { href: 'railyard://workspace/assets/' }).click(),
    'link with target _blank': () => Object.assign(document.createElement('a'), { href: 'https://example.com/', target: '_blank' }).click(),
    'location.assign': () => location.assign('about:blank'),
    'location.reload': () => location.reload(),
    'form submit': () => {
      const form = Object.assign(document.createElement('form'), { action: 'https://example.com/', method: 'get' });
      document.body.append(form);
      form.submit();
      form.remove();
    },
    'window.open': () => {
      if (window.open('about:blank') !== null) throw new Error('window.open returned a window');
    },
    'meta refresh': () => {
      const holder = document.createElement('div');
      holder.innerHTML = '<meta http-equiv="refresh" content="0;url=about:blank">';
      document.body.append(holder);
      setTimeout(() => holder.remove(), 1500);
    },
    'location.hash': () => { location.hash = 'elsewhere'; },
    'history.pushState': () => history.pushState(null, '', '/elsewhere'),
  };
  for (const [vector, attempt] of Object.entries(navigations)) {
    await page.evaluate(`(${attempt})()`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getURL()), 'railyard://workspace/', `${vector}: the window stays on the app page`);
    assert.equal(app.windows().length, 1, `${vector}: no other window`);
    // inputValue, not expect(): Playwright's expect waits for the navigation it saw requested.
    assert.equal(await message.inputValue(), 'railyard-unsent-draft', `${vector}: the page did not reload`);
    assert.ok(Array.isArray(await page.evaluate(() => window.railyard.listSessions())), `${vector}: the bridge still answers`);
  }

  // Saved sessions, criterion 1: quit, relaunch, and the conversation is in the sidebar.
  const savedIndex = await readIndex();
  const first = savedIndex.find((entry) => entry.title === 'Write the first fixture');
  assert.ok(first, 'the first session is in the cache');
  assert.equal(first.state, 'idle');
  assert.equal(first.cwd, await realpath(firstProject));
  assert.equal(savedIndex.find((entry) => entry.title === 'Write in the other project')?.state, 'failed');

  await quit();

  let relaunched = await launch(10_000);
  await expect(sessionRows(relaunched)).toHaveText(['Write in the other project', 'Write the first fixture']);
  await expect(sessionRows(relaunched).first()).toHaveAttribute('aria-current', 'page');
  await expect(relaunched.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: 'Discard draft' })).toHaveCount(0);
  for (const file of await filesUnder(profile)) {
    assert.ok(!(await readFile(file).catch(() => Buffer.alloc(0))).includes('railyard-unsent-draft'), `${file} holds no draft text`);
  }
  // H0: after a relaunch, the failed turn shows Pi's error from the cache, and so does the banner.
  await sessionRows(relaunched).filter({ hasText: 'Write in the other project' }).click();
  await expect(relaunched.locator('.turn').last().locator('.turn-error')).toHaveText(`Pi reported: ${azureError}`);
  await expect(relaunched.locator('.local-banner')).toHaveText(`Pi could not finish this response: ${azureError}`);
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
  const relaunchMessage = relaunched.getByRole('combobox', { name: 'Message', exact: true });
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
  // D: an old cached entry with no turns (written by an older Railyard) is not listed, and goes
  // from the index. Its transcript file is left where it is.
  index.sessions.push({
    id: 'old-empty-entry', host: { kind: 'local' }, title: 'Old entry with no turns', cwd: await realpath(secondProject), modelId: 'test/test-model', effort: 'low',
    createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2030-01-01T00:00:00.000Z', state: 'idle',
  });
  const emptyTranscript = join(cache, 'old-empty-entry.json');
  await writeFile(emptyTranscript, JSON.stringify({ version: 1, turns: [] }));
  await writeFile(join(cache, 'index.json'), JSON.stringify(index));

  relaunched = await launch(500);
  await expect(sessionRows(relaunched).filter({ hasText: 'Old entry with no turns' })).toHaveCount(0);
  assert.equal((await readIndex()).some((entry) => entry.id === 'old-empty-entry'), false, 'the empty entry left the index');
  assert.equal(await readFile(emptyTranscript, 'utf8'), JSON.stringify({ version: 1, turns: [] }), 'its transcript file is untouched');
  const interruptedRow = sessionRows(relaunched).filter({ hasText: 'Write the first fixture' });
  await expect(interruptedRow.getByRole('img', { name: 'Interrupted' })).toBeVisible();
  await expect(sessionRows(relaunched).filter({ hasText: 'Saved session 3 with' }).getByRole('img', { name: 'Failed' })).toBeVisible();
  await expect(sessionRows(relaunched)).toHaveCount(22);
  await expect(sessionRows(relaunched).nth(0)).toHaveText('Write the first fixture', { useInnerText: true });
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
    const status = document.querySelector('.session-nav').getBoundingClientRect();
    return { scrollWidth: document.documentElement.scrollWidth, navScrolls: nav.scrollHeight > nav.clientHeight, statusBottom: status.bottom };
  });
  assert.equal(layout.scrollWidth, 850);
  assert.equal(layout.navScrolls, true, 'the long list scrolls inside the sidebar');
  assert.ok(layout.statusBottom <= 560);
  await expect(relaunched.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
  await expect(interruptedNotice).toBeInViewport();
  await relaunched.screenshot({ path: join(import.meta.dirname, '..', 'review', `saved-sessions-850x560-${platform}.png`), caret: 'hide' });

  // The notice clears when the next message is sent.
  const finalMessage = relaunched.getByRole('combobox', { name: 'Message', exact: true });
  await finalMessage.fill('Continue after the interruption');
  await relaunched.keyboard.press('Enter');
  await expect(interruptedNotice).toHaveCount(0);
  await expect(relaunched.getByText('Fake Pi completed: Continue after the interruption (turn 1)')).toBeVisible();
  await expect(interruptedRow.getByRole('img', { name: 'Interrupted' })).toHaveCount(0);

  // Local terminals (side panel T2), in the saved session's folder.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
  await expect.poll(() => relaunched.evaluate(() => [innerWidth, innerHeight])).toEqual([1280, 800]);
  const shells = await checkTerminals(relaunched, await realpath(firstProject));
  await checkDiff(relaunched, (folder) => app.evaluate(({ dialog }, selectedFolder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedFolder] });
  }, folder));
  shells.push(...await checkHostTerminals(relaunched, await realpath(home)));
  await quit();
  // Criterion 4: quitting ends every shell and everything started in them.
  for (const pid of shells) assert.ok(await ended(pid), `process ${pid} ended when Railyard quit`);
  // Criterion 6: nothing typed or shown in a terminal is in Railyard's files.
  for (const file of await filesUnder(profile)) {
    const content = await readFile(file).catch(() => Buffer.alloc(0));
    assert.ok(!content.includes('railyard-terminal-secret'), `${file} holds no terminal data`);
    assert.ok(!content.includes('railyard-commit-secret'), `${file} holds no commit message`);
    assert.ok(!content.includes('Written by the fake Pi') && !content.includes('railyard-diff-secret'), `${file} holds no AI message or diff`);
  }
  // H0: Pi's error was never written to the console.
  assert.ok(!consoleOutput.includes('Azure OpenAI base URL'), 'Pi\'s error is not in the console output');

  // A1: archive and unarchive. Fake Pi keeps a stand-in for Pi's session file under the
  // temporary HOME (never the real ~/.pi).
  const sha = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
  const piSessionFile = (id) => join(home, '.pi', 'agent', 'sessions', 'railyard-fake', `${id}.jsonl`);
  const nav = (page) => page.getByRole('navigation', { name: 'Local sessions' });
  const archivedToggle = (page) => nav(page).getByRole('button', { name: /^Archived \(\d+\)$/u });
  const entryFor = async (id) => (await readIndex()).find((entry) => entry.id === id);
  let archivePage = await launch(1500, { RAILYARD_FAKE_SESSION_FILES: '1' });
  const other = (await readIndex()).find((entry) => entry.title === 'Write in the other project');
  await sessionRows(archivePage).filter({ hasText: 'Write in the other project' }).click();
  let archiveMessage = archivePage.getByRole('combobox', { name: 'Message', exact: true });
  await archiveMessage.fill('Before archiving');
  await archivePage.keyboard.press('Enter');
  await expect(archivePage.locator('.turn', { hasText: 'Before archiving' }).locator('.activity')).toContainText('Completed', { timeout: 20_000 });
  const otherFiles = [piSessionFile(other.id), join(cache, `${other.id}.json`)];
  const hashes = async () => Promise.all(otherFiles.map(sha));
  await expect.poll(async () => (await readFile(otherFiles[0], 'utf8')).includes('Before archiving')).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const beforeArchive = await hashes();
  const otherUpdatedAt = (await entryFor(other.id)).updatedAt;
  // Criterion 1 and 2: the row's Archive button. Only archivedAt changes; nothing is deleted.
  await sessionRows(archivePage).filter({ hasText: 'Write in the other project' }).hover();
  await nav(archivePage).getByRole('button', { name: 'Archive Write in the other project', exact: true }).click();
  await expect(archivedToggle(archivePage)).toHaveText('Archived (1)');
  await expect(sessionRows(archivePage).filter({ hasText: 'Write in the other project' })).toHaveCount(0);
  await expect(archivePage.getByRole('status').filter({ hasText: 'Archived “Write in the other project”' })).toBeVisible();
  assert.ok((await entryFor(other.id)).archivedAt, 'archivedAt is in the session cache');
  assert.equal((await entryFor(other.id)).updatedAt, otherUpdatedAt);
  assert.deepEqual(await hashes(), beforeArchive, 'Pi\'s session file and the cached transcript are unchanged by archiving');

  // Criterion 3 and 7: a working session with a busy terminal. One confirmation; Cancel changes nothing.
  await sessionRows(archivePage).filter({ hasText: 'Write the first fixture' }).click();
  await archivePage.getByRole('group', { name: 'Side panel' }).getByRole('button', { name: 'Terminal' }).click();
  const archiveTerm = archivePage.locator('.side-panel-content:not([hidden]) .xterm');
  await expect(archiveTerm).toBeVisible();
  await archiveTerm.click();
  await expect.poll(() => screen(archivePage)).toContain('$');
  const archiveShell = Number(await run(archivePage, 'echo $$'));
  await archivePage.keyboard.type('sleep 1000');
  await archivePage.keyboard.press('Enter');
  await new Promise((resolve) => setTimeout(resolve, 300));
  archiveMessage = archivePage.getByRole('combobox', { name: 'Message', exact: true });
  await archiveMessage.fill('Working when archived');
  await archivePage.keyboard.press('Enter');
  await expect(archivePage.locator('.turn', { hasText: 'Working when archived' }).locator('.response p')).toHaveText(/^Fake Pi/u, { timeout: 15_000 });
  const stopAndArchive = archivePage.locator('.session-header').getByRole('button', { name: 'Stop and archive' });
  await stopAndArchive.click();
  const confirmArchive = archivePage.getByRole('alertdialog', { name: 'Stop Pi and archive “Write the first fixture”?' });
  await expect(confirmArchive).toContainText('Pi is still working on this session.');
  await expect(confirmArchive).toContainText('A program is still running in one of its terminals.');
  await confirmArchive.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirmArchive).toHaveCount(0);
  await expect(archivePage.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await expect(archivePage.getByRole('tab', { name: 'Terminal 1' })).toBeVisible();
  assert.equal((await entryFor(first.id)).archivedAt, undefined, 'Cancel archives nothing');
  assert.equal((await entryFor(first.id)).state, 'working', 'Cancel stops nothing');
  await stopAndArchive.click();
  await confirmArchive.getByRole('button', { name: 'Stop and archive' }).click();
  await expect(archivedToggle(archivePage)).toHaveText('Archived (2)');
  await expect.poll(async () => (await entryFor(first.id)).state).toBe('stopped');
  assert.ok((await entryFor(first.id)).archivedAt);
  assert.ok(await ended(archiveShell), 'archiving closed the session\'s terminal and ended its shell');
  assert.deepEqual(await hashes(), beforeArchive);
  await quit();

  // Criterion 1: both are still archived after a relaunch, in the collapsed section.
  archivePage = await launch(500, { RAILYARD_FAKE_SESSION_FILES: '1' });
  await expect(archivedToggle(archivePage)).toHaveText('Archived (2)');
  await expect(archivedToggle(archivePage)).toHaveAttribute('aria-expanded', 'false');
  await expect(sessionRows(archivePage).filter({ hasText: /Write the first fixture|Write in the other project/u })).toHaveCount(0);
  assert.deepEqual(await hashes(), beforeArchive, 'unchanged after a relaunch');
  await archivedToggle(archivePage).click();
  const archivedList = archivePage.getByRole('list', { name: 'Archived sessions' });
  await expect(archivedList.locator('.session-row')).toHaveText(['Write the first fixture', 'Write in the other project']);
  // The read-only transcript of an archived session, with Unarchive.
  await archivedList.locator('.session-row', { hasText: 'Write in the other project' }).click();
  await expect(archivePage.getByText('Fake Pi completed: Before archiving (turn 1)')).toBeVisible();
  await expect(archivePage.getByText('This session is archived.', { exact: false })).toBeVisible();
  await expect(archivePage.locator('.session-header').getByRole('button', { name: 'Unarchive' })).toBeVisible();
  // Unarchive from the row button: back in the list, at its place by last activity.
  await archivedList.locator('.session-item', { hasText: 'Write the first fixture' }).hover();
  await nav(archivePage).getByRole('button', { name: 'Unarchive Write the first fixture', exact: true }).click();
  await expect(sessionRows(archivePage).filter({ hasText: 'Write the first fixture' })).toHaveCount(1);
  assert.equal((await entryFor(first.id)).archivedAt, undefined);
  await expect(archivedToggle(archivePage)).toHaveText('Archived (1)');
  // Criterion 5: sending to the archived session unarchives it and runs the message.
  assert.deepEqual(await hashes(), beforeArchive, 'opening an archived session changes nothing');
  archiveMessage = archivePage.getByRole('combobox', { name: 'Message', exact: true });
  await archiveMessage.fill('After unarchiving');
  await archivePage.keyboard.press('Enter');
  await expect(archivePage.locator('.turn', { hasText: 'After unarchiving' }).locator('.activity')).toContainText('Completed', { timeout: 20_000 });
  await expect(archivedToggle(archivePage)).toHaveCount(0);
  await expect(sessionRows(archivePage).filter({ hasText: 'Write in the other project' })).toHaveAttribute('aria-current', 'page');
  assert.equal((await entryFor(other.id)).archivedAt, undefined);
  assert.ok((await readFile(otherFiles[0], 'utf8')).includes('After unarchiving'), 'the same Pi session continued');
  const titles = await sessionRows(archivePage).allInnerTexts();
  const expectedOrder = (await readIndex()).filter((entry) => titles.includes(entry.title) && entry.title !== 'New session' && entry.id !== other.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((entry) => entry.title);
  assert.deepEqual(titles.filter((title) => title !== 'New session' && title !== 'Write in the other project'), expectedOrder, 'the unarchived session is back at its place by last activity');

  // J: rename by hand, keyboard only. The header title of the shown session (its Pi runs: Pi
  // gets the name now), and another session's row with F2 (its Pi is stopped: Pi gets the name
  // when it next starts). Both survive a relaunch, and a new message keeps the name.
  const piNames = async (id) => (await readFile(piSessionFile(id), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    .filter((entry) => entry.type === 'session_info').map((entry) => entry.name);
  const titleButton = (page) => page.locator('.session-header h1 .session-title');
  const nameField = (page) => page.getByRole('textbox', { name: 'Session name' });
  await titleButton(archivePage).focus();
  await archivePage.keyboard.press('Enter');
  await expect(nameField(archivePage)).toBeFocused();
  await archivePage.keyboard.type('Renamed in the header');
  await archivePage.keyboard.press('Escape');
  await expect(archivePage.getByRole('heading', { level: 1 })).toHaveText('Write in the other project');
  await expect(titleButton(archivePage)).toBeFocused();
  await archivePage.keyboard.press('Enter');
  await archivePage.keyboard.type('Renamed in the header');
  await archivePage.keyboard.press('Enter');
  await expect(archivePage.getByRole('heading', { level: 1 })).toHaveText('Renamed in the header');
  await expect.poll(async () => (await entryFor(other.id)).title).toBe('Renamed in the header');
  assert.equal((await entryFor(other.id)).titleSource, 'manual');
  await expect.poll(async () => (await piNames(other.id)).at(-1)).toBe('Renamed in the header');
  await sessionRows(archivePage).filter({ hasText: 'Write the first fixture' }).focus();
  await archivePage.keyboard.press('F2');
  await expect(nameField(archivePage)).toBeFocused();
  await archivePage.keyboard.press('Delete');
  await archivePage.keyboard.press('Enter');
  await expect(sessionRows(archivePage).filter({ hasText: 'Write the first fixture' })).toBeFocused();
  await archivePage.keyboard.press('F2');
  await archivePage.keyboard.type('Renamed in the row');
  await archivePage.keyboard.press('Enter');
  await expect.poll(async () => (await entryFor(first.id)).title).toBe('Renamed in the row');
  const firstNames = await piNames(first.id);
  assert.ok(!firstNames.includes('Renamed in the row'), 'Pi is not running for it: the name waits for its next start');
  await quit();

  // K2 uses a second model and logs Pi's RPC requests (their type and settings, never text).
  const twoModels = JSON.stringify([{ id: 'test-model', name: 'Test Model', provider: 'test' }, { id: 'other-model', name: 'Other Model', provider: 'test' }]);
  // K3: a prompt template in Pi's agent folder (this temporary HOME's), which the session's Pi loads.
  await mkdir(join(home, '.pi', 'agent', 'prompts'), { recursive: true });
  await writeFile(join(home, '.pi', 'agent', 'prompts', 'fixture-review.md'), '---\ndescription: Review the fixture\n---\nReview $@\n');
  const renamedPage = await launch(500, { RAILYARD_FAKE_SESSION_FILES: '1', RAILYARD_FAKE_MODELS: twoModels, RAILYARD_FAKE_LOG_REQUESTS: '1' });
  await expect(sessionRows(renamedPage).filter({ hasText: /^Renamed in the (header|row)$/u })).toHaveCount(2);
  await sessionRows(renamedPage).filter({ hasText: 'Renamed in the row' }).focus();
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.getByRole('heading', { level: 1 })).toHaveText('Renamed in the row');
  await renamedPage.getByRole('combobox', { name: 'Message', exact: true }).focus();
  await renamedPage.keyboard.type('After renaming');
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.locator('.turn', { hasText: 'After renaming' }).locator('.activity')).toContainText('Completed', { timeout: 20_000 });
  await expect(renamedPage.getByRole('heading', { level: 1 })).toHaveText('Renamed in the row');
  assert.equal((await entryFor(first.id)).title, 'Renamed in the row');
  assert.deepEqual(await piNames(first.id), [...firstNames, 'Renamed in the row'], 'Pi got the name when it started again, once');

  // K2: the app's slash commands, keyboard only, in the session whose Pi now runs. "/" lists
  // them; /model and /thinking change the pickers and Pi; /compact goes to Pi's compact;
  // /name renames; /export saves where main's save dialog says. None reaches Pi as a message.
  const requestsBefore = (await readFile(argsLog, 'utf8')).trim().split('\n').length;
  const slashMessage = renamedPage.getByRole('combobox', { name: 'Message', exact: true });
  const commandList = renamedPage.getByRole('listbox', { name: 'Commands' });
  await expect(slashMessage).toBeFocused();
  await renamedPage.keyboard.type('/');
  await expect(commandList).toBeVisible();
  await expect(commandList.getByRole('option').first()).toContainText('/compact');
  await renamedPage.keyboard.type('mod');
  await renamedPage.keyboard.press('Tab');
  await expect(slashMessage).toHaveValue('/model ');
  await renamedPage.keyboard.type('test/oth');
  await renamedPage.keyboard.press('Tab');
  await expect(slashMessage).toHaveValue('/model test/other-model');
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.getByLabel('Model')).toHaveValue('test/other-model');
  await renamedPage.keyboard.type('/thinking high');
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.getByLabel('Effort')).toHaveValue('high');
  await renamedPage.keyboard.type('/compact keep the fixtures');
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.locator('.local-banner')).toContainText('Pi compacted the conversation');
  await renamedPage.keyboard.type('/name Named with a slash');
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.getByRole('heading', { level: 1 })).toHaveText('Named with a slash');
  await expect.poll(async () => (await entryFor(first.id)).title).toBe('Named with a slash');
  const exportFile = join(root, 'exported.html');
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, exportFile);
  await renamedPage.keyboard.type('/export');
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.locator('.local-banner')).toContainText(`Saved this session to ${exportFile}`);
  assert.match(await readFile(exportFile, 'utf8'), /Pi session/u);
  // The session's Pi only (the model catalog's Pi is asked for each model's thinking levels).
  const logged = (await readFile(argsLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const workerPids = new Set(logged.filter((entry) => entry.args?.includes('--session-id')).map((entry) => entry.pid));
  const slashRequests = logged.slice(requestsBefore).filter((entry) => entry.request && workerPids.has(entry.pid)).map((entry) => entry.request);
  assert.deepEqual(slashRequests.filter(({ type }) => ['set_model', 'set_thinking_level', 'compact', 'export_html', 'prompt'].includes(type)), [
    { type: 'set_model', provider: 'test', modelId: 'other-model' }, { type: 'set_thinking_level', level: 'high' }, { type: 'compact', instructions: true },
    { type: 'export_html', outputPath: exportFile },
  ], 'each command went to its own Pi request, and none as a prompt');
  assert.doesNotMatch(await readFile(join(firstProject, 'fake-pi.txt'), 'utf8'), /\/(model|thinking|compact|name|export)/u, 'no slash command reached Pi as a message');

  // K3: Pi's own prompt template is offered from the session's Pi, and runs as a message.
  await renamedPage.keyboard.type('/fixture');
  await expect(commandList.getByRole('option', { name: /\/fixture-review/u })).toContainText('Review the fixture');
  await renamedPage.keyboard.press('Tab');
  await expect(slashMessage).toHaveValue('/fixture-review ');
  await renamedPage.keyboard.type('the header');
  await renamedPage.keyboard.press('Enter');
  await expect(renamedPage.locator('.turn', { hasText: '/fixture-review the header' }).locator('.activity')).toContainText('Completed', { timeout: 20_000 });
  const templateRequests = (await readFile(argsLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.request?.type === 'prompt' && entry.request.slash);
  assert.deepEqual(templateRequests.map((entry) => entry.request.slash), ['fixture-review'], 'the template went to Pi as a prompt');
  await quit();
  console.log(`Packaged Railyard passed on ${platform}: fake Pi sessions, separate workspaces, credential status, bundled assets, renderer isolation, 1280×800 / 850×560, saved sessions across relaunches (restore, resume, interrupted, long list at 850×560), local terminals (node-pty loads; folder, shell, resize, vi, colors, Ctrl-C, a 50 MB flood, busy close, exit closes the tab, no shell left after quit), terminals on This computer's page (E2: by host ID in the home folder, two at once, none left after quit), the Diff tab (a Pi change shows after its turn settles; commit, publish, branch vs origin/main; Let AI write it, edit, commit), and Pi's own error for a failed turn (under the turn and in the banner, also after a relaunch, never in the console), drafts (D: one draft for three ⌘/Ctrl+N, never saved, none after a relaunch; an old cached entry with no turns is not listed), and archiving (A1: row button, Stop and archive with one confirmation and Cancel, terminals closed, still archived after a relaunch, unarchive, sending unarchives; Pi's session file and the cached transcript unchanged), and renaming by hand (J: header and row with the keyboard, Esc and an empty name keep the old one, Pi's session file gets the name now or when Pi next starts, the name survives a relaunch and a new message), and slash commands (K1/K2: "/" lists them; /model and /thinking change the pickers and Pi, /compact goes to Pi's compact, /name renames, /export saves through main's dialog, none as a message; K3: Pi's own prompt template is offered and runs as a message).`);
} finally {
  try { await app?.close(); } finally { await rm(root, { recursive: true, force: true }); }
}
