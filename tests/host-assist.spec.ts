// Browser tests for assisted fixes (H5): a button opens a terminal tab running the fix's exact
// command, which main builds from the host and fix IDs; the window never types into it on the
// user's behalf. Without terminals, the command is shown with a copy button. The page gets a
// stand-in for the Electron bridge.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const HOST_ID = '11111111-1111-4111-8111-111111111111';
const REMOTE_ID = '16fd2706-8baf-433b-82eb-8c7fada847da';
const STEPS: [string, string][] = [
  ['reach', 'Reach the host'], ['host_key', 'Host key'], ['sign_in', 'SSH sign-in'], ['platform', 'Platform'], ['node', 'Node.js'], ['pi', 'Pi'],
  ['linger', 'Keep work running after logout'], ['relay_files', 'Relay folder'], ['relay_install', 'Install the relay'], ['relay_start', 'Start the relay'], ['pi_signin', 'Pi sign-in'],
];
const AUTH = 'dev-box did not accept Railyard\'s SSH sign-in. Railyard uses your SSH keys and agent only, without passwords or two-factor prompts. Run "ssh dev-box" in a terminal and set up key access, then retry.';

type Scenario = 'password' | 'password-no-terminals' | 'pi-signin' | 'git' | 'linger-refused';
type Bridge = { calls: unknown[][]; inputs: [string, string][]; emitTerminal: (event: unknown) => void; emitLocal: (event: unknown) => void };

async function openApp(page: Page, scenario: Scenario) {
  await page.addInitScript(({ hostId, remoteId, steps, scenario, auth }) => {
    const bridge: Bridge = { calls: [], inputs: [], emitTerminal: () => {}, emitLocal: () => {} };
    (window as unknown as { __bridge: Bridge }).__bridge = bridge;
    let localListener: (event: unknown) => void = () => {};
    let terminalListener: (event: unknown) => void = () => {};
    bridge.emitLocal = (event) => localListener(event);
    bridge.emitTerminal = (event) => terminalListener(event);
    const view = (stop: number, status: string, extra: Record<string, unknown> = {}) => steps.map(([id, label], index) => ({
      id, label, status: index < stop ? 'ok' : index === stop ? status : 'pending', ...(index === stop ? extra : {}),
    }));
    const copyKey = { id: 'copy_ssh_key', kind: 'assisted', label: 'Copy your SSH key to dev-box…', available: true, command: 'ssh-copy-id dev-box',
      description: 'A terminal here runs ssh-copy-id, which asks for your password on dev-box once and adds this computer\'s public key there.',
      secondary: { id: 'add_ssh_key', kind: 'assisted', label: 'Add your key to the SSH agent…', available: true, command: 'ssh-add',
        description: 'Your SSH agent has no keys loaded. If your key has a passphrase, Railyard can use it only from the agent: ssh-add asks for the passphrase once.' } };
    const piSignin = 'Pi on dev-box is not signed in. Run "ssh dev-box", start pi and sign in with /login (or add an API key), then retry.';
    const linger = 'dev-box stops your processes when you log out, so remote work would stop whenever Railyard disconnects. Run "loginctl enable-linger" on dev-box, then retry.';
    const hosts: Record<Scenario, Record<string, unknown>> = {
      password: { status: 'attention', code: 'auth', message: auth, steps: view(2, 'action', { code: 'auth', message: auth, action: copyKey }) },
      'password-no-terminals': { status: 'attention', code: 'auth', message: auth, steps: view(2, 'action', { code: 'auth', message: auth, action: copyKey }) },
      'pi-signin': { status: 'attention', code: 'pi_signin', message: piSignin, steps: view(10, 'action', { code: 'pi_signin', message: piSignin, action: {
        id: 'copy_pi_setup', kind: 'one-click', label: 'Copy Pi setup from this computer…', available: true, description: 'Shows which of this computer\'s Pi providers and models can be copied to dev-box.',
        secondary: { id: 'pi_login', kind: 'assisted', label: 'Sign in to openai-codex on dev-box…', available: true, command: 'ssh -t dev-box /home/me/.railyard/pi/1.10.0/node_modules/.bin/pi auth login openai-codex',
          description: 'Or sign in with your openai-codex account on dev-box: a terminal here runs Pi\'s own sign-in there.' } } }) },
      git: { status: 'connected', steps: view(11, 'ok') },
      'linger-refused': { status: 'attention', code: 'linger', message: linger, steps: view(6, 'action', { code: 'linger', message: linger, action: {
        id: 'enable_linger', kind: 'one-click', label: 'Keep work running after you log out of dev-box', available: true, description: 'Runs "loginctl enable-linger" on dev-box, without sudo.' } }) },
    };
    let host = { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, ...hosts[scenario] };
    const commands: Record<string, string> = {
      copy_ssh_key: 'ssh-copy-id dev-box', add_ssh_key: 'ssh-add', pi_login: 'ssh -t dev-box /home/me/.railyard/pi/1.10.0/node_modules/.bin/pi auth login openai-codex',
      install_git: 'ssh -t dev-box sudo apt-get install git', sudo_linger: 'ssh -t dev-box sudo loginctl enable-linger me',
    };
    let opened = 0;
    let gitInstalled = false;
    const saved = { id: remoteId, title: 'Remote project', cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', state: 'idle', hostId };
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }] }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async () => ({ accepted: true }),
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => scenario === 'git' ? [saved] : [],
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string, id?: string) => ({ hostId: id ?? 'local' }),
      onEvent: (callback: (event: unknown) => void) => { localListener = callback; return () => {}; },
      hosts: {
        list: async () => [host], add: async () => host, remove: async () => ({ removed: true }),
        connect: async (id: string) => { bridge.calls.push(['connect', id]); return host; },
        disconnect: async () => host, setAutoReconnect: async () => host,
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: [] }),
        planPiSetupCopy: async () => { throw new Error('not in this test'); },
        cancelPiSetupCopy: async () => ({ cancelled: true }),
        terminals: async () => ({ connected: true, terminals: [] }),
        closeTerminal: async () => ({ closed: true }),
        enableLinger: async (id: string) => { bridge.calls.push(['linger', id]); return { enabled: false, command: commands.sudo_linger }; },
        ...(scenario === 'password-no-terminals' ? {} : {
          openFixTerminal: async (id: string, fix: string, cols: number, rows: number) => {
            bridge.calls.push(['openFix', id, fix, cols > 1 && rows > 1]);
            const terminalId = `fix${String(++opened).padStart(19, '0')}`;
            setTimeout(() => terminalListener({ type: 'data', terminalId, data: fix === 'copy_ssh_key' ? "dev-box's password: " : '[sudo] password for me: ' }), 0);
            return { terminalId, command: commands[fix] };
          },
        }),
      },
      ...(scenario === 'password-no-terminals' ? {} : {
        terminals: {
          open: async (sessionId: string) => { bridge.calls.push(['shell', sessionId]); return { terminalId: 'shell000000000000000001' }; },
          input: async (terminalId: string, data: string) => { bridge.inputs.push([terminalId, data]); },
          resize: async () => {}, ack: async () => {}, busy: async () => true,
          close: async (terminalId: string) => { bridge.calls.push(['close', terminalId]); return { closed: true }; },
          list: async () => ({ terminals: [] }), attach: async () => { throw new Error('none'); },
          onEvent: (callback: (event: unknown) => void) => { terminalListener = callback; return () => {}; },
        },
      }),
      git: {
        status: async () => {
          bridge.calls.push(['git-status']);
          if (!gitInstalled) throw new Error("Error invoking remote method 'git:status': Error: git is not installed or not on PATH.");
          return { repo: false };
        },
        diff: async () => ({ files: [] }), branches: async () => ({ local: [], remote: [] }),
        commit: async () => ({}), push: async () => ({}), commitMessage: async () => ({ message: '' }), cancelCommitMessage: async () => ({}),
      },
    };
    (window as unknown as { __setHost: (next: Record<string, unknown>) => void }).__setHost = (next) => { host = { ...host, ...next }; localListener({ type: 'host', host }); };
    (window as unknown as { __installGit: () => void }).__installGit = () => { gitInstalled = true; };
  }, { hostId: HOST_ID, remoteId: REMOTE_ID, steps: STEPS, scenario, auth: AUTH });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const bridge = (page: Page) => page.evaluate(() => {
  const { calls, inputs } = (window as unknown as { __bridge: Bridge }).__bridge;
  return { calls, inputs };
});
const emitTerminal = (page: Page, event: unknown) => page.evaluate((value) => (window as unknown as { __bridge: Bridge }).__bridge.emitTerminal(value), event);
const emitLocal = (page: Page, event: unknown) => page.evaluate((value) => (window as unknown as { __bridge: Bridge }).__bridge.emitLocal(value), event);
const hostsRegion = (page: Page) => page.getByRole('region', { name: 'Hosts' });
const step = (page: Page, label: string) => hostPage(page).getByRole('list', { name: 'Setup checks' }).getByRole('listitem').filter({ hasText: label });
const openHost = async (page: Page) => {
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
};
const panel = (page: Page) => page.locator('#side-panel');
// E: a fix started from the host's page opens among that page's terminal tabs.
const hostPage = (page: Page) => page.locator('.host-page');
const pageTabs = (page: Page) => page.getByRole('group', { name: 'Terminals on Dev box' });
const fitsOnScreen = async (page: Page, targets: import('@playwright/test').Locator[]) => {
  for (const target of targets) {
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(850);
    expect(box!.y + box!.height).toBeLessThanOrEqual(560);
  }
};

test('a refused key: the button opens ssh-copy-id in a terminal tab, shown exactly as it runs; Railyard types nothing', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'password');
  await openHost(page);
  const signIn = step(page, 'SSH sign-in');
  await expect(signIn.getByRole('img').first()).toHaveAccessibleName('Needs your action');
  const fix = signIn.getByRole('group', { name: 'Copy your SSH key to dev-box' });
  await expect(fix.getByText('ssh-copy-id dev-box', { exact: true })).toBeVisible();
  await expect(fix.getByText('asks for your password on dev-box once', { exact: false })).toBeVisible();
  await expect(signIn.getByRole('group', { name: 'Add your key to the SSH agent' }).getByText('ssh-add', { exact: true })).toBeVisible();
  const open = fix.getByRole('button', { name: 'Copy your SSH key to dev-box…' });
  await fitsOnScreen(page, [open]);
  await open.click();

  // A terminal tab, not tied to the session's folder: no session shell was opened.
  const tab = pageTabs(page).getByRole('tab', { name: 'Key sign-in · Dev box' });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const command = pageTabs(page).getByRole('group', { name: 'Command' });
  await expect(command.getByText('ssh-copy-id dev-box', { exact: true })).toBeVisible();
  await expect(command).toContainText('Railyard doesn’t see it');
  await expect(pageTabs(page).locator('.xterm-rows')).toContainText("dev-box's password:");
  expect((await bridge(page)).calls).toEqual([['openFix', HOST_ID, 'copy_ssh_key', true]]);
  expect((await bridge(page)).inputs, 'Railyard typed nothing').toEqual([]);
  await page.screenshot({ path: `review/assisted-fix-850x560-${process.platform}.png`, caret: 'hide' });

  // The user types the password; only that reaches the terminal.
  await pageTabs(page).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('pw');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await bridge(page)).inputs.map(([, data]) => data).join('')).toBe('pw\r');

  // The command exits; main checks the host again and it connects.
  await emitTerminal(page, { type: 'exit', terminalId: `fix${'1'.padStart(19, '0')}`, exitCode: 0, signal: null });
  await expect(command).toContainText('The command finished. Railyard checks Dev box again.');
  // C1: unlike a shell's tab, an assisted fix's tab stays open with its result.
  await page.waitForTimeout(300);
  await expect(command).toContainText('The command finished. Railyard checks Dev box again.');
  await emitLocal(page, { type: 'host-fix', hostId: HOST_ID, fix: 'copy_ssh_key', exitCode: 0 });
  await page.evaluate(() => (window as unknown as { __setHost: (next: Record<string, unknown>) => void }).__setHost({ status: 'connected', code: undefined, message: undefined,
    steps: [] }));
  await expect(hostsRegion(page).getByRole('button', { name: /Dev box/u }).getByRole('img', { name: 'Connected' })).toBeVisible();

  // The secondary fix opens its own tab.
  expect((await bridge(page)).calls.filter(([name]) => name === 'shell')).toEqual([]);
});

test('without terminals, the assisted command is shown with a copy button and Check again', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'password-no-terminals');
  await openHost(page);
  const signIn = step(page, 'SSH sign-in');
  await expect(signIn.getByText('ssh-copy-id dev-box', { exact: true })).toBeVisible();
  await expect(signIn.getByRole('button', { name: 'Copy your SSH key to dev-box…' })).toHaveCount(0);
  const copy = signIn.getByRole('button', { name: 'Copy the command to copy your SSH key' });
  await copy.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('ssh-copy-id dev-box');
  await signIn.getByRole('button', { name: 'Check again' }).click();
  await expect.poll(async () => (await bridge(page)).calls).toEqual([['connect', HOST_ID]]);
});

test('Pi account sign-in: next to the one-click copy, a terminal runs pi auth login on the host', async ({ page }) => {
  await openApp(page, 'pi-signin');
  await openHost(page);
  const signin = step(page, 'Pi sign-in');
  await expect(signin.getByRole('button', { name: 'Copy Pi setup from this computer…' })).toBeVisible();
  const login = signin.getByRole('group', { name: 'Sign in to openai-codex on dev-box' });
  await expect(login.getByText('ssh -t dev-box /home/me/.railyard/pi/1.10.0/node_modules/.bin/pi auth login openai-codex', { exact: true })).toBeVisible();
  await login.getByRole('button', { name: 'Sign in to openai-codex on dev-box…' }).click();
  await expect(pageTabs(page).getByRole('tab', { name: 'Pi sign-in · Dev box' })).toHaveAttribute('aria-selected', 'true');
  expect((await bridge(page)).calls).toEqual([['openFix', HOST_ID, 'pi_login', true]]);
});

test('linger refused: the sudo command runs on the host through ssh -t in a terminal tab', async ({ page }) => {
  await openApp(page, 'linger-refused');
  await openHost(page);
  const linger = step(page, 'Keep work running after logout');
  await linger.getByRole('button', { name: 'Keep work running after you log out of dev-box' }).click();
  await expect(linger.getByText('ssh -t dev-box sudo loginctl enable-linger me', { exact: true })).toBeVisible();
  await linger.getByRole('button', { name: 'Run it in a terminal…' }).click();
  await expect(pageTabs(page).getByRole('tab', { name: 'Linger · Dev box' })).toHaveAttribute('aria-selected', 'true');
  await expect(pageTabs(page).getByRole('group', { name: 'Command' }).getByText('ssh -t dev-box sudo loginctl enable-linger me', { exact: true })).toBeVisible();
  expect((await bridge(page)).calls).toEqual([['linger', HOST_ID], ['openFix', HOST_ID, 'sudo_linger', true]]);
  expect((await bridge(page)).inputs).toEqual([]);
});

test('git missing on the host: the Diff tab offers to install it in a terminal tab, and refreshes when it finishes', async ({ page }) => {
  await openApp(page, 'git');
  await page.getByRole('button', { name: /Remote project/u }).first().click();
  await page.getByRole('group', { name: 'Side panel' }).getByRole('button', { name: 'Diff' }).click();
  await expect(panel(page).getByText('git is not installed or not on PATH.')).toBeVisible();
  await panel(page).getByRole('button', { name: 'Install git on the host…' }).click();
  await expect(panel(page).getByRole('tab', { name: 'Install git · Dev box' })).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).getByRole('group', { name: 'Command' }).getByText('ssh -t dev-box sudo apt-get install git', { exact: true })).toBeVisible();
  expect((await bridge(page)).calls.filter(([name]) => name === 'openFix')).toEqual([['openFix', HOST_ID, 'install_git', true]]);
  await emitTerminal(page, { type: 'exit', terminalId: `fix${'1'.padStart(19, '0')}`, exitCode: 0, signal: null });
  await expect(panel(page).getByRole('group', { name: 'Command' })).toContainText('The command finished. Railyard refreshes the Diff tab.');
  await page.evaluate(() => (window as unknown as { __installGit: () => void }).__installGit());
  const before = (await bridge(page)).calls.filter(([name]) => name === 'git-status').length;
  await panel(page).getByRole('tab', { name: 'Diff' }).click();
  await emitLocal(page, { type: 'host-fix', hostId: HOST_ID, fix: 'install_git', exitCode: 0 });
  await expect(panel(page).getByText('Not a git repository')).toBeVisible();
  expect((await bridge(page)).calls.filter(([name]) => name === 'git-status').length).toBeGreaterThan(before);
});
