// Browser tests for the "Copy Pi setup" dialog (S4). The page gets a minimal stand-in for the
// Electron bridge, so the real window (LocalApp) renders; its plans are fake and secret-free.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const HOST_ID = '11111111-1111-4111-8111-111111111111';

type MockOptions = { hostStatus: 'attention' | 'connected'; code?: string; applyFails?: boolean };

async function openApp(page: Page, options: MockOptions) {
  await page.addInitScript(({ hostId, hostStatus, code, applyFails }) => {
    const calls: unknown[][] = [];
    (window as unknown as { __calls: unknown[][] }).__calls = calls;
    const host = {
      id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, status: hostStatus,
      ...(hostStatus === 'attention' ? { message: 'Pi on dev-box is not signed in. Run "ssh dev-box", start pi and sign in.', code } : {}),
    };
    const rows = {
      to_host: [
        { id: 'azure', kind: 'api_key', status: 'will_add', label: 'API key and 7 models', models: 7, checkable: true, checked: true },
        { id: 'openai', kind: 'api_key', status: 'will_add', label: 'API key and 2 models', models: 2, checkable: true, checked: true },
        { id: 'anthropic', kind: 'api_key', status: 'different', label: 'API key', models: 0, checkable: true, checked: false, destination: { kind: 'api_key', models: 0 } },
        { id: 'groq', kind: 'api_key', status: 'same', label: 'API key', models: 0, checkable: false, checked: false, destination: { kind: 'api_key', models: 0 } },
        { id: 'openai-codex', kind: 'account', status: 'account', label: 'Account sign-in', models: 0, checkable: false, checked: false, signIn: 'ssh -t dev-box pi auth login openai-codex' },
        { id: 'envkey', kind: 'env', status: 'env', label: 'Key from an environment variable', models: 0, checkable: false, checked: false, envVars: ['ENVKEY_API_KEY'] },
      ],
      from_host: [
        { id: 'proxy', kind: 'api_key', status: 'different', label: 'API key and 3 models', models: 3, checkable: true, checked: false, destination: { kind: 'api_key', models: 3 },
          baseUrlChange: { from: ['https://proxy.example/v1'], to: ['https://elsewhere.example/v1'], env: [] }, needsConfirmation: true },
        { id: 'hostonly', kind: 'api_key', status: 'will_add', label: 'API key and 1 model', models: 1, checkable: true, checked: true },
      ],
    };
    let plans = 0;
    const api = {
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
      onEvent: () => () => {},
      hosts: {
        list: async () => [host],
        add: async () => host,
        remove: async () => ({ removed: true }),
        connect: async () => host,
        disconnect: async () => host,
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: [] }),
        setAutoReconnect: async () => host,
        planPiSetupCopy: async (id: string, direction: 'to_host' | 'from_host') => {
          calls.push(['plan', id, direction]);
          const token = `${'T'.repeat(31)}${++plans}`;
          return {
            token, direction, hostId: id, hostLabel: 'Dev box', expiresAt: Date.now() + 600_000,
            source: { status: 'ok', files: { auth: 'ok', models: 'ok', settings: 'ok' }, skippedProviders: 0 },
            destination: { status: 'ok', files: { auth: 'ok', models: 'ok', settings: 'ok' } },
            providers: rows[direction],
            selection: direction === 'to_host' ? { status: 'different', models: 12, missingModels: 9, defaultDecision: 'add' } : { status: 'same', models: 4, missingModels: 0, defaultDecision: 'skip' },
          };
        },
        applyPiSetupCopy: async (token: string, choices: unknown) => {
          calls.push(['apply', token, choices]);
          await new Promise((resolve) => setTimeout(resolve, 150));
          if (applyFails) throw new Error("Error invoking remote method 'hosts:apply-pi-setup-copy': Error: Railyard could not reach dev-box.");
          const { providers } = choices as { providers: string[] };
          return {
            direction: 'to_host', hostId, providers: { added: providers.filter((id) => id !== 'anthropic'), replaced: providers.filter((id) => id === 'anthropic'), kept: [], skipped: [], held: [] },
            selection: { outcome: 'added_missing', leftOut: 0 }, files: { models: 'written', auth: 'written', settings: 'written' },
            backups: ['/home/me/.pi/agent/auth.json.railyard-backup-20261213T120000000Z'],
            leftOut: { providers: [{ provider: 'openai-codex', reason: 'account' }], selection: 0 }, reloaded: false,
            refresh: { target: hostId, status: 'connected' },
          };
        },
        cancelPiSetupCopy: async (token: string) => { calls.push(['cancel', token]); return { cancelled: true }; },
      },
    };
    (window as unknown as { railyard: unknown }).railyard = api;
  }, { hostId: HOST_ID, ...options });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: unknown[][] }).__calls);
const hostsRegion = (page: Page) => page.getByRole('region', { name: 'Hosts' });

test('a host stopped at sign-in offers a copy; rows start checked or unchecked by status; Copy names what moves', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, { hostStatus: 'attention', code: 'pi_signin' });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  const offer = hostsRegion(page).getByRole('button', { name: 'Copy Pi setup from this computer…' });
  await expect(hostsRegion(page).getByRole('button', { name: 'Copy Pi setup to this host…' })).toBeVisible();
  await expect(hostsRegion(page).getByRole('button', { name: 'Import Pi setup from this host…' })).toBeVisible();
  await offer.click();
  const dialog = page.getByRole('dialog', { name: 'Copy Pi setup to Dev box' });
  await expect(dialog.getByRole('list', { name: 'What to copy' })).toBeVisible();

  await expect(dialog.getByRole('checkbox', { name: 'azure', exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'azure', exact: true })).toHaveAccessibleDescription('API key and 7 models');
  await expect(dialog.getByRole('checkbox', { name: 'openai', exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'Replace Dev box’s anthropic key' })).not.toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'Add missing models' })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: /Replace the whole selection/u })).not.toBeChecked();
  // Same, account and env rows have no checkbox.
  await expect(dialog.getByRole('checkbox')).toHaveCount(5);
  await expect(dialog.getByText('Already the same on Dev box')).toBeVisible();
  await expect(dialog.getByText('ssh -t dev-box pi auth login openai-codex', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Key from ENVKEY_API_KEY. Set it on Dev box.')).toBeVisible();
  await expect(dialog.getByText('API keys will be saved in Pi’s folder on Dev box. Anyone who can sign in as you there can read them.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy 2 API keys and 9 models' })).toBeEnabled();

  // It fits at 850 × 560.
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(560);
  expect(box.x + box.width).toBeLessThanOrEqual(850);
  await expect(dialog.getByRole('button', { name: /^Copy 2 API keys/u })).toBeInViewport({ ratio: 1 });

  // Checking a different provider replaces it; unchecking everything disables Copy.
  await dialog.getByRole('checkbox', { name: 'Replace Dev box’s anthropic key' }).check();
  await expect(dialog.getByRole('button', { name: 'Copy 3 API keys and 9 models' })).toBeVisible();
  for (const name of ['azure', 'openai']) await dialog.getByRole('checkbox', { name, exact: true }).uncheck();
  await dialog.getByRole('checkbox', { name: 'Replace Dev box’s anthropic key' }).uncheck();
  await expect(dialog.getByRole('button', { name: 'Copy the model selection' })).toBeEnabled();
  await dialog.getByRole('checkbox', { name: 'Add missing models' }).uncheck();
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toBeDisabled();

  // Replace the whole selection turns the selection row back on.
  await dialog.getByRole('checkbox', { name: 'azure', exact: true }).check();
  await dialog.getByRole('checkbox', { name: /Replace the whole selection/u }).check();
  await expect(dialog.getByRole('checkbox', { name: 'Add missing models' })).toBeChecked();
  await dialog.getByRole('button', { name: 'Copy 1 API key and 7 models' }).click();
  await expect(dialog.getByRole('button', { name: 'Copying…' })).toBeDisabled();
  const result = dialog.getByRole('status', { name: 'Copy result' });
  await expect(result.getByRole('heading', { name: 'Copied to Dev box' })).toBeVisible();
  await expect(result).toContainText('Copiedazure');
  await expect(result).toContainText('openai-codex (account sign-in, sign in there)');
  await expect(result).toContainText('On Dev box: /home/me/.pi/agent/auth.json.railyard-backup-20261213T120000000Z');
  await expect(result).toContainText('Dev box is connected.');
  await expect(dialog.getByRole('button', { name: 'Done' })).toBeFocused();
  const recorded = await calls(page);
  expect(recorded.filter(([kind]) => kind === 'apply')).toEqual([['apply', `${'T'.repeat(31)}1`, { providers: ['azure'], selection: 'replace', confirmedBaseUrls: [] }]]);
  expect(recorded.some(([kind]) => kind === 'cancel')).toBe(false);
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
});

test('keyboard only: focus moves in and stays in the dialog, Escape cancels the plan and returns focus', async ({ page }) => {
  await openApp(page, { hostStatus: 'connected' });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await expect(hostsRegion(page).getByRole('button', { name: 'Copy Pi setup from this computer…' })).toHaveCount(0);
  const opener = hostsRegion(page).getByRole('button', { name: 'Copy Pi setup to this host…' });
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Copy Pi setup to Dev box' });
  await expect(dialog.getByRole('checkbox', { name: 'azure', exact: true })).toBeFocused();
  // Tab cycles within the dialog.
  for (let index = 0; index < 14; index++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await dialog.getByRole('checkbox', { name: 'azure', exact: true }).focus();
  await page.keyboard.press('Space');
  await expect(dialog.getByRole('checkbox', { name: 'azure', exact: true })).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect.poll(async () => (await calls(page)).filter(([kind]) => kind === 'cancel')).toEqual([['cancel', `${'T'.repeat(31)}1`]]);
});

test('an import with a changed base URL shows both URLs and copies that provider only once confirmed', async ({ page }) => {
  await openApp(page, { hostStatus: 'connected' });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await hostsRegion(page).getByRole('button', { name: 'Import Pi setup from this host…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import Pi setup from Dev box' });
  await expect(dialog.getByRole('checkbox', { name: 'hostonly', exact: true })).toBeChecked();
  const proxy = dialog.getByRole('checkbox', { name: 'Replace this computer’s proxy key' });
  await expect(proxy).not.toBeChecked();
  await expect(dialog.getByText('API keys will be saved', { exact: false })).toHaveCount(0);
  await expect(dialog.getByText('Already the same on this computer')).toBeVisible();
  await proxy.check();
  const urls = dialog.getByRole('group', { name: 'New URL for proxy' });
  await expect(urls).toContainText('https://proxy.example/v1');
  await expect(urls).toContainText('https://elsewhere.example/v1');
  await expect(urls).toContainText('Not copied until you confirm the new URL.');
  // Until confirmed, the provider is not counted.
  await expect(dialog.getByRole('button', { name: 'Copy 1 API key and 1 model' })).toBeVisible();
  await urls.getByRole('checkbox', { name: 'Use the new URL for proxy' }).check();
  await dialog.getByRole('button', { name: 'Copy 2 API keys and 4 models' }).click();
  await expect(dialog.getByRole('status', { name: 'Copy result' })).toBeVisible();
  const recorded = await calls(page);
  expect(recorded.find(([kind]) => kind === 'apply')?.[2]).toEqual({ providers: ['proxy', 'hostonly'], selection: 'skip', confirmedBaseUrls: ['proxy'] });
});

test('a failed copy shows the error and can start over with a new plan', async ({ page }) => {
  await openApp(page, { hostStatus: 'attention', code: 'pi_no_models', applyFails: true });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await hostsRegion(page).getByRole('button', { name: 'Copy Pi setup from this computer…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Copy Pi setup to Dev box' });
  await dialog.getByRole('button', { name: 'Copy 2 API keys and 9 models' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Railyard could not reach dev-box.');
  await expect(dialog.getByRole('button', { name: 'Close' }).last()).toBeFocused();
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await expect(dialog.getByRole('checkbox', { name: 'azure', exact: true })).toBeChecked();
  expect((await calls(page)).filter(([kind]) => kind === 'plan')).toHaveLength(2);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await calls(page)).filter(([kind]) => kind === 'cancel')).toEqual([['cancel', `${'T'.repeat(31)}2`]]);
});
