// R6 manual pass (criteria 1, 2 and 4) with the packaged app and the system ssh against a
// throwaway host from tests/real-ssh/host.sh. RAILYARD_SSH_CONFIG points ssh at the test
// config, so ~/.ssh is not used.
//   xvfb-run -a node tests/real-ssh/app-check.mjs <config folder> <host>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const [configDir, alias] = process.argv.slice(2);
const config = join(configDir, 'ssh_config');
const repo = join(import.meta.dirname, '..', '..');
const executablePath = join(repo, 'out', `Railyard-${process.platform}-${process.arch}`, process.platform === 'darwin' ? 'Railyard.app/Contents/MacOS/Railyard' : 'Railyard');
const root = await realpath(await mkdtemp(join(tmpdir(), 'railyard-real-app-')));
const profile = join(root, 'profile');
const localPi = join(root, 'pi');
await mkdir(profile);
await copyFile(join(repo, 'tests', 'fake-pi.cjs'), localPi);
await chmod(localPi, 0o755);
const remote = (command) => execFileSync('ssh', ['-F', config, '-o', 'BatchMode=yes', alias, command], { encoding: 'utf8' });
const env = { ...process.env, RAILYARD_SSH_CONFIG: config, RAILYARD_PI_PATH: localPi, RAILYARD_HOST_IDLE_MS: '3000' };
let app;
const results = {};

async function launch() {
  app = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`], env });
  const page = await app.firstWindow();
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  return page;
}
async function quit() {
  const exited = new Promise((resolve) => app.process().once('exit', resolve));
  await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
  await exited;
}
const sshChildren = (pid) => { try { return execFileSync('pgrep', ['-a', '-P', String(pid)], { encoding: 'utf8' }).split('\n').filter((line) => /ssh/u.test(line)); } catch { return []; } };

try {
  remote('kill $(cat ~/.railyard/relay/relay.pid 2>/dev/null) 2>/dev/null; rm -rf ~/.railyard ~/work ~/.pi/agent/sessions/railyard-fake; mkdir -p ~/work/nested');
  const home = remote('echo $HOME').trim();
  let page = await launch();
  await page.getByRole('button', { name: 'Add host' }).click();
  await page.getByLabel('SSH host').fill(alias);
  await page.getByLabel('Host label').fill('Container');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const hostRow = page.getByRole('region', { name: 'Hosts' }).getByRole('button', { name: /Container/u });
  await expect(hostRow.getByRole('img', { name: 'Connected', exact: true })).toBeVisible({ timeout: 30_000 });
  results.installed = remote('readlink ~/.railyard/relay/current').trim();
  // Long, streamed fake-Pi turns for this check: restart the relay with them (ssh forwards no environment).
  remote('kill $(cat ~/.railyard/relay/relay.pid); sleep 0.5; RAILYARD_FAKE_DELAY_MS=6000 RAILYARD_FAKE_CHUNKS=6 RAILYARD_FAKE_SESSION_FILES=1 setsid -f ~/.railyard/relay/current/railyard-relay daemon </dev/null >/dev/null 2>&1; sleep 0.5');

  // Criterion 1: start a remote session in a remote folder, send, get a streamed reply.
  await page.getByLabel('Host', { exact: true }).selectOption({ label: 'Container' });
  await page.getByRole('button', { name: 'Choose remote folder' }).click();
  const chooser = page.getByRole('dialog', { name: 'Choose a folder on Container' });
  await chooser.getByRole('button', { name: 'work' }).click();
  await expect(chooser.getByRole('button', { name: 'nested' })).toBeVisible();
  await chooser.getByRole('button', { name: 'Use this folder' }).click();
  const message = page.getByRole('combobox', { name: 'Message', exact: true });
  const turnFor = (prompt) => page.locator('.turn', { hasText: prompt });
  await message.fill('Real host hello');
  await page.keyboard.press('Enter');
  await expect(turnFor('Real host hello').locator('.response p')).toHaveText(/^Fake Pi/u, { timeout: 20_000 });
  const partial = await turnFor('Real host hello').locator('.response p').textContent();
  await expect(turnFor('Real host hello').locator('.activity')).toContainText('Completed', { timeout: 20_000 });
  const full = await turnFor('Real host hello').locator('.response p').textContent();
  assert.ok(partial.length < full.length, 'streamed');
  assert.equal(remote('cat ~/work/fake-pi.txt').trim(), 'Real host hello');
  results.criterion1 = { partial, full, folder: `${home}/work` };

  // Criterion 4: Stop ends a remote turn and the relay reports stopped.
  await message.fill('Real host stop');
  await page.keyboard.press('Enter');
  await expect(turnFor('Real host stop').locator('.response p')).toHaveText(/^Fake Pi/u, { timeout: 20_000 });
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(turnFor('Real host stop').locator('.activity')).toContainText('Stopped', { timeout: 20_000 });
  const index = JSON.parse(await readFile(join(profile, 'sessions', 'index.json'), 'utf8')).sessions;
  const sessionId = index.find((entry) => entry.title === 'Real host hello').id;
  await expect.poll(() => JSON.parse(remote(`cat ~/.railyard/relay/sessions/${sessionId}/meta.json`)).state, { timeout: 10_000 }).toBe('stopped');
  results.criterion4 = { relayState: 'stopped' };

  // Criterion 2: quit during a remote turn, let it finish, relaunch, open, catch up.
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible();
  await message.fill('Real host after quit');
  await page.keyboard.press('Enter');
  await expect(turnFor('Real host after quit').locator('.response p')).toHaveText(/^Fake Pi/u, { timeout: 20_000 });
  await quit();
  await expect.poll(() => remote(`grep -c '"settled"' ~/.railyard/relay/sessions/${sessionId}/events.jsonl`).trim(), { timeout: 20_000 }).toBe('3');
  page = await launch();
  const row = page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button').filter({ hasText: 'Real host hello' });
  await expect(row.getByRole('img', { name: 'Last seen working' })).toBeVisible();
  await page.waitForTimeout(1_500);
  assert.deepEqual(sshChildren(app.process().pid), [], 'no connection at launch');
  await row.click();
  await expect(page.getByText('Pi was working on this when you left. Connecting to Container…')).toBeVisible();
  await expect(turnFor('Real host after quit').locator('.activity')).toContainText('Completed', { timeout: 30_000 });
  await expect(turnFor('Real host after quit').locator('.response p')).toHaveText(/^Fake Pi completed: Real host after quit \(turn \d+\)$/u);
  results.criterion2 = { reply: await turnFor('Real host after quit').locator('.response p').textContent() };
  await quit();
  console.log(JSON.stringify(results, null, 2));
} finally {
  const child = app?.process();
  try { child?.kill('SIGKILL'); } catch {}
  await rm(root, { recursive: true, force: true });
}
