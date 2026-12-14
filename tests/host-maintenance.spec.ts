// Browser tests for the host panel's H6 actions: Pi's environment with Reload environment,
// Test Pi, Remove Railyard from this host (with its confirmation), and a relay that won't start
// showing the end of relay.log. The page gets a stand-in for the Electron bridge.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const HOST_ID = '11111111-1111-4111-8111-111111111111';
const STEPS: [string, string][] = [
  ['reach', 'Reach the host'], ['host_key', 'Host key'], ['sign_in', 'SSH sign-in'], ['platform', 'Platform'], ['node', 'Node.js'], ['pi', 'Pi'],
  ['linger', 'Keep work running after logout'], ['relay_files', 'Relay folder'], ['relay_install', 'Install the relay'], ['relay_start', 'Start the relay'], ['pi_signin', 'Pi sign-in'],
];
const FALLBACK = 'Pi on Dev box uses the plain SSH environment, so settings in your shell startup files (such as ~/.bashrc) don\'t reach it: your login shell (bash) did not finish starting within 10 seconds. Check that "bash -ilc true" finishes quickly on Dev box. Then reload the environment.';
const OK = 'Pi on Dev box uses your login shell\'s environment (bash), as your terminal there does.';
const AZURE = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';
const STUCK = 'The relay on dev-box did not start, even after a second try. The last lines of ~/.railyard/relay/relay.log there are below; the log never holds prompts or replies. Fix what it shows, then retry.';

type Scenario = 'connected' | 'relay-stuck';

async function openApp(page: Page, scenario: Scenario) {
  await page.addInitScript(({ hostId, steps, scenario, fallback, ok, azure, stuck }) => {
    const calls: unknown[][] = [];
    const win = window as unknown as { __calls: unknown[][]; railyard: unknown };
    win.__calls = calls;
    let listener: (event: unknown) => void = () => {};
    const view = (stop: number, status: string, extra: Record<string, unknown> = {}) => steps.map(([id, label], index) => ({
      id, label, status: index < stop ? 'ok' : index === stop ? status : 'pending', ...(index === stop ? extra : {}),
    }));
    let host: Record<string, unknown> = scenario === 'connected'
      ? { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, status: 'connected', steps: view(11, 'ok'),
        environment: { status: 'fallback', reason: 'timeout', shell: 'bash', message: fallback } }
      : { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, status: 'attention', code: 'relay_start', message: stuck,
        steps: view(9, 'failed', { code: 'relay_start', message: stuck, log: ['2026-12-13T10:00:00.000Z [4242] daemon started', 'railyard-relay: listen EADDRINUSE: address already in use /home/me/.railyard/relay/relay.sock'] }) };
    let tests = 0;
    win.railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }] }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async () => ({ accepted: true }),
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => [],
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string, id?: string) => ({ hostId: id ?? 'local' }),
      onEvent: (callback: (event: unknown) => void) => { listener = callback; return () => {}; },
      hosts: {
        list: async () => [host], add: async () => host, remove: async () => ({ removed: true }),
        connect: async (id: string) => { calls.push(['connect', id]); return host; },
        disconnect: async () => host, setAutoReconnect: async () => host,
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: [] }),
        planPiSetupCopy: async () => { throw new Error('not in this test'); },
        cancelPiSetupCopy: async () => ({ cancelled: true }),
        terminals: async () => ({ connected: true, terminals: [] }),
        closeTerminal: async () => ({ closed: true }),
        reloadEnvironment: async (id: string) => {
          calls.push(['reloadEnvironment', id]);
          await new Promise((resolve) => setTimeout(resolve, 150));
          host = { ...host, environment: { status: 'ok', shell: 'bash', message: ok } };
          listener({ type: 'host', host });
          return host;
        },
        // The first test fails with Pi's own error, the second answers.
        testPi: async (id: string) => {
          calls.push(['testPi', id]);
          await new Promise((resolve) => setTimeout(resolve, 150));
          return ++tests === 1 ? { ok: false, modelId: 'test/test-model', modelName: 'Test Model', errorMessage: azure }
            : { ok: true, modelId: 'test/test-model', modelName: 'Test Model', reply: 'Hello! How can I help?' };
        },
        removeRailyard: async (id: string, confirm: boolean) => {
          calls.push(['removeRailyard', id, confirm]);
          host = { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, status: 'disconnected', code: 'removed', removed: true,
            message: 'Railyard was removed from Dev box: the relay was stopped and ~/.railyard was deleted. ~/.pi (Pi\'s settings, sign-ins and sessions) was left alone. Connect to set Railyard up there again.' };
          listener({ type: 'host', host });
          return host;
        },
      },
    };
  }, { hostId: HOST_ID, steps: STEPS, scenario, fallback: FALLBACK, ok: OK, azure: AZURE, stuck: STUCK });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const hostsRegion = (page: Page) => page.getByRole('region', { name: 'Hosts' });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: unknown[][] }).__calls);
// E: a host's row opens its page, which has its tools.
const hostPage = (page: Page) => page.locator('.host-page');
const tools = (page: Page) => hostPage(page).getByRole('group', { name: 'Railyard on Dev box' });

test('Pi\'s environment: the fallback is explained, Reload environment fixes it, and Test Pi shows Pi\'s error, then its reply', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'connected');
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await expect(tools(page).getByRole('note')).toHaveText(FALLBACK);
  // Keyboard only: Tab reaches the buttons.
  const reload = tools(page).getByRole('button', { name: 'Reload environment' });
  await reload.focus();
  await page.keyboard.press('Enter');
  await expect(tools(page).getByRole('button', { name: 'Reloading environment…' })).toBeDisabled();
  await expect(tools(page).getByRole('note')).toHaveText(OK);
  await expect(reload).toBeEnabled();

  await tools(page).getByRole('button', { name: 'Test Pi' }).click();
  await expect(tools(page).getByRole('button', { name: 'Testing Pi…' })).toBeVisible();
  await expect(tools(page).getByRole('status')).toHaveText(`Pi failed (Test Model): ${AZURE}`);
  await expect(tools(page).getByRole('status')).toHaveClass(/host-error/u);
  await tools(page).getByRole('button', { name: 'Test Pi' }).click();
  await expect(tools(page).getByRole('status')).toHaveText('Pi answered (Test Model): “Hello! How can I help?”');
  expect(await calls(page)).toEqual([['reloadEnvironment', HOST_ID], ['testPi', HOST_ID], ['testPi', HOST_ID]]);
  await page.screenshot({ path: `review/host-tools-850x560-${process.platform}.png`, caret: 'hide' });
});

test('Remove Railyard from this host asks first, says ~/.pi is left alone, and does nothing when declined', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'connected');
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  const dialogs: string[] = [];
  page.once('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  await tools(page).getByRole('button', { name: 'Remove Railyard from this host…' }).click();
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain('Remove Railyard from Dev box?');
  expect(dialogs[0]).toContain('stops the relay on dev-box, with its terminals and any Pi work running there, and deletes ~/.railyard');
  expect(dialogs[0]).toContain('~/.pi (Pi\'s settings, sign-ins and sessions) is left alone.');
  expect(await calls(page)).toEqual([]);

  page.once('dialog', (dialog) => { void dialog.accept(); });
  await tools(page).getByRole('button', { name: 'Remove Railyard from this host…' }).click();
  await expect(hostPage(page).getByText(/Railyard was removed from Dev box.*~\/\.pi \(Pi's settings, sign-ins and sessions\) was left alone/u)).toBeVisible();
  expect(await calls(page)).toEqual([['removeRailyard', HOST_ID, true]]);
  // Removed: no environment, Test Pi or second removal; Connect sets it up again.
  await expect(tools(page).getByRole('button')).toHaveCount(0);
  await expect(hostPage(page).getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
});

test('a relay that won\'t start shows ✕ with the last lines of relay.log', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'relay-stuck');
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  const step = hostPage(page).getByRole('list', { name: 'Setup checks' }).getByRole('listitem').filter({ hasText: 'Start the relay' });
  await expect(step.getByText(STUCK)).toBeVisible();
  const log = step.getByLabel('Last lines of relay.log');
  await expect(log).toContainText('listen EADDRINUSE: address already in use');
  await expect(log).toBeInViewport();
  await page.screenshot({ path: `review/relay-stuck-850x560-${process.platform}.png`, caret: 'hide' });
});
