// Packaged-app smoke test for remote hosts, with the fake ssh first on PATH and the fake Pi
// on the "remote" host (a temporary home folder). Covers R6 criteria 1 to 5.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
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
  await expect(hostRow(page).getByRole('img', { name: 'Connected' })).toBeVisible({ timeout: 20_000 });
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
  await expect(page.getByText('Fake Pi completed: Finish while Railyard is closed (turn 3)')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.turn').last().locator('.activity')).toContainText('Completed');
  await expect(page.getByText('Pi was working on this when you left.', { exact: false })).toHaveCount(0);
  await expect(lastSeen.getByRole('img', { name: 'Last seen working' })).toHaveCount(0);
  await quit();

  // Criterion 3: the host is unreachable. The cached transcript stays, with an error and Retry.
  page = await launch({ RAILYARD_FAKE_SSH_DOWN: 'remote-one' });
  await rows(page).filter({ hasText: 'Hello from Railyard' }).click();
  await expect(page.getByText('Fake Pi completed: Finish while Railyard is closed (turn 3)')).toBeVisible();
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

  console.log(`Packaged Railyard remote hosts passed on ${platform}: add host and install relay, remote folder chooser, streamed remote reply, stop, quit mid-turn and catch up with no connection at launch, unreachable host with Retry, 850×560 layout.`);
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
