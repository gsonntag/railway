// Packaged-app smoke test for remote hosts, with the fake ssh first on PATH and the fake Pi
// on the "remote" host (a temporary home folder). Covers R6 criteria 1 to 5.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const platform = process.platform;
if (!['darwin', 'linux'].includes(platform)) throw new Error(`Unsupported smoke-test platform: ${platform}`);
const repo = join(import.meta.dirname, '..');
const packaged = join(repo, 'out', `Railyard-${platform}-${process.arch}`);
const executablePath = platform === 'darwin' ? join(packaged, 'Railyard.app', 'Contents', 'MacOS', 'Railyard') : join(packaged, 'Railyard');
await access(executablePath);
// realpath: macOS's /var is a link to /private/var, and the relay reports resolved paths.
const root = await realpath(await mkdtemp(join(tmpdir(), 'railyard-remote-app-')));
const profile = join(root, 'profile');
const bin = join(root, 'bin');
const localPi = join(root, 'pi');
await Promise.all([mkdir(profile), mkdir(bin)]);
await copyFile(join(repo, 'tests', 'fake-ssh.cjs'), join(bin, 'ssh'));
await chmod(join(bin, 'ssh'), 0o755);
await copyFile(join(repo, 'tests', 'fake-pi.cjs'), localPi);
await chmod(localPi, 0o755);
const hostHome = join(root, 'hosts', 'remote-one', 'home');
const relayDir = join(hostHome, '.railyard', 'relay');
const sshLog = join(root, 'ssh-args.log');
let app;

const baseEnv = {
  ...process.env,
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
};

async function launch(extraEnv = {}) {
  app = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], env: { ...baseEnv, ...extraEnv } });
  const page = await app.firstWindow();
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
const sshChildren = (pid) => { try { return execFileSync('pgrep', ['-a', '-P', String(pid)], { encoding: 'utf8' }).split('\n').filter((line) => /ssh/u.test(line)); } catch { return []; } };
const rows = (page) => page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button');
const hostRow = (page) => page.getByRole('region', { name: 'Hosts' }).getByRole('button', { name: /Remote one/u });

try {
  // Criterion 1: add a host, start a remote session in a remote folder, send, get a streamed reply.
  let page = await launch();
  assert.equal(await sshCalls(), 0, 'no ssh at launch');
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill('dev@remote-one');
  await page.getByLabel('Host label').fill('Remote one');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(hostRow(page).getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 20_000 });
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
  await expect(page.getByText('test · API key')).toBeVisible();

  const message = page.getByRole('textbox', { name: 'Message', exact: true });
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
    status: document.querySelector('.sidebar-status').getBoundingClientRect().bottom,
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
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  await composer.fill('Sent while connecting');
  await page.keyboard.press('Enter');
  const banner2 = page.locator('.local-banner');
  await expect(banner2).toHaveText('Connecting…');
  await expect(hostRow(page).getByRole('img', { name: 'Connected' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('test · API key')).toBeVisible({ timeout: 20_000 });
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
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Catch up without opening');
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
  await expect(page.locator('.session-row[aria-current=page]')).toHaveText('New session');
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

  console.log(`Packaged Railyard remote hosts passed on ${platform}: add host and install relay, remote folder chooser, streamed remote reply, stop, quit mid-turn and catch up with no connection at launch, unreachable host with Retry, 850×560 layout, and per-host auto-reconnect.`);
} finally {
  const child = app?.process();
  try {
    await Promise.race([app?.close(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  } catch {}
  try { child?.kill('SIGKILL'); } catch {}
  {
    for (const pidFile of [join(relayDir, 'relay.pid')]) {
      try { process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL'); } catch {}
    }
    if (process.env.RAILYARD_SMOKE_KEEP) console.log(`Kept ${root}`);
    else await rm(root, { recursive: true, force: true });
  }
}
