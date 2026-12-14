// Packaged-app smoke test for remote hosts, with the fake ssh first on PATH and the fake Pi
// on the "remote" host (a temporary home folder). Covers R6 criteria 1 to 5, R7, S4
// (copying a Pi setup) criteria 1 to 5, and the side panel on a host (T6).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const platform = process.platform;
if (!['darwin', 'linux'].includes(platform)) throw new Error(`Unsupported smoke-test platform: ${platform}`);
const repo = join(import.meta.dirname, '..');
const { productName } = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
const packaged = join(repo, 'out', `${productName}-${platform}-${process.arch}`);
const executablePath = platform === 'darwin' ? join(packaged, `${productName}.app`, 'Contents', 'MacOS', productName) : join(packaged, productName);
await access(executablePath);
// realpath: macOS's /var is a link to /private/var, and the relay reports resolved paths.
const root = await realpath(await mkdtemp(join(tmpdir(), 'railyard-remote-app-')));
const profile = join(root, 'profile');
const bin = join(root, 'bin');
const localPi = join(root, 'pi');
await Promise.all([mkdir(profile), mkdir(bin)]);
await copyFile(join(repo, 'tests', 'fake-ssh.cjs'), join(bin, 'ssh'));
await chmod(join(bin, 'ssh'), 0o755);
// H4: the same script answers as ssh-keyscan with the fake hosts' keys.
await copyFile(join(repo, 'tests', 'fake-ssh.cjs'), join(bin, 'ssh-keyscan'));
await chmod(join(bin, 'ssh-keyscan'), 0o755);
// H5: and as ssh-copy-id and ssh-add; ssh -G names keys/id_ed25519 as this computer's key.
for (const program of ['ssh-copy-id', 'ssh-add']) {
  await copyFile(join(repo, 'tests', 'fake-ssh.cjs'), join(bin, program));
  await chmod(join(bin, program), 0o755);
}
await mkdir(join(root, 'keys'));
await writeFile(join(root, 'keys', 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake me@here\n');
await copyFile(join(repo, 'tests', 'fake-pi.cjs'), localPi);
await chmod(localPi, 0o755);
const hostHome = join(root, 'hosts', 'remote-one', 'home');
const relayDir = join(hostHome, '.railyard', 'relay');
const sshLog = join(root, 'ssh-args.log');
// This computer's Pi agent folder for every launch, so the real ~/.pi is never read.
const localAgent = join(root, 'local-agent');
let app;
// T6.6: a second Railyard instance, with its own profile, at the same time as `app`.
let appB;
// H0: fake Pi's provider error for 'simulate provider error', which must never reach the console.
const azureError = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';
let consoleOutput = '';
// H2: a stand-in for nodejs.org/dist, so a host without Node.js gets a tiny fixture "Node.js".
const { makeNodeDist, makePiDist, withoutProviderEnv } = createRequire(import.meta.url)('../tests/ssh-helpers.cjs');
const nodeDist = makeNodeDist(join(root, 'node-dist'));
// H3: a stand-in for Pi's release, so a host without Pi gets a tiny fixture "Pi" from npm ci, offline.
const piDist = makePiDist(join(root, 'pi-dist'));

const baseEnv = {
  // Never this machine's own provider keys: a Pi setup copy would read them.
  ...withoutProviderEnv(process.env),
  PATH: `${bin}:${process.env.PATH}`,
  RAILYARD_PI_PATH: localPi,
  RAILYARD_FAKE_SSH_ROOT: root,
  RAILYARD_FAKE_SSH_PI: join(repo, 'tests', 'fake-pi.cjs'),
  // The relay daemon keeps the environment of the connection that started it.
  RAILYARD_FAKE_DELAY_MS: '3000',
  RAILYARD_FAKE_CHUNKS: '6',
  RAILYARD_RECONNECT_BASE_MS: '200',
  RAILYARD_RECONNECT_MAX_MS: '1000',
  RAILYARD_HOST_IDLE_MS: '1500',
  PI_CODING_AGENT_DIR: localAgent,
  RAILYARD_TEST_NODE_DIST: nodeDist,
  RAILYARD_TEST_PI_DIST: piDist,
};

async function launch(extraEnv = {}) {
  app = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], env: { ...baseEnv, ...extraEnv } });
  app.process().stdout?.on('data', (chunk) => { consoleOutput += chunk; });
  app.process().stderr?.on('data', (chunk) => { consoleOutput += chunk; });
  const page = await app.firstWindow();
  page.on('console', (entry) => { consoleOutput += `${entry.text()}\n`; });
  page.on('pageerror', (error) => console.error(error));
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  return page;
}

async function quit() {
  const exited = new Promise((resolve) => app.process().once('exit', resolve));
  await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
  await exited;
  app = undefined;
}

const sshCalls = async () => { try { return (await readFile(sshLog, 'utf8')).trim().split('\n').filter(Boolean).length; } catch { return 0; } };
const relayEvents = async (sessionId) => (await readFile(join(relayDir, 'sessions', sessionId, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
// The ssh processes Railyard started, by process ID. pgrep -f matches the whole command line on
// both procps (Linux) and macOS; macOS has no -a, and procps' -l prints only the name ("node"
// for the fake ssh script).
const sshChildren = (pid) => { try { return execFileSync('pgrep', ['-f', '-P', String(pid), 'ssh'], { encoding: 'utf8' }).split('\n').filter((line) => line.trim()); } catch { return []; } };
// The session list's rows (not the Archive buttons beside them, nor the Archived section).
const rows = (page) => page.getByRole('navigation', { name: 'Local sessions' }).locator('.local-session-list .session-row');
// A1: the Archived section's toggle, and hashes of files archiving must leave alone.
const archivedToggle = (page) => page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: /^Archived \(\d+\)$/u });
const sha = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// The visible terminal's screen, one line per row.
const screen = (page) => page.locator('.side-panel-content:not([hidden]) .xterm-rows').evaluate((element) => [...element.children].map((row) => row.textContent.replace(/\u00a0/gu, ' ').trimEnd()).join('\n'));
let commandCount = 0;
async function run(page, command, timeout = 20_000) {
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
const lastTick = async (page) => Math.max(0, ...[...(await screen(page)).matchAll(/tick-(\d+)/gu)].map((match) => Number(match[1])));
async function filesUnder(dir) {
  const { readdir } = await import('node:fs/promises');
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}
const hostRow = (page) => page.getByRole('region', { name: 'Hosts' }).getByRole('button', { name: /Remote one/u });
// E: a host's row opens its page in place of the chat; a session's row goes back to the chat.
const hostPage = (page) => page.locator('.host-page');

try {
  // Criterion 1: add a host, start a remote session in a remote folder, send, get a streamed reply.
  let page = await launch();
  assert.equal(await sshCalls(), 0, 'no ssh at launch');
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@remote-one');
  await page.getByLabel('Host label').fill('Remote one');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  // F2: the host's row shows the host's Pi.
  await expect(hostRow(page).locator('.host-pi')).toHaveText(/^Pi \d+\.\d+\.\d+$/u);
  assert.ok((await stat(join(relayDir, 'current'))).isDirectory(), 'the relay was installed');
  await mkdir(join(hostHome, 'work', 'nested'), { recursive: true });

  await page.getByLabel('Host', { exact: true }).selectOption({ label: 'Remote one' });
  await expect(page.getByRole('heading', { name: 'Choose a folder on Remote one' })).toBeVisible();
  await page.getByRole('button', { name: 'Choose remote folder' }).click();
  const chooser = page.getByRole('dialog', { name: 'Choose a folder on Remote one' });
  await expect(chooser.getByRole('textbox', { name: 'Remote folder path' })).toHaveValue(hostHome);
  await chooser.getByRole('button', { name: 'work' }).click();
  await expect(chooser.getByRole('button', { name: 'nested' })).toBeVisible();
  await chooser.getByRole('button', { name: 'Use this folder' }).click();
  await expect(page.locator('.local-folder')).toContainText('work');
  await expect(page.getByText('Pi is ready to work in', { exact: false })).toContainText('Remote one');
  await expect(page.getByLabel('Model')).toBeEnabled({ timeout: 20_000 });
  await expect(page.locator('.credential-status')).toHaveCount(0);

  const message = page.getByRole('combobox', { name: 'Message', exact: true });
  await message.fill('Hello from Railyard');
  await page.keyboard.press('Enter');
  const turnFor = (prompt) => page.locator('.turn', { hasText: prompt });
  const firstReply = turnFor('Hello from Railyard').locator('.response p');
  await expect(firstReply).toHaveText(/^Fake Pi/u);
  const partial = await firstReply.textContent();
  assert.ok(partial.length < 'Fake Pi completed: Hello from Railyard (turn 1)'.length, `the reply streams in pieces (first seen: ${partial})`);
  await expect(page.getByText('Fake Pi completed: Hello from Railyard (turn 1)')).toBeVisible({ timeout: 15_000 });
  await expect(turnFor('Hello from Railyard').locator('.activity')).toContainText('Completed');
  assert.equal(await readFile(join(hostHome, 'work', 'fake-pi.txt'), 'utf8'), 'Hello from Railyard\n', 'Pi ran in the remote folder');
  const remoteRow = rows(page).filter({ hasText: 'Hello from Railyard' });
  await expect(remoteRow.locator('.session-host')).toHaveText('Remote one');
  const index = JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions;
  const saved = index.find((entry) => entry.title === 'Hello from Railyard');
  assert.equal(saved.host.kind, 'ssh');
  assert.equal(saved.cwd, join(hostHome, 'work'));
  const sessionId = saved.id;
  await page.screenshot({ path: join(repo, 'review', `remote-hosts-1280x800-${platform}.png`), caret: 'hide' });

  // K2: the app's slash commands for a remote session go through its host's relay: /compact
  // runs Pi's compact there, /export writes a new file in the session's folder on the host.
  await message.focus();
  await page.keyboard.type('/compact');
  await page.keyboard.press('Enter');
  await expect(page.locator('.local-banner')).toContainText('Pi compacted the conversation');
  await page.keyboard.type('/export');
  await page.keyboard.press('Enter');
  await expect(page.locator('.local-banner')).toContainText(`Saved this session to ${join(hostHome, 'work')}/pi-session-`);
  await expect(page.locator('.local-banner')).toContainText('on Remote one');
  const exports = (await readdir(join(hostHome, 'work'))).filter((name) => /^pi-session-.*\.html$/u.test(name));
  assert.equal(exports.length, 1, 'the export is in the session folder on the host');
  await rm(join(hostHome, 'work', exports[0]));
  assert.equal(await readFile(join(hostHome, 'work', 'fake-pi.txt'), 'utf8'), 'Hello from Railyard\n', 'no slash command reached Pi as a message');

  // Criterion 4: Stop ends a remote turn and the relay reports stopped.
  await message.fill('Stop this remote turn');
  await page.keyboard.press('Enter');
  await expect(turnFor('Stop this remote turn').locator('.response p')).toHaveText(/^Fake Pi/u);
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(turnFor('Stop this remote turn').locator('.activity')).toContainText('Stopped');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await expect.poll(async () => (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').at(-1)?.event.aborted).toBe(true);
  await expect.poll(async () => JSON.parse(await readFile(join(relayDir, 'sessions', sessionId, 'meta.json'), 'utf8')).state).toBe('stopped');

  // An SSH drop mid-turn in a session created during this run: the turn finishes on the host
  // while Railyard reconnects, and catch-up replaces the stale partial reply with the full one.
  await message.fill('Drop the connection mid-turn');
  await page.keyboard.press('Enter');
  await expect(turnFor('Drop the connection mid-turn').locator('.response p')).toHaveText(/^Fake Pi/u);
  const [sshChild] = sshChildren(app.process().pid);
  assert.ok(sshChild, 'an ssh connection is open');
  // The host stays unreachable until the turn has finished on it.
  const downMark = join(root, 'down-remote-one');
  await writeFile(downMark, '');
  const settledAtDrop = (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length;
  process.kill(Number(sshChild.trim().split(/\s+/u)[0]), 'SIGKILL');
  await expect(hostRow(page).getByRole('img', { name: /Disconnected|Connecting/u })).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length, { timeout: 15_000 }).toBe(settledAtDrop + 1);
  await rm(downMark);
  await expect(turnFor('Drop the connection mid-turn').locator('.response p')).toHaveText(/^Fake Pi completed: Drop the connection mid-turn \(turn \d+\)$/u, { timeout: 20_000 });
  await expect(turnFor('Drop the connection mid-turn').locator('.activity')).toContainText('Completed');
  await expect(hostRow(page).getByRole('img', { name: 'Connected' })).toBeVisible({ timeout: 20_000 });

  // Criterion 2: quit during a remote turn. No prompt; the turn finishes on the host.
  await message.fill('Finish while Railyard is closed');
  await page.keyboard.press('Enter');
  await expect(turnFor('Finish while Railyard is closed').locator('.response p')).toHaveText(/^Fake Pi/u);
  const settledBefore = (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length;
  await quit();
  assert.equal(JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions.find((entry) => entry.id === sessionId).state, 'working', 'last seen working');
  await expect.poll(async () => (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length, { timeout: 15_000 }).toBe(settledBefore + 1);

  const callsBefore = await sshCalls();
  page = await launch();
  const lastSeen = rows(page).filter({ hasText: 'Hello from Railyard' });
  await expect(lastSeen.getByRole('img', { name: 'Last seen working' })).toBeVisible();
  await page.waitForTimeout(1_500);
  assert.equal(await sshCalls(), callsBefore, 'relaunch makes no connection');
  assert.deepEqual(sshChildren(app.process().pid), [], 'no ssh child process');
  await lastSeen.click();
  await expect(page.getByText('Pi was working on this when you left. Connecting to Remote one…')).toBeVisible();
  await expect(page.getByText('Fake Pi completed: Finish while Railyard is closed (turn 4)')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.turn').last().locator('.activity')).toContainText('Completed');
  await expect(page.getByText('Pi was working on this when you left.', { exact: false })).toHaveCount(0);
  await expect(lastSeen.getByRole('img', { name: 'Last seen working' })).toHaveCount(0);
  await quit();

  // Criterion 3: the host is unreachable. The cached transcript stays, with an error and Retry.
  page = await launch({ RAILYARD_FAKE_SSH_DOWN: 'remote-one' });
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await expect(page.getByText('Fake Pi completed: Finish while Railyard is closed (turn 4)')).toBeVisible();
  const banner = page.locator('.local-banner');
  await expect(banner).toContainText('Railyard could not reach dev@remote-one', { timeout: 15_000 });
  await expect(banner.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(hostRow(page).getByRole('img', { name: /Disconnected|Needs attention/u })).toBeVisible();
  await banner.getByRole('button', { name: 'Retry' }).click();
  await expect(banner).toContainText('Railyard could not reach dev@remote-one', { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();

  // Criterion 5: the layout fits at 850 × 560 with hosts and remote sessions in the sidebar.
  const viewport = () => page.evaluate(() => [innerWidth, innerHeight]);
  await expect.poll(viewport).toEqual([1280, 800]);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(700, 450));
  await expect.poll(viewport).toEqual([850, 560]);
  const layout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    hosts: document.querySelector('.hosts-section').getBoundingClientRect().bottom,
    status: document.querySelector('.session-nav').getBoundingClientRect().bottom,
  }));
  assert.equal(layout.scrollWidth, 850);
  assert.ok(layout.status <= 560 && layout.hosts <= 560);
  await expect(hostRow(page)).toBeInViewport();
  await expect(rows(page).filter({ hasText: 'Hello from Railyard' })).toBeInViewport();
  await expect(banner).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
  await page.screenshot({ path: join(repo, 'review', `remote-hosts-850x560-${platform}.png`), caret: 'hide' });
  await quit();

  // Sending while the host is still connecting: the "Connecting…" notice clears once Pi on the
  // host is ready, and the message stays in the composer to send.
  const slowMark = join(root, 'slow-remote-one');
  await writeFile(slowMark, '');
  page = await launch();
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  const composer = page.getByRole('combobox', { name: 'Message', exact: true });
  await composer.fill('Sent while connecting');
  await page.keyboard.press('Enter');
  const banner2 = page.locator('.local-banner');
  await expect(banner2).toHaveText('Connecting…');
  await expect(hostRow(page).getByRole('img', { name: 'Connected' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByLabel('Model')).toBeEnabled({ timeout: 20_000 });
  await expect(page.locator('.credential-status')).toHaveCount(0);
  await expect(banner2).toHaveCount(0);
  await expect(composer).toHaveValue('Sent while connecting');
  await page.keyboard.press('Enter');
  await expect(page.locator('.turn', { hasText: 'Sent while connecting' }).locator('.activity')).toContainText('Completed', { timeout: 20_000 });
  await rm(slowMark);
  await quit();

  // R7: per-host auto-reconnect. Turn it on for Remote one, leave a turn working there, and quit.
  page = await launch();
  await hostRow(page).click();
  const setting = page.getByRole('checkbox', { name: 'Reconnect automatically when sessions were working' });
  await expect(setting).not.toBeChecked();
  await setting.check();
  await expect(setting).toBeChecked();
  const hostsFile = join(profile, 'hosts.json');
  const savedHosts = JSON.parse(await readFile(hostsFile, 'utf8'));
  assert.equal(savedHosts.hosts[0].autoReconnect, true);
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('combobox', { name: 'Message', exact: true }).fill('Catch up without opening');
  await page.keyboard.press('Enter');
  await expect(page.locator('.turn', { hasText: 'Catch up without opening' }).locator('.response p')).toHaveText(/^Fake Pi/u, { timeout: 15_000 });
  const settledNow = (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length;
  await quit();
  await expect.poll(async () => (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length, { timeout: 15_000 }).toBe(settledNow + 1);

  // Two more hosts: Remote two has the setting on but nothing working (criterion 3); Remote
  // three has a session last seen working but the setting off (criterion 1).
  const twoId = '22222222-2222-4222-8222-222222222222';
  const threeId = '33333333-3333-4333-8333-333333333333';
  savedHosts.hosts.push({ id: twoId, kind: 'ssh', label: 'Remote two', alias: 'remote-two', autoReconnect: true });
  savedHosts.hosts.push({ id: threeId, kind: 'ssh', label: 'Remote three', alias: 'remote-three', autoReconnect: false });
  await writeFile(hostsFile, JSON.stringify(savedHosts));
  const cacheIndex = JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8'));
  cacheIndex.sessions.push({ id: 'working-on-three', host: { kind: 'ssh', id: threeId }, title: 'Working on three', cwd: '/srv/three', modelId: 'test/test-model', effort: 'low', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', state: 'working' });
  cacheIndex.sessions.push({ id: 'idle-on-two', host: { kind: 'ssh', id: twoId }, title: 'Idle on two', cwd: '/srv/two', modelId: 'test/test-model', effort: 'low', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', state: 'idle' });
  await writeFile(join(profile, 'sessions', 'index.json'), JSON.stringify(cacheIndex));
  const aliases = async () => (await readFile(sshLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).args).map((args) => args[args.indexOf('--') + 1]);
  const callsAtQuit = (await aliases()).length;

  // Criterion 2: launch connects Remote one only and catches up without opening the session.
  page = await launch();
  const caughtUp = rows(page).filter({ hasText: 'Hello from Railyard' });
  await expect(caughtUp.getByRole('img', { name: 'Last seen working' })).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(async () => JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions.find((entry) => entry.id === sessionId).state, { timeout: 20_000 }).toBe('idle');
  // D: the launch shows the most recent session, without opening it, and no draft.
  await expect(rows(page).filter({ hasText: 'New session' })).toHaveCount(0);
  const launchAliases = (await aliases()).slice(callsAtQuit);
  assert.ok(launchAliases.length > 0, 'Remote one was contacted');
  assert.deepEqual([...new Set(launchAliases)], ['dev@remote-one'], 'only the host with the setting on and a working session');
  // It disconnects once none of its sessions are open or working.
  await expect(hostRow(page).getByRole('img', { name: 'Disconnected' })).toBeVisible({ timeout: 15_000 });
  const transcript = JSON.parse(await readFile(join(profile, 'sessions', `${sessionId}.json`), 'utf8')).turns;
  assert.equal(transcript.at(-1).status, 'done');
  assert.match(transcript.at(-1).text, /^Fake Pi completed: Catch up without opening/u);
  await quit();

  // Criterion 3 and 1 again: no working session on an auto-reconnect host means no connection.
  const callsBefore3 = (await aliases()).length;
  page = await launch();
  await page.waitForTimeout(2_000);
  assert.equal((await aliases()).length, callsBefore3, 'no host is contacted');
  assert.deepEqual(sshChildren(app.process().pid), []);
  await quit();

  // A1 criterion 6: an archived remote session last seen working does not reconnect its host at
  // launch, though auto-reconnect is on for Remote one; unarchiving it does. Criterion 2: the
  // relay's log and the cached transcript are unchanged by archiving.
  page = await launch();
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('combobox', { name: 'Message', exact: true }).fill('Archived while last seen working');
  await page.keyboard.press('Enter');
  await expect(page.locator('.turn', { hasText: 'Archived while last seen working' }).locator('.response p')).toHaveText(/^Fake Pi/u, { timeout: 15_000 });
  const settledA1 = (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length;
  await quit();
  const cachedEntry = async () => JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions.find((entry) => entry.id === sessionId);
  assert.equal((await cachedEntry()).state, 'working');
  await expect.poll(async () => (await relayEvents(sessionId)).filter((record) => record.event.type === 'settled').length, { timeout: 15_000 }).toBe(settledA1 + 1);
  const relayFiles = ['events.jsonl', 'meta.json'].map((name) => join(relayDir, 'sessions', sessionId, name));
  const cachedTranscript = join(profile, 'sessions', `${sessionId}.json`);
  const relayHashes = () => Promise.all(relayFiles.map(sha));
  const beforeRelay = await relayHashes();
  const beforeTranscript = await sha(cachedTranscript);
  // The host can't be reached, so the session stays last seen working; archive it from its row.
  page = await launch({ RAILYARD_FAKE_SSH_DOWN: 'remote-one' });
  const lastSeenRow = rows(page).filter({ hasText: 'Hello from Railyard' });
  await expect(lastSeenRow.getByRole('img', { name: 'Last seen working' })).toBeVisible();
  await lastSeenRow.hover();
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: 'Archive Hello from Railyard', exact: true }).click();
  await expect(archivedToggle(page)).toHaveText('Archived (1)');
  await expect(rows(page).filter({ hasText: 'Hello from Railyard' })).toHaveCount(0);
  assert.ok((await cachedEntry()).archivedAt, 'archivedAt is in Railyard\'s session cache');
  assert.equal((await cachedEntry()).state, 'working');
  assert.equal(await sha(cachedTranscript), beforeTranscript, 'the cached transcript is unchanged by archiving');
  assert.deepEqual(await relayHashes(), beforeRelay, 'the relay\'s log is unchanged by archiving');
  await quit();
  // Relaunch with the host reachable: no connection for the archived session.
  const callsA1 = (await aliases()).length;
  page = await launch();
  await expect(archivedToggle(page)).toHaveText('Archived (1)');
  await page.waitForTimeout(2_500);
  assert.equal((await aliases()).length, callsA1, 'an archived session last seen working does not reconnect its host at launch');
  assert.deepEqual(sshChildren(app.process().pid), []);
  assert.deepEqual(await relayHashes(), beforeRelay);
  // Unarchiving it connects Remote one (auto-reconnect is on), which catches the session up.
  await archivedToggle(page).click();
  await page.getByRole('list', { name: 'Archived sessions' }).locator('.session-item', { hasText: 'Hello from Railyard' }).hover();
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: 'Unarchive Hello from Railyard', exact: true }).click();
  await expect(rows(page).filter({ hasText: 'Hello from Railyard' })).toHaveCount(1);
  await expect.poll(async () => (await aliases()).length, { timeout: 15_000 }).toBeGreaterThan(callsA1);
  assert.deepEqual([...new Set((await aliases()).slice(callsA1))], ['dev@remote-one']);
  await expect.poll(async () => (await cachedEntry()).state, { timeout: 20_000 }).toBe('idle');
  assert.equal((await cachedEntry()).archivedAt, undefined);
  assert.deepEqual(await relayHashes(), beforeRelay, 'unarchiving and catching up leave the relay\'s log as it was');
  await quit();


  // Side panel T6: a terminal and the Diff tab for a session on the host. The relay runs the
  // shell and git there, in the session's folder; a temporary repository with a bare origin.
  const hostWork = join(hostHome, 'work');
  const hostOrigin = join(hostHome, 'origin.git');
  await writeFile(join(hostHome, '.gitconfig'), '[user]\n\tname = Host User\n\temail = host@example.com\n[init]\n\tdefaultBranch = main\n');
  // set +H: bash 3.2 (macOS) would history-expand a "!".
  await writeFile(join(hostHome, '.bash_profile'), "PS1='$ '\nunset HISTFILE\nset +H\n");
  const hostGit = (cwd, ...args) => execFileSync('git', args, { cwd, env: { ...process.env, HOME: hostHome, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  hostGit(hostHome, 'init', '-q', '--bare', hostOrigin);
  hostGit(hostWork, 'init', '-q');
  hostGit(hostWork, 'add', '-A');
  hostGit(hostWork, 'commit', '-q', '-m', 'Initial');
  hostGit(hostWork, 'remote', 'add', 'origin', hostOrigin);
  hostGit(hostWork, 'push', '-q', '-u', 'origin', 'main');
  page = await launch();
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  const panelButtons = () => page.getByRole('group', { name: 'Side panel' });
  await panelButtons().getByRole('button', { name: 'Terminal' }).click();
  const remoteTerm = page.locator('.side-panel-content:not([hidden]) .xterm');
  await expect(remoteTerm).toBeVisible();
  await remoteTerm.click();
  // The shell's first prompt arrives even though it is printed while the terminal starts.
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('$');
  // Criterion 1: the shell runs on the host, in the session's folder.
  // A long folder path (macOS's temp folder) wraps across rows: joined, as the path has no line breaks.
  assert.equal((await run(page, 'pwd')).replace(/\n/gu, ''), hostWork);
  assert.equal((await run(page, 'echo "$HOME"')).replace(/\n/gu, ''), hostHome);
  assert.ok(Number(await run(page, 'tput cols')) > 20);
  // Criterion 2: quit with a counter running; relaunch, and the tab is back, still counting.
  await page.keyboard.type('for i in $(seq 1000); do echo "tick-$i"; sleep 1; done');
  await page.keyboard.press('Enter');
  await expect.poll(() => lastTick(page), { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  const tickAtQuit = await lastTick(page);
  await quit();
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  page = await launch();
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
  // The replayed output shows it counted while Railyard was closed, and it keeps counting.
  await expect.poll(() => lastTick(page), { timeout: 20_000 }).toBeGreaterThanOrEqual(tickAtQuit + 5);
  const tickAfter = await lastTick(page);
  await expect.poll(() => lastTick(page), { timeout: 10_000 }).toBeGreaterThan(tickAfter);
  // Criterion 3: the host's page lists the open terminal.
  await hostRow(page).click();
  const hostTerminals = page.getByRole('group', { name: 'Terminals open on Remote one' });
  await expect(hostTerminals).toContainText('Terminal 1 · Hello from Railyard');
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();

  // Criterion 4: the Diff tab shows a change on the host; commit and push with the host's git.
  await writeFile(join(hostWork, 't6-change.txt'), 'RAILYARD-T6-DIFF-MARKER\n');
  await panelButtons().getByRole('button', { name: 'Diff' }).click();
  const remoteDiff = page.getByRole('tabpanel', { name: 'Diff' });
  const remoteSection = (name) => remoteDiff.getByRole('region', { name });
  await expect(remoteSection(/^Uncommitted/u).getByRole('button', { name: /^t6-change\.txt, added/u })).toBeVisible({ timeout: 20_000 });
  const remoteMessage = 'Commit on the host RAILYARD-T6-MESSAGE\n\n$(not run) stays as typed.';
  await remoteDiff.getByRole('button', { name: 'Commit…' }).click();
  await remoteDiff.getByRole('textbox', { name: 'Commit message' }).fill(remoteMessage);
  await remoteDiff.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(remoteSection(/^Uncommitted/u)).toContainText('No uncommitted changes.', { timeout: 20_000 });
  assert.equal(hostGit(hostWork, 'log', '-1', '--format=%B'), `${remoteMessage}\n`);
  const pushButton = remoteSection(/^Unpushed/u).getByRole('button', { name: 'Push to origin/main' });
  await pushButton.click();
  await expect(remoteDiff.getByText('Pushed to origin/main.')).toBeVisible({ timeout: 20_000 });
  assert.equal(hostGit(hostOrigin, 'rev-parse', 'main'), hostGit(hostWork, 'rev-parse', 'HEAD'));
  await page.screenshot({ path: join(repo, 'review', `remote-side-panel-1280x800-${platform}.png`), caret: 'hide' });

  // Criterion 5: no terminal output, diff or commit message in relay.log, the session event
  // log or Railyard's cache.
  for (const file of [...await filesUnder(profile), ...await filesUnder(relayDir)]) {
    if (file.endsWith('.cjs') || /Singleton/u.test(file)) continue;
    const text = await readFile(file, 'utf8').catch(() => '');
    for (const marker of ['tick-3', 'RAILYARD-T6-DIFF-MARKER', 'RAILYARD-T6-MESSAGE']) assert.ok(!text.includes(marker), `${marker} is not in ${file}`);
  }

  // Closing the tab asks first (the counter is running), then ends the shell on the host.
  await page.getByRole('tab', { name: 'Terminal 1' }).click();
  await page.getByRole('button', { name: 'Close Terminal 1' }).click();
  const confirmClose = page.getByRole('alertdialog', { name: 'Close Terminal 1?' });
  await expect(confirmClose).toBeVisible();
  await confirmClose.getByRole('button', { name: 'Close terminal' }).click();
  await hostRow(page).click();
  await expect(hostTerminals).toContainText('No session terminals are open on Remote one.', { timeout: 15_000 });
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();

  // C1 and C2: a terminal that survives a relaunch and is reattached, then exits: its tab
  // closes, and no new shell is ever started for it (not by a reconnect either), so the relay
  // has no terminal left.
  const terminalLog = async () => (await readFile(join(relayDir, 'relay.log'), 'utf8')).split('\n').filter((line) => /terminal (opened|ended)/u.test(line));
  await panelButtons().getByRole('button', { name: 'Terminal' }).click();
  await page.locator('.side-panel-content:not([hidden]) .xterm').click();
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('$');
  await quit();
  page = await launch();
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  const reattached = page.getByRole('tab', { name: /^Terminal/u });
  await expect(reattached).toHaveCount(1, { timeout: 20_000 });
  await reattached.click();
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('$');
  const openedBefore = (await terminalLog()).filter((line) => /opened/u.test(line)).length;
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: /^Terminal/u })).toHaveCount(0);
  await expect.poll(async () => (await terminalLog()).at(-1) ?? '', { timeout: 15_000 }).toMatch(/terminal ended .*\(0 open\)/u);
  // The connection drops and comes back, and the session is switched away and back.
  const [panelSsh] = sshChildren(app.process().pid);
  if (panelSsh) process.kill(Number(panelSsh.trim().split(/\s+/u)[0]), 'SIGKILL');
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: /New Session/u }).click();
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await page.waitForTimeout(6_000);
  assert.equal((await terminalLog()).filter((line) => /opened/u.test(line)).length, openedBefore, 'no shell was started after the exit');
  await expect(page.getByRole('tab', { name: /^Terminal/u })).toHaveCount(0);
  assert.match((await terminalLog()).at(-1), /terminal ended .*\(0 open\)/u, 'the relay has no terminal open');
  await quit();

  // A1 criterion 7: archiving a remote session closes its terminals on the host (asking first,
  // as a program is running), and the relay can then shut down when idle. The relay restarts
  // here with a short idle timeout: the daemon keeps the environment of the connection that
  // started it.
  const relayPid = async () => Number(await readFile(join(relayDir, 'relay.pid'), 'utf8'));
  const oldRelay = await relayPid();
  process.kill(oldRelay, 'SIGTERM');
  await expect.poll(() => alive(oldRelay), { timeout: 10_000 }).toBe(false);
  page = await launch({ RAILYARD_RELAY_IDLE_EXIT_MS: '3000' });
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  const daemon = await relayPid();
  assert.notEqual(daemon, oldRelay);
  await panelButtons().getByRole('button', { name: 'Terminal' }).click();
  const archiveTerm = page.locator('.side-panel-content:not([hidden]) .xterm');
  await expect(archiveTerm).toBeVisible();
  await archiveTerm.click();
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('$');
  await page.keyboard.type('sleep 1000');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  const relayBefore = await relayHashes();
  // Archived from its row while another session is shown: its hidden terminal tab is closed too,
  // and the selection stays where it is (no other host is opened).
  await page.getByRole('button', { name: /New Session/u }).click();
  await rows(page).filter({ hasText: 'Hello from Railyard' }).hover();
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: 'Archive Hello from Railyard', exact: true }).click();
  const confirmRemote = page.getByRole('alertdialog', { name: 'Archive “Hello from Railyard”?' });
  await expect(confirmRemote).toContainText('A program is still running in one of its terminals.');
  await confirmRemote.getByRole('button', { name: 'Close terminals and archive' }).click();
  await expect(archivedToggle(page)).toHaveText('Archived (1)');
  await expect(page.locator('.session-row[aria-current="page"]')).toHaveText('New session');
  // Nothing keeps the relay running now: no terminal, no working session, and Railyard lets go
  // of the host once none of its sessions is open.
  await expect.poll(() => alive(daemon), { timeout: 30_000 }).toBe(false);
  assert.match(await readFile(join(relayDir, 'relay.log'), 'utf8'), /relay stopping: idle/u);
  assert.deepEqual(await relayHashes(), relayBefore, 'the relay\'s log is unchanged by archiving');
  // Unarchive it again for the steps after this one.
  await archivedToggle(page).click();
  await page.getByRole('list', { name: 'Archived sessions' }).locator('.session-item', { hasText: 'Hello from Railyard' }).hover();
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: 'Unarchive Hello from Railyard', exact: true }).click();
  await expect(rows(page).filter({ hasText: 'Hello from Railyard' })).toHaveCount(1);
  await quit();

  // H0: a remote turn Pi fails shows Pi's own error under the turn and in the banner, and again
  // from the cache after a relaunch. relay.log and the console never get it.
  page = await launch();
  await page.getByRole('button', { name: /New Session/u }).click();
  await page.getByLabel('Host', { exact: true }).selectOption({ label: 'Remote one' });
  await page.getByRole('button', { name: 'Choose remote folder' }).click();
  const errorChooser = page.getByRole('dialog', { name: 'Choose a folder on Remote one' });
  await errorChooser.getByRole('button', { name: 'work' }).click();
  await errorChooser.getByRole('button', { name: 'Use this folder' }).click();
  await expect(page.getByLabel('Model')).toBeEnabled({ timeout: 20_000 });
  await expect(page.locator('.credential-status')).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Message', exact: true }).fill('simulate provider error');
  await page.keyboard.press('Enter');
  const failedTurn = page.locator('.turn', { hasText: 'simulate provider error' });
  await expect(failedTurn.locator('.turn-error')).toHaveText(`Pi reported: ${azureError}`, { timeout: 20_000 });
  await expect(failedTurn.locator('.activity')).toContainText('This response did not finish.');
  await expect(page.locator('.local-banner')).toHaveText(`Pi could not finish this response: ${azureError}`);
  const failedId = JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions.find((entry) => entry.title === 'simulate provider error').id;
  assert.equal((await relayEvents(failedId)).find((record) => record.event.type === 'settled').event.errorMessage, azureError);
  await quit();
  page = await launch();
  await rows(page).filter({ hasText: 'simulate provider error' }).click();
  await expect(page.locator('.turn', { hasText: 'simulate provider error' }).locator('.turn-error')).toHaveText(`Pi reported: ${azureError}`);
  await expect(page.locator('.local-banner')).toHaveText(`Pi could not finish this response: ${azureError}`);
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.local-banner')).toHaveText(`Pi could not finish this response: ${azureError}`);
  await quit();
  assert.ok(!(await readFile(join(relayDir, 'relay.log'), 'utf8')).includes('Azure OpenAI base URL'), 'Pi\'s error is not in relay.log');
  assert.ok(!consoleOutput.includes('Azure OpenAI base URL'), 'Pi\'s error is not in the console output');

  // S4: copy a Pi setup. Both agent folders are temporary: PI_CODING_AGENT_DIR here, the fake
  // host's home there. A marker is in every secret field on both sides.
  const MARKER = `sk-RAILYARD-MARKER-${randomBytes(8).toString('hex')}`;
  const REFRESH = `RAILYARD-REFRESH-MARKER-${randomBytes(8).toString('hex')}`;
  const writeJson = async (dir, name, value) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  };
  const readJson = async (dir, name) => JSON.parse(await readFile(join(dir, name), 'utf8'));
  await writeJson(localAgent, 'auth.json', {
    test: { type: 'api_key', key: MARKER },
    mistral: { type: 'api_key', key: `${MARKER}-local-mistral` },
    'openai-codex': { type: 'oauth', access: `${MARKER}-access`, refresh: REFRESH, expires: 9_999_999_999_999 },
    groq: { type: 'api_key', key: '$GROQ_API_KEY' },
  });
  await writeJson(localAgent, 'models.json', { providers: { azure: {
    baseUrl: 'https://azure.example/v1', api: 'openai-completions', apiKey: `${MARKER}-azure`,
    headers: { 'x-extra': `${MARKER}-header` }, models: [{ id: 'azure-model', name: 'Azure Model' }],
  } } });
  await writeJson(localAgent, 'settings.json', { enabledModels: ['test/test-model', 'azure/azure-model'], defaultProvider: 'test', defaultModel: 'test-model' });
  // A host where Pi has models but no key for the first one, so adding it stops at pi_signin.
  const freshHome = join(root, 'hosts', 'nosignin-pi', 'home');
  const freshAgent = join(freshHome, '.pi', 'agent');
  await writeJson(freshAgent, 'auth.json', { mistral: { type: 'api_key', key: `${MARKER}-host-mistral` } });
  await writeJson(freshAgent, 'models.json', { providers: { hostonly: {
    baseUrl: 'https://hostonly.example/v1', api: 'openai-completions', apiKey: `${MARKER}-hostonly`, models: [{ id: 'host-model', name: 'Host Model' }],
  } } });
  await writeJson(freshAgent, 'settings.json', { enabledModels: ['hostonly/host-model'] });
  await mkdir(join(freshHome, 'work'), { recursive: true });

  page = await launch({ RAILYARD_FAKE_AUTH_FROM_FILES: '1', RAILYARD_FAKE_MODELS_FROM_FILES: '1' });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(700, 450));
  await expect.poll(viewport).toEqual([850, 560]);
  // Criterion 4: no secret in the page's DOM or its accessibility tree.
  const assertNoSecrets = async (where) => {
    const html = await page.content();
    const tree = await page.locator('body').ariaSnapshot();
    for (const [name, text] of [['DOM', html], ['accessibility tree', tree]]) {
      assert.ok(!text.includes('RAILYARD-MARKER') && !text.includes(REFRESH), `no secret in the ${name} (${where})`);
    }
  };
  const hostsRegion = page.getByRole('region', { name: 'Hosts' });
  const freshRow = hostsRegion.getByRole('button', { name: /Fresh box/u });
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@nosignin-pi');
  await page.getByLabel('Host label').fill('Fresh box');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(freshRow.getByRole('img', { name: 'Needs attention' })).toBeVisible({ timeout: 20_000 });
  await expect(hostPage(page).getByText('Pi on dev@nosignin-pi is not signed in.', { exact: false })).toBeVisible();

  // Escape closes the dialog, cancels the plan and returns focus to the button that opened it.
  const offer = hostPage(page).getByRole('button', { name: 'Copy Pi setup from this computer…' });
  await offer.click();
  const copyDialog = page.getByRole('dialog', { name: 'Copy Pi setup to Fresh box' });
  await expect(copyDialog.getByRole('list', { name: 'What to copy' })).toBeVisible({ timeout: 20_000 });
  assert.ok(await copyDialog.evaluate((element) => element.contains(document.activeElement)), 'focus moves into the dialog');
  await page.keyboard.press('Escape');
  await expect(copyDialog).toHaveCount(0);
  await expect(offer).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(copyDialog.getByRole('list', { name: 'What to copy' })).toBeVisible({ timeout: 20_000 });

  // Criterion 2: missing parts start checked, different ones unchecked; others have no checkbox.
  // A provider's key and its models are separate rows.
  await expect(copyDialog.getByRole('checkbox', { name: 'test: API key' })).toBeChecked();
  const azure = copyDialog.getByRole('checkbox', { name: 'azure: API key' });
  const azureModels = copyDialog.getByRole('checkbox', { name: 'azure: add 1 model' });
  await expect(azure).toBeChecked();
  await expect(azureModels).toBeChecked();
  await expect(copyDialog.getByRole('checkbox', { name: 'Replace Fresh box’s mistral key' })).not.toBeChecked();
  await expect(copyDialog.getByRole('checkbox', { name: 'Add missing models' })).toBeChecked();
  await expect(copyDialog.getByRole('checkbox')).toHaveCount(6);
  await expect(copyDialog.getByText('ssh -t dev@nosignin-pi pi auth login openai-codex', { exact: true })).toBeVisible();
  await expect(copyDialog.getByRole('button', { name: 'Copy the sign-in command for openai-codex' })).toBeVisible();
  await expect(copyDialog.getByText('Key from GROQ_API_KEY. Set it on Fresh box.')).toBeVisible();
  await expect(copyDialog.getByText('API keys will be saved in Pi’s folder on Fresh box. Anyone who can sign in as you there can read them.')).toBeVisible();
  await expect(copyDialog.getByRole('button', { name: 'Copy 2 API keys and 1 model' })).toBeEnabled();
  await assertNoSecrets('copy plan');
  // Criterion 5: the dialog at 850 × 560.
  const box = await copyDialog.boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= 560 && box.x >= 0 && box.x + box.width <= 850, `the dialog fits: ${JSON.stringify(box)}`);
  await expect(copyDialog.getByRole('button', { name: /^Copy 2 API keys/u })).toBeInViewport();
  await page.screenshot({ path: join(repo, 'review', `pi-setup-850x560-${platform}.png`), caret: 'hide' });

  // Keyboard only: uncheck Azure's key and models with Space, then copy with Enter.
  for (const box of [azure, azureModels]) {
    await box.focus();
    await page.keyboard.press('Space');
    await expect(box).not.toBeChecked();
  }
  const copyButton = copyDialog.getByRole('button', { name: 'Copy 1 API key' });
  await copyButton.focus();
  await page.keyboard.press('Enter');
  const copyResult = copyDialog.getByRole('status', { name: 'Copy result' });
  await expect(copyResult).toBeVisible({ timeout: 30_000 });
  await expect(copyResult.getByRole('heading', { name: 'Copied to Fresh box' })).toBeVisible();
  await expect(copyResult).toContainText('Fresh box is connected.');
  await expect(copyResult).toContainText(/Backups.*On Fresh box: .*\.pi\/agent\/settings\.json/u);
  // Criterion 1: Connected without restarting Railyard.
  await expect(freshRow.getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  await assertNoSecrets('copy result');
  await expect(copyDialog.getByRole('button', { name: 'Done' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(copyDialog).toHaveCount(0);

  // Criterion 2: Azure's key, provider and models stayed off the host; the rest was copied, and
  // the host's own different mistral key was kept.
  const hostAuth = await readJson(freshAgent, 'auth.json');
  assert.deepEqual(Object.keys(hostAuth).sort(), ['mistral', 'test']);
  assert.equal(hostAuth.test.key, MARKER);
  assert.equal(hostAuth.mistral.key, `${MARKER}-host-mistral`);
  assert.deepEqual(Object.keys((await readJson(freshAgent, 'models.json')).providers), ['hostonly']);
  const hostSelection = (await readJson(freshAgent, 'settings.json')).enabledModels;
  assert.ok(hostSelection.includes('test/test-model') && hostSelection.includes('hostonly/host-model'), JSON.stringify(hostSelection));
  assert.ok(!hostSelection.some((entry) => entry.startsWith('azure/')), 'no Azure model in the host selection');
  for (const name of ['auth.json', 'models.json', 'settings.json']) {
    const text = await readFile(join(freshAgent, name), 'utf8');
    assert.ok(!text.includes('azure') && !text.includes(REFRESH) && !text.includes(`${MARKER}-access`), `${name} has nothing of Azure or the account sign-in`);
    assert.equal((await stat(join(freshAgent, name))).mode & 0o777, 0o600);
  }

  // Criterion 1: a prompt on the host gets a reply.
  await page.getByRole('button', { name: /New Session/u }).click();
  await page.getByLabel('Host', { exact: true }).selectOption({ label: 'Fresh box' });
  await page.getByRole('button', { name: 'Choose remote folder' }).click();
  const freshChooser = page.getByRole('dialog', { name: 'Choose a folder on Fresh box' });
  await freshChooser.getByRole('button', { name: 'work' }).click();
  await expect(freshChooser.getByRole('textbox', { name: 'Remote folder path' })).toHaveValue(join(freshHome, 'work'));
  await freshChooser.getByRole('button', { name: 'Use this folder' }).click();
  await page.getByRole('combobox', { name: 'Message', exact: true }).fill('Hello after the copy');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: Hello after the copy (turn 1)')).toBeVisible({ timeout: 20_000 });

  // Criterion 3: import the host's setup; its models reach this computer's model picker.
  if (await freshRow.getAttribute('aria-current') !== 'page') await freshRow.click();
  await hostPage(page).getByRole('button', { name: 'Import Pi setup from this host…' }).click();
  const importDialog = page.getByRole('dialog', { name: 'Import Pi setup from Fresh box' });
  await expect(importDialog.getByRole('list', { name: 'What to copy' })).toBeVisible({ timeout: 20_000 });
  await expect(importDialog.getByRole('checkbox', { name: 'hostonly: API key' })).toBeChecked();
  await expect(importDialog.getByRole('checkbox', { name: 'hostonly: add 1 model' })).toBeChecked();
  await expect(importDialog.getByRole('checkbox', { name: 'Replace this computer’s mistral key' })).not.toBeChecked();
  await expect(importDialog.getByText('Already the same on this computer')).toBeVisible();
  await expect(importDialog.getByText('API keys will be saved', { exact: false })).toHaveCount(0);
  await assertNoSecrets('import plan');
  await importDialog.getByRole('button', { name: 'Copy 1 API key and 1 model' }).click();
  const importResult = importDialog.getByRole('status', { name: 'Copy result' });
  await expect(importResult.getByRole('heading', { name: 'Imported from Fresh box' })).toBeVisible({ timeout: 30_000 });
  await expect(importResult).toContainText('Pi on this computer now has 3 models.');
  await assertNoSecrets('import result');
  await importDialog.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: /New Session/u }).click();
  await expect(page.getByLabel('Host', { exact: true })).toHaveValue('local');
  await expect(page.getByLabel('Model').locator('option[value="hostonly/host-model"]')).toHaveText('Host Model · hostonly');
  const localModels = await readJson(localAgent, 'models.json');
  assert.deepEqual(Object.keys(localModels.providers).sort(), ['azure', 'hostonly']);
  assert.equal((await readJson(localAgent, 'auth.json')).mistral.key, `${MARKER}-local-mistral`, 'the different mistral key was kept');
  assert.ok((await readJson(localAgent, 'settings.json')).enabledModels.includes('hostonly/host-model'));
  // No secret crossed into ssh arguments or the host's relay log.
  assert.ok(!(await readFile(sshLog, 'utf8')).includes('RAILYARD-MARKER'), 'no secret in ssh arguments');
  assert.ok(!(await readFile(join(freshHome, '.railyard', 'relay', 'relay.log'), 'utf8')).includes('RAILYARD-MARKER'), 'no secret in relay.log');

  // H2: a host with no Node.js and no curl or wget: this computer downloads Railyard's Node.js,
  // checks it and uploads it; the relay starts with it and hosts.json records it. Its Pi has
  // no setup yet, so the run stops at the Pi sign-in step, after the relay started.
  const noNodeRow = hostsRegion.getByRole('button', { name: /No Node box/u });
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@nodl-app');
  await page.getByLabel('Host label').fill('No Node box');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(noNodeRow.getByRole('img', { name: 'Needs attention' })).toBeVisible({ timeout: 30_000 });
  await expect(hostPage(page).getByText('Pi on dev@nodl-app is not signed in.', { exact: false })).toBeVisible();
  const noNodeHome = join(root, 'hosts', 'nodl-app', 'home');
  const installedNode = join(noNodeHome, '.railyard', 'node', 'v22.99.0', 'bin', 'node');
  await access(installedNode);
  await access(join(noNodeHome, '.railyard', 'relay', 'relay.pid'));
  const noNodeRecord = JSON.parse(await readFile(join(profile, 'hosts.json'), 'utf8')).hosts.find((entry) => entry.alias === 'dev@nodl-app');
  assert.deepEqual(noNodeRecord.node, { path: installedNode, version: 'v22.99.0', source: 'railyard', railyard: true });
  const sshText = await readFile(sshLog, 'utf8');
  assert.ok(sshText.includes('railyard-node-upload'), 'uploaded from this computer');
  assert.ok(sshText.includes(`railyard-relay '${installedNode}' '${join(root, 'hosts', 'nodl-app', 'bin', 'pi')}' connect`), 'the relay runs with it, and with the Pi found');
  await access(join(profile, 'node-cache'));
  await hostPage(page).getByText('10 checks passed').click();
  await expect(hostPage(page).getByText('Installed Node.js v22.99.0 in ~/.railyard/node.', { exact: false })).toBeVisible();

  // H3: a host with no Pi gets Railyard's Pi (npm ci from the pinned lockfile, here the
  // fixture's), and the run reaches the Pi sign-in step, which this Pi has no setup for yet;
  // hosts.json records the Pi.
  const noPiRow = hostsRegion.getByRole('button', { name: /No Pi box/u });
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@nopi-app');
  await page.getByLabel('Host label').fill('No Pi box');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(noPiRow.getByRole('img', { name: 'Needs attention' })).toBeVisible({ timeout: 30_000 });
  await expect(hostPage(page).getByText('Pi on dev@nopi-app is not signed in.', { exact: false })).toBeVisible();
  const installedPi = join(root, 'hosts', 'nopi-app', 'home', '.railyard', 'pi', '1.99.0', 'node_modules', '.bin', 'pi');
  await access(installedPi);
  const noPiRecord = JSON.parse(await readFile(join(profile, 'hosts.json'), 'utf8')).hosts.find((entry) => entry.alias === 'dev@nopi-app');
  assert.deepEqual(noPiRecord.pi, { path: installedPi, version: '1.99.0', source: 'railyard', railyard: true });
  assert.ok((await readFile(sshLog, 'utf8')).includes(`'${installedPi}' connect`), 'the relay runs Railyard\'s Pi');
  await hostPage(page).getByText('10 checks passed').click();
  await expect(hostPage(page).getByText('Installed Pi 1.99.0 in ~/.railyard/pi.', { exact: false })).toBeVisible();

  // H4: one-click fixes through the real bridge. An unknown host key: the fingerprint is shown,
  // and only Trust and connect makes ssh add it to known_hosts (the fixture's temporary file).
  const knownHosts = join(root, 'known_hosts');
  const newKeyRow = hostsRegion.getByRole('button', { name: /New key box/u });
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@hostkey-new-app');
  await page.getByLabel('Host label').fill('New key box');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(newKeyRow.getByRole('img', { name: 'Needs attention' })).toBeVisible({ timeout: 30_000 });
  await hostPage(page).getByRole('button', { name: 'Check and trust the host key…' }).click();
  const keyGroup = hostPage(page).getByRole('group', { name: 'Host key fingerprint' });
  await expect(keyGroup.getByText(/^SHA256:[A-Za-z0-9+/]{43}$/u)).toBeVisible();
  assert.equal(await readFile(knownHosts, 'utf8').catch(() => ''), '', 'nothing trusted before the click');
  await keyGroup.getByRole('button', { name: 'Trust and connect' }).click();
  // Past the host key, the run goes on to the last step: this launch's Pi has no sign-in there.
  await expect(hostPage(page).getByText('Pi on dev@hostkey-new-app is not signed in.', { exact: false })).toBeVisible({ timeout: 30_000 });
  assert.match(await readFile(knownHosts, 'utf8'), /^hostkey-new-app ssh-ed25519 \S+\n$/u);

  // Linger: one click runs loginctl enable-linger there, and the run goes on past it.
  const lingerRow = hostsRegion.getByRole('button', { name: /Linger box/u });
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@lingerfix-app');
  await page.getByLabel('Host label').fill('Linger box');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(lingerRow.getByRole('img', { name: 'Needs attention' })).toBeVisible({ timeout: 30_000 });
  await hostPage(page).getByRole('button', { name: 'Keep work running after you log out of dev@lingerfix-app' }).click();
  await expect(hostPage(page).getByText('Pi on dev@lingerfix-app is not signed in.', { exact: false })).toBeVisible({ timeout: 30_000 });
  await access(join(root, 'hosts', 'lingerfix-app', 'home', '.linger-enabled'));

  // H5: a refused key. The button opens ssh-copy-id in a local terminal tab (a real PTY); the
  // user types the password there; when it exits, Railyard checks the host again and connects.
  const passwordRow = hostsRegion.getByRole('button', { name: /Password box/u });
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@password-only-app');
  await page.getByLabel('Host label').fill('Password box');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(passwordRow.getByRole('img', { name: 'Needs attention' })).toBeVisible({ timeout: 30_000 });
  await expect(hostPage(page).getByText('ssh-copy-id dev@password-only-app', { exact: true })).toBeVisible();
  await hostPage(page).getByRole('button', { name: 'Copy your SSH key to dev@password-only-app…' }).click();
  const fixPanel = page.getByRole('group', { name: 'Terminals on Password box' });
  await expect(fixPanel.getByRole('tab', { name: 'Key sign-in · Password box' })).toHaveAttribute('aria-selected', 'true');
  await expect(fixPanel.getByRole('group', { name: 'Command' }).getByText('ssh-copy-id dev@password-only-app', { exact: true })).toBeVisible();
  await expect(fixPanel.locator('.xterm-rows')).toContainText("dev@password-only-app's password:", { timeout: 15_000 });
  const copyIdArgs = (await readFile(join(root, 'ssh-copy-id-args.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line).args);
  assert.deepEqual(copyIdArgs, [['dev@password-only-app']], 'ssh-copy-id ran with exactly the argument shown');
  await fixPanel.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('secret');
  await page.keyboard.press('Enter');
  await expect(fixPanel.getByRole('group', { name: 'Command' })).toContainText('The command finished. Railyard checks Password box again.', { timeout: 15_000 });
  await expect(hostPage(page).getByText('Pi on dev@password-only-app is not signed in.', { exact: false })).toBeVisible({ timeout: 30_000 });
  await access(join(root, 'hosts', 'password-only-app', 'home', '.ssh', 'authorized_keys'));
  await quit();
  // The password went only into the terminal: not into any log, the console or the profile.
  for (const file of ['ssh-args.log', 'ssh-copy-id-args.log']) assert.ok(!(await readFile(join(root, file), 'utf8')).includes('secret'), file);
  assert.ok(!consoleOutput.includes('secret'), 'console');

  // H6: Pi's environment, Test Pi and Remove Railyard from this host, through the real bridge.
  // The host's ~/.bashrc exports Azure's settings only below its "not interactive" guard, and
  // its login shell hangs: the relay falls back (here after 1.5 s) and says why, and Pi fails
  // with Azure's message, as on dev.
  page = await launch({ RAILYARD_RELAY_SHELL_ENV_TIMEOUT_MS: '1500' });
  const envHostsRegion = page.getByRole('region', { name: 'Hosts' });
  const envRow = envHostsRegion.getByRole('button', { name: /Env box/u });
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@shellhang-app');
  await page.getByLabel('Host label').fill('Env box');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(envRow.getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 30_000 });
  if (await envRow.getAttribute('aria-current') !== 'page') await envRow.click();
  const envTools = hostPage(page).getByRole('group', { name: 'Railyard on Env box' });
  // Test Pi connects if the idle host disconnected meanwhile, and keeps it connected.
  await envTools.getByRole('button', { name: 'Test Pi' }).click();
  await expect(envTools.getByRole('status')).toHaveText(`Pi failed (Test Model): ${azureError}`, { timeout: 30_000 });
  await expect(envTools.getByRole('note')).toContainText('Pi on Env box uses the plain SSH environment', { timeout: 15_000 });
  await expect(envTools.getByRole('note')).toContainText('did not finish starting within 10 seconds');
  // Fixed .bashrc, then Reload environment: Pi gets the login shell's environment and answers.
  const envHome = join(root, 'hosts', 'shellhang-app', 'home');
  await writeFile(join(envHome, '.bashrc'), (await readFile(join(envHome, '.bashrc'), 'utf8')).replace('sleep 60\n', ''));
  await envTools.getByRole('button', { name: 'Reload environment' }).click();
  await expect(envTools.getByRole('note')).toHaveText("Pi on Env box uses your login shell's environment (bash), as your terminal there does.", { timeout: 30_000 });
  await envTools.getByRole('button', { name: 'Test Pi' }).click();
  await expect(envTools.getByRole('status')).toHaveText('Pi answered (Test Model): “Fake Pi completed: Hello (turn 1)”', { timeout: 30_000 });
  // Remove Railyard from this host: asks first, stops the relay, deletes ~/.railyard, leaves ~/.pi.
  await mkdir(join(envHome, '.pi', 'agent'), { recursive: true });
  await writeFile(join(envHome, '.pi', 'agent', 'settings.json'), '{"defaultModel":"test/test-model"}\n');
  const envRelayPid = Number(await readFile(join(envHome, '.railyard', 'relay', 'relay.pid'), 'utf8'));
  let removeQuestion = '';
  page.once('dialog', (dialog) => { removeQuestion = dialog.message(); void dialog.accept(); });
  await envTools.getByRole('button', { name: 'Remove Railyard from this host…' }).click();
  await expect(hostPage(page).getByText('Railyard was removed from Env box', { exact: false })).toBeVisible({ timeout: 30_000 });
  assert.match(removeQuestion, /~\/\.pi \(Pi's settings, sign-ins and sessions\) is left alone/u);
  await assert.rejects(access(join(envHome, '.railyard')), '~/.railyard was deleted');
  assert.equal(await readFile(join(envHome, '.pi', 'agent', 'settings.json'), 'utf8'), '{"defaultModel":"test/test-model"}\n', '~/.pi was left alone');
  assert.throws(() => process.kill(envRelayPid, 0), 'the relay stopped');
  const envRecord = JSON.parse(await readFile(join(profile, 'hosts.json'), 'utf8')).hosts.find((entry) => entry.alias === 'dev@shellhang-app');
  assert.equal(envRecord.removed, true);
  assert.equal(envRecord.node, undefined);
  // Connect sets it up again from scratch.
  await hostPage(page).getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(envRow.getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 30_000 });
  await access(join(envHome, '.railyard', 'relay', 'current', 'railyard-relay.cjs'));
  await quit();
  // The environment's values never reached the console, Railyard's profile or relay.log.
  for (const value of ['railyard-fake.openai.azure.example', 'railyard-fake-azure-secret-4f1c']) {
    assert.ok(!consoleOutput.includes(value), `console: ${value}`);
    assert.ok(!(await readFile(join(profile, 'hosts.json'), 'utf8')).includes(value), `hosts.json: ${value}`);
    assert.ok(!(await readFile(join(envHome, '.railyard', 'relay', 'relay.log'), 'utf8')).includes(value), `relay.log: ${value}`);
  }

  // J: renaming a remote session by hand, from its row with the keyboard. The host's relay gets
  // the name (meta.json and a `renamed` event; Pi there gets it as the relay tests check). A second client of the
  // host (another HostRegistry with its own cache, as another Railyard would be) catches up on
  // it, and its own rename shows here live.
  page = await launch();
  const helloRow = rows(page).filter({ hasText: 'Hello from Railyard' });
  await helloRow.focus();
  await page.keyboard.press('Enter');
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  await helloRow.focus();
  await page.keyboard.press('F2');
  await expect(page.getByRole('textbox', { name: 'Session name' })).toBeFocused();
  await page.keyboard.type('Renamed on the host');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Renamed on the host');
  const relayMeta = async () => JSON.parse(await readFile(join(relayDir, 'sessions', sessionId, 'meta.json'), 'utf8'));
  await expect.poll(async () => (await relayMeta()).title, { timeout: 15_000 }).toBe('Renamed on the host');
  assert.equal((await relayMeta()).titleSource, 'manual');
  assert.equal((await relayEvents(sessionId)).filter((record) => record.event.type === 'renamed').at(-1).event.title, 'Renamed on the host');
  const renamedEntry = async () => JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions.find((entry) => entry.id === sessionId);
  await expect.poll(async () => (await renamedEntry()).titlePending).toBe(undefined);
  assert.equal((await renamedEntry()).title, 'Renamed on the host');
  assert.doesNotMatch(await readFile(join(relayDir, 'relay.log'), 'utf8'), /Renamed on the host/u, 'relay.log never has the name');

  const require = createRequire(import.meta.url);
  const { HostRegistry } = require('./hosts.cjs');
  const { SessionStore } = require('./session-store.cjs');
  const { LocalServer } = require('./local-server.cjs');
  const { readNodePty } = require('./relay-pty.cjs');
  const relayBundle = join(repo, 'dist-relay');
  const relayInfo = JSON.parse(await readFile(join(relayBundle, 'railyard-relay.json'), 'utf8'));
  const relay = { version: relayInfo.version, sha256: relayInfo.sha256, source: await readFile(join(relayBundle, 'railyard-relay.cjs')), nodePty: readNodePty(join(relayBundle, 'node-pty'), relayInfo.nodePty) };
  const secondData = join(root, 'second-client');
  await mkdir(join(secondData, 'sessions'), { recursive: true });
  const remoteOne = JSON.parse(await readFile(join(profile, 'hosts.json'), 'utf8')).hosts.find((entry) => entry.alias === 'dev@remote-one');
  await writeFile(join(secondData, 'hosts.json'), JSON.stringify({ version: 1, hosts: [{ id: remoteOne.id, kind: 'ssh', label: 'Remote one', alias: 'dev@remote-one', autoReconnect: false }] }));
  const known = await renamedEntry();
  await writeFile(join(secondData, 'sessions', 'index.json'), JSON.stringify({ version: 1, sessions: [{
    id: sessionId, host: { kind: 'ssh', id: remoteOne.id }, title: 'Hello from Railyard', cwd: known.cwd, modelId: known.modelId, effort: known.effort,
    createdAt: known.createdAt, updatedAt: known.createdAt, state: 'idle',
  }] }));
  const secondStore = new SessionStore({ dir: join(secondData, 'sessions') });
  secondStore.load();
  const secondEvents = [];
  const second = new HostRegistry({ dir: secondData, localServer: new LocalServer({ env: baseEnv, executablePath: localPi, store: secondStore }), store: secondStore, relay, env: baseEnv, emit: (event) => secondEvents.push(event) });
  second.load();
  try {
    second.openSession(sessionId);
    await expect.poll(() => secondEvents.some((event) => event.type === 'synced' && event.sessionId === sessionId), { timeout: 30_000 }).toBe(true);
    assert.equal(secondStore.get(sessionId).title, 'Renamed on the host', 'the second client caught up on the name');
    assert.equal(secondStore.get(sessionId).titleSource, 'manual');
    assert.deepEqual(await second.renameSession(sessionId, 'Renamed by the second client'), { title: 'Renamed by the second client', synced: true });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Renamed by the second client', { timeout: 15_000 });
    await expect(rows(page).filter({ hasText: 'Renamed by the second client' })).toHaveCount(1);
    await expect.poll(async () => (await renamedEntry()).title).toBe('Renamed by the second client');
  } finally {
    await second.close();
  }
  await quit();

  // E2: host terminals. On Remote one's page, a terminal opened by host ID starts in the host's
  // home folder (the relay there picks it). Clone the bare repository there, then start a
  // session in the clone with "New session on Remote one" and the folder chooser. Two terminals
  // at once; the first keeps running on the host when Railyard quits, keeps the relay alive,
  // and comes back on the page after a relaunch.
  page = await launch();
  await hostRow(page).click();
  // A function: `page` is a new window after each relaunch.
  const hostTerms = () => page.getByRole('group', { name: 'Terminals on Remote one' });
  // Connect from the page, unless the host is already connected or connecting by itself.
  const connectHost = async () => {
    const connected = hostRow(page).getByRole('img', { name: 'Connected', exact: true });
    await expect.poll(async () => {
      if (await connected.count()) return true;
      const connect = hostPage(page).getByRole('button', { name: 'Connect', exact: true });
      if (await connect.count()) await connect.click().catch(() => {});
      return false;
    }, { timeout: 20_000 }).toBe(true);
  };
  await connectHost();
  await hostTerms().getByRole('button', { name: 'New terminal on Remote one' }).click();
  await expect(hostTerms().getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('$');
  assert.equal((await run(page, 'pwd')).replace(/\n/gu, ''), hostHome);
  assert.equal(await run(page, `git clone -q '${hostOrigin}' proj && echo cloned`, 30_000), 'cloned');
  const homeShell = Number(await run(page, 'echo $$'));
  assert.ok(alive(homeShell), 'the shell runs on the (fake) host');
  await page.keyboard.type('echo "E2-kept-$((6*7))"');
  await page.keyboard.press('Enter');
  await expect.poll(() => screen(page)).toContain('E2-kept-42');
  // A second one, also in the home folder; closing its tab ends it on the host.
  await page.keyboard.press('Control+j');
  await expect(hostTerms().getByRole('tab', { name: 'Terminal 2' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('$');
  assert.equal((await run(page, 'pwd')).replace(/\n/gu, ''), hostHome);
  const secondShell = Number(await run(page, 'echo $$'));
  await hostTerms().getByRole('button', { name: 'Close Terminal 2' }).click();
  await expect(hostTerms().getByRole('tab', { name: 'Terminal 2' })).toHaveCount(0);
  await expect.poll(() => alive(secondShell), { timeout: 10_000 }).toBe(false);
  // New session on Remote one: the draft with the host chosen; the folder chooser finds the clone.
  await hostPage(page).getByRole('button', { name: 'New session on Remote one' }).click();
  await expect(page.getByLabel('Host', { exact: true })).toHaveValue(remoteOne.id);
  await page.getByRole('button', { name: 'Choose remote folder' }).click();
  const projChooser = page.getByRole('dialog', { name: 'Choose a folder on Remote one' });
  await projChooser.getByRole('button', { name: 'proj', exact: true }).click();
  await expect(projChooser.getByRole('textbox', { name: 'Remote folder path' })).toHaveValue(join(hostHome, 'proj'));
  await projChooser.getByRole('button', { name: 'Use this folder' }).click();
  await page.getByRole('combobox', { name: 'Message', exact: true }).fill('Hello in the clone');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Fake Pi completed: Hello in the clone (turn 1)')).toBeVisible({ timeout: 20_000 });
  const cloneEntry = JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions.find((entry) => entry.title === 'Hello in the clone');
  assert.equal(cloneEntry.cwd, join(hostHome, 'proj'));
  await quit();
  // The host terminal outlives Railyard and keeps the relay running.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.ok(alive(homeShell), 'the host terminal kept running after quit');
  page = await launch();
  await hostRow(page).click();
  await connectHost();
  await expect(hostTerms().getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('E2-kept-42');
  await hostTerms().locator('.side-panel-content:not([hidden]) .xterm').click();
  assert.equal(Number(await run(page, 'echo $$')), homeShell, 'the same shell, reattached');
  assert.equal((await run(page, 'pwd')).replace(/\n/gu, ''), hostHome);
  await expect(hostPage(page).getByRole('list', { name: 'Sessions on Remote one' })).toContainText('Hello in the clone');
  await hostTerms().getByRole('button', { name: 'Close Terminal 1' }).click();
  await expect(hostTerms().getByRole('tab')).toHaveCount(0);
  await expect.poll(() => alive(homeShell), { timeout: 10_000 }).toBe(false);
  const homeLog = await readFile(join(relayDir, 'relay.log'), 'utf8');
  assert.match(homeLog, /terminal opened for the home folder/u);
  assert.ok(!homeLog.includes('E2-kept'), 'relay.log has no terminal output');
  await quit();

  // T6.6: two Railyard windows on one remote terminal. Railyard opens one window, so this runs
  // two packaged instances at once (no single-instance lock; each its own --user-data-dir), both
  // clients of the same relay. A opens a terminal for the session; B opens the session and
  // reattaches the same terminal from the relay's list. Typing in either reaches the shell and
  // both see the output; closing it in A closes B's tab.
  const profileB = join(root, 'profile-b');
  await mkdir(join(profileB, 'sessions'), { recursive: true });
  const sharedTitle = 'Renamed by the second client';
  const sharedEntry = JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions.find((entry) => entry.id === sessionId);
  assert.equal(sharedEntry.title, sharedTitle);
  await writeFile(join(profileB, 'hosts.json'), JSON.stringify({ version: 1, hosts: [{ id: remoteOne.id, kind: 'ssh', label: 'Remote one', alias: 'dev@remote-one', autoReconnect: true }] }));
  await writeFile(join(profileB, 'sessions', 'index.json'), JSON.stringify({ version: 1, sessions: [{
    id: sessionId, host: { kind: 'ssh', id: remoteOne.id }, title: sharedTitle, cwd: sharedEntry.cwd, modelId: sharedEntry.modelId, effort: sharedEntry.effort,
    createdAt: sharedEntry.createdAt, updatedAt: sharedEntry.createdAt, state: 'idle',
  }] }));
  page = await launch();
  await rows(page).filter({ hasText: sharedTitle }).click();
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  await panelButtons().getByRole('button', { name: 'Terminal' }).click();
  await page.locator('.side-panel-content:not([hidden]) .xterm').click();
  await expect.poll(() => screen(page), { timeout: 20_000 }).toContain('$');
  const sharedShell = Number(await run(page, 'echo $$'));
  assert.ok(alive(sharedShell), 'the shell runs on the (fake) host');
  appB = await electron.launch({ executablePath, args: [`--user-data-dir=${profileB}`], env: baseEnv });
  appB.process().stdout?.on('data', (chunk) => { consoleOutput += chunk; });
  appB.process().stderr?.on('data', (chunk) => { consoleOutput += chunk; });
  const pageB = await appB.firstWindow();
  pageB.on('console', (entry) => { consoleOutput += `${entry.text()}\n`; });
  pageB.on('pageerror', (error) => console.error(error));
  await expect(pageB.getByLabel('Model')).toHaveValue('test/test-model');
  await rows(pageB).filter({ hasText: sharedTitle }).click();
  await expect(hostRow(pageB).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
  const tabB = pageB.getByRole('tab', { name: /^Terminal/u });
  await expect(tabB).toHaveCount(1, { timeout: 20_000 });
  await tabB.click();
  await pageB.locator('.side-panel-content:not([hidden]) .xterm').click();
  await expect.poll(() => screen(pageB), { timeout: 20_000 }).toContain('$');
  // Typed in A: both see the output.
  await page.locator('.side-panel-content:not([hidden]) .xterm').click();
  await page.keyboard.type('echo "T66-from-A-$((6*7))"');
  await page.keyboard.press('Enter');
  await expect.poll(() => screen(page), { timeout: 15_000 }).toContain('T66-from-A-42');
  await expect.poll(() => screen(pageB), { timeout: 15_000 }).toContain('T66-from-A-42');
  // Typed in B: it reaches the same shell, and both see the output.
  await pageB.keyboard.type('echo "T66-from-B-$((7*8))"');
  await pageB.keyboard.press('Enter');
  await expect.poll(() => screen(pageB), { timeout: 15_000 }).toContain('T66-from-B-56');
  await expect.poll(() => screen(page), { timeout: 15_000 }).toContain('T66-from-B-56');
  assert.equal(Number(await run(pageB, 'echo $$')), sharedShell, 'B types into the same shell');
  // Closed in A: the shell ends on the host and B's tab closes too.
  await page.getByRole('tab', { name: 'Terminal 1' }).click();
  await page.getByRole('button', { name: 'Close Terminal 1' }).click();
  await expect(page.getByRole('tab', { name: /^Terminal/u })).toHaveCount(0);
  await expect.poll(() => alive(sharedShell), { timeout: 10_000 }).toBe(false);
  await expect(tabB).toHaveCount(0, { timeout: 15_000 });
  assert.ok(!(await readFile(join(relayDir, 'relay.log'), 'utf8')).includes('T66-from'), 'relay.log has no terminal output');
  {
    const exitedB = new Promise((resolve) => appB.process().once('exit', resolve));
    await appB.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
    await exitedB;
    appB = undefined;
  }
  await quit();

  console.log(`Packaged Railyard remote hosts passed on ${platform}: add host and install relay, remote folder chooser, streamed remote reply, stop, quit mid-turn and catch up with no connection at launch, unreachable host with Retry, 850×560 layout, and per-host auto-reconnect, copying a Pi setup to and from a host (S4 1 to 5), and the side panel on a host (T6: a terminal in the session folder that survives quit and comes back still counting, the host panel's terminal list, a reattached terminal that exits closing its tab with no shell started again (C1, C2), the Diff tab with commit and push using the host's git, and nothing of it in relay.log, the event log or the cache), and Pi's own error for a failed remote turn (H0: under the turn and in the banner, also from the cache after a relaunch, never in relay.log or the console), and a host without Node.js getting Railyard's Node.js uploaded from this computer (H2), and a host without Pi getting Railyard's Pi (H3), and the one-click host key and linger fixes (H4), and ssh-copy-id in a terminal tab for a refused key, after which the host connects (H5), and Pi's environment with Reload environment, Test Pi and Remove Railyard from this host (H6), and archiving remote sessions (A1: an archived session last seen working doesn't reconnect its host at launch and unarchiving does; archiving closes its terminals on the host and the relay then shuts down when idle; the relay's log and the cached transcript unchanged), and renaming a remote session by hand (J: from its row with the keyboard; the relay's meta and event log get it, never relay.log; a second client catches up on it, and its rename shows here live), and host terminals (E2: from the host's page, in the host's home folder; git clone there, then New session on the host in the clone with a reply; two at once; one survives quit and is reattached after a relaunch), and two app instances on one remote terminal (T6.6: input from either reaches it, both see the output, closing it in one closes the other's tab).`);
} finally {
  const childB = appB?.process();
  try { childB?.kill('SIGKILL'); } catch {}
  const child = app?.process();
  try {
    await Promise.race([app?.close(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  } catch {}
  try { child?.kill('SIGKILL'); } catch {}
  {
    for (const pidFile of [join(relayDir, 'relay.pid'), ...['remote-two', 'remote-three', 'nosignin-pi', 'nodl-app', 'nopi-app', 'hostkey-new-app', 'lingerfix-app', 'password-only-app', 'shellhang-app'].map((name) => join(root, 'hosts', name, 'home', '.railyard', 'relay', 'relay.pid'))]) {
      try { process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL'); } catch {}
    }
    if (process.env.RAILYARD_SMOKE_KEEP) console.log(`Kept ${root}`);
    else await rm(root, { recursive: true, force: true });
  }
}
