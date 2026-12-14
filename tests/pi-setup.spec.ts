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
    // Rows are a provider's parts: its key, its models and a base URL set only by an environment variable.
    const part = (provider: string, name: string | null, status: string, label: string, extra: Record<string, unknown> = {}) => ({
      id: name ? `${provider}/${name}` : provider, provider, part: name, kind: 'api_key', status, label, models: 0,
      checkable: status === 'will_add' || status === 'different', checked: status === 'will_add', ...extra,
    });
    const rows = {
      to_host: [
        part('azure', 'key', 'same', 'API key', { destination: { kind: 'api_key', models: 0 } }),
        part('azure', 'models', 'will_add', '7 models', { models: 7, destination: { kind: 'api_key', models: 0 } }),
        part('azure', 'baseUrl', 'will_add', 'https://…@team.openai.azure.com/', { envVar: 'AZURE_OPENAI_BASE_URL', url: 'https://…@team.openai.azure.com/' }),
        part('openai', 'key', 'will_add', 'API key from OPENAI_API_KEY', { envVars: ['OPENAI_API_KEY'] }),
        part('openai', 'models', 'will_add', '2 models', { models: 2 }),
        part('anthropic', 'key', 'different', 'API key', { destination: { kind: 'api_key', models: 0 } }),
        part('groq', 'key', 'same', 'API key', { destination: { kind: 'api_key', models: 0 } }),
        { ...part('openai-codex', null, 'account', 'Account sign-in', { signIn: 'ssh -t dev-box pi auth login openai-codex' }), kind: 'account' },
        { ...part('mistral', 'key', 'env', 'Key from an environment variable', { envVars: ['MISTRAL_API_KEY'] }), kind: 'env' },
        part('claude-bridge', null, 'extension', 'Needs a Pi extension, not copied'),
      ],
      from_host: [
        part('proxy', 'models', 'different', '3 models', { models: 3, destination: { kind: 'api_key', models: 3 },
          baseUrlChange: { from: ['https://proxy.example/v1'], to: ['https://elsewhere.example/v1'], env: [] }, needsConfirmation: true }),
        part('hostonly', 'key', 'will_add', 'API key'),
        part('hostonly', 'models', 'will_add', '1 model', { models: 1, baseUrlChange: { from: [], to: ['https://hostonly.example/v1'], env: [] }, needsConfirmation: true, unlessKey: true }),
        part('proxy', 'baseUrl', 'other', 'https://proxy-env.example/', { envVar: 'AZURE_OPENAI_BASE_URL', url: 'https://proxy-env.example/', destEnvVar: 'AZURE_OPENAI_BASE_URL' }),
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
          const ids = [...new Set(providers.map((id) => id.slice(0, id.indexOf('/'))))];
          return {
            direction: 'to_host', hostId, providers: { added: ids.filter((id) => id !== 'anthropic'), replaced: ids.filter((id) => id === 'anthropic'), kept: [], skipped: [], held: [] },
            selection: { outcome: 'added_missing', leftOut: 0, notDefined: providers.includes('azure/models') ? [] : ['azure/grok-4.7'] }, files: { models: 'written', auth: 'written', settings: 'written' },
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
// E: a host's row opens its page, which offers the copies.
const hostPage = (page: Page) => page.locator('.host-page');

test('a host stopped at sign-in offers a copy; rows start checked or unchecked by status; Copy names what moves', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, { hostStatus: 'attention', code: 'pi_signin' });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  const offer = hostPage(page).getByRole('button', { name: 'Copy Pi setup from this computer…' });
  await expect(hostPage(page).getByRole('button', { name: 'Copy Pi setup to this host…' })).toBeVisible();
  await expect(hostPage(page).getByRole('button', { name: 'Import Pi setup from this host…' })).toBeVisible();
  await offer.click();
  const dialog = page.getByRole('dialog', { name: 'Copy Pi setup to Dev box' });
  await expect(dialog.getByRole('list', { name: 'What to copy' })).toBeVisible();

  // Each part is its own row: a missing part starts checked, a different one unchecked.
  const azureModels = dialog.getByRole('checkbox', { name: 'azure: add 7 models' });
  await expect(azureModels).toBeChecked();
  await expect(azureModels).toHaveAccessibleDescription('7 models');
  const azureUrl = dialog.getByRole('checkbox', { name: 'azure: base URL from AZURE_OPENAI_BASE_URL' });
  await expect(azureUrl).toBeChecked();
  await expect(azureUrl).toHaveAccessibleDescription('https://…@team.openai.azure.com/');
  await expect(dialog.getByRole('checkbox', { name: 'openai: API key' })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'openai: API key' })).toHaveAccessibleDescription('API key from OPENAI_API_KEY');
  await expect(dialog.getByRole('checkbox', { name: 'openai: add 2 models' })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'Replace Dev box’s anthropic key' })).not.toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'Add missing models' })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: /Replace the whole selection/u })).not.toBeChecked();
  // Same, account, env and extension rows have no checkbox.
  await expect(dialog.getByRole('checkbox')).toHaveCount(7);
  await expect(dialog.getByText('azure: API key', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Already the same on Dev box')).toHaveCount(2);
  await expect(dialog.getByText('ssh -t dev-box pi auth login openai-codex', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Key from MISTRAL_API_KEY. Set it on Dev box.')).toBeVisible();
  await expect(dialog.getByText('Needs a Pi extension, not copied')).toBeVisible();
  await expect(dialog.getByText('API keys will be saved in Pi’s folder on Dev box. Anyone who can sign in as you there can read them.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy 1 API key, 1 base URL and 9 models' })).toBeEnabled();

  // It fits at 850 × 560.
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(560);
  expect(box.x + box.width).toBeLessThanOrEqual(850);
  await expect(dialog.getByRole('button', { name: /^Copy 1 API key/u })).toBeInViewport({ ratio: 1 });

  // Checking a different part replaces it; unchecking a part drops only that part.
  await dialog.getByRole('checkbox', { name: 'Replace Dev box’s anthropic key' }).check();
  await expect(dialog.getByRole('button', { name: 'Copy 2 API keys, 1 base URL and 9 models' })).toBeVisible();
  await azureModels.uncheck();
  await expect(dialog.getByRole('button', { name: 'Copy 2 API keys, 1 base URL and 2 models' })).toBeVisible();
  for (const name of ['openai: API key', 'openai: add 2 models', 'azure: base URL from AZURE_OPENAI_BASE_URL', 'Replace Dev box’s anthropic key']) {
    await dialog.getByRole('checkbox', { name }).uncheck();
  }
  await expect(dialog.getByRole('button', { name: 'Copy the model selection' })).toBeEnabled();
  await dialog.getByRole('checkbox', { name: 'Add missing models' }).uncheck();
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toBeDisabled();

  // Replace the whole selection turns the selection row back on.
  await azureUrl.check();
  await dialog.getByRole('checkbox', { name: /Replace the whole selection/u }).check();
  await expect(dialog.getByRole('checkbox', { name: 'Add missing models' })).toBeChecked();
  await dialog.getByRole('button', { name: 'Copy 1 base URL' }).click();
  await expect(dialog.getByRole('button', { name: 'Copying…' })).toBeDisabled();
  const result = dialog.getByRole('status', { name: 'Copy result' });
  await expect(result.getByRole('heading', { name: 'Copied to Dev box' })).toBeVisible();
  await expect(result).toContainText('Copiedazure');
  await expect(result).toContainText('openai-codex (account sign-in, sign in there)');
  // The selection named a model only the unchecked Azure models define.
  await expect(result).toContainText('Left out of the model selection: grok-4.7 (not defined on Dev box).');
  await expect(result).toContainText('On Dev box: /home/me/.pi/agent/auth.json.railyard-backup-20261213T120000000Z');
  await expect(result).toContainText('Dev box is connected.');
  await expect(dialog.getByRole('button', { name: 'Done' })).toBeFocused();
  const recorded = await calls(page);
  expect(recorded.filter(([kind]) => kind === 'apply')).toEqual([['apply', `${'T'.repeat(31)}1`, { providers: ['azure/baseUrl'], selection: 'replace', confirmedBaseUrls: [] }]]);
  expect(recorded.some(([kind]) => kind === 'cancel')).toBe(false);
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
});

test('keyboard only: focus moves in and stays in the dialog, Escape cancels the plan and returns focus', async ({ page }) => {
  await openApp(page, { hostStatus: 'connected' });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await expect(hostPage(page).getByRole('button', { name: 'Copy Pi setup from this computer…' })).toHaveCount(0);
  const opener = hostPage(page).getByRole('button', { name: 'Copy Pi setup to this host…' });
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Copy Pi setup to Dev box' });
  await expect(dialog.getByRole('checkbox', { name: 'azure: add 7 models' })).toBeFocused();
  // Tab cycles within the dialog.
  for (let index = 0; index < 14; index++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await dialog.getByRole('checkbox', { name: 'azure: add 7 models' }).focus();
  await page.keyboard.press('Space');
  await expect(dialog.getByRole('checkbox', { name: 'azure: add 7 models' })).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect.poll(async () => (await calls(page)).filter(([kind]) => kind === 'cancel')).toEqual([['cancel', `${'T'.repeat(31)}1`]]);
});

test('an import with a changed base URL shows both URLs and copies that provider only once confirmed', async ({ page }) => {
  await openApp(page, { hostStatus: 'connected' });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await hostPage(page).getByRole('button', { name: 'Import Pi setup from this host…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import Pi setup from Dev box' });
  const hostKey = dialog.getByRole('checkbox', { name: 'hostonly: API key' });
  await expect(hostKey).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'hostonly: add 1 model' })).toBeChecked();
  const proxy = dialog.getByRole('checkbox', { name: 'Replace this computer’s proxy models' });
  await expect(proxy).not.toBeChecked();
  await expect(dialog.getByText('API keys will be saved', { exact: false })).toHaveCount(0);
  await expect(dialog.getByText('This computer sets its own with AZURE_OPENAI_BASE_URL. Not copied.', { exact: false })).toBeVisible();
  // A new provider with its own key needs no confirmation; without its key, its URL does.
  await expect(dialog.getByRole('group', { name: 'New URL for hostonly' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Copy 1 API key and 1 model' })).toBeVisible();
  await hostKey.uncheck();
  const hostUrls = dialog.getByRole('group', { name: 'New URL for hostonly' });
  await expect(hostUrls).toContainText('https://hostonly.example/v1');
  await expect(dialog.getByRole('button', { name: 'Copy', exact: true })).toBeDisabled();
  await hostKey.check();
  await expect(hostUrls).toHaveCount(0);
  await proxy.check();
  const urls = dialog.getByRole('group', { name: 'New URL for proxy' });
  await expect(urls).toContainText('https://proxy.example/v1');
  await expect(urls).toContainText('https://elsewhere.example/v1');
  await expect(urls).toContainText('Not copied until you confirm the new URL.');
  // Until confirmed, the provider is not counted.
  await expect(dialog.getByRole('button', { name: 'Copy 1 API key and 1 model' })).toBeVisible();
  await urls.getByRole('checkbox', { name: 'Use the new URL for proxy' }).check();
  await dialog.getByRole('button', { name: 'Copy 1 API key and 4 models' }).click();
  await expect(dialog.getByRole('status', { name: 'Copy result' })).toBeVisible();
  const recorded = await calls(page);
  expect(recorded.find(([kind]) => kind === 'apply')?.[2]).toEqual({ providers: ['proxy/models', 'hostonly/key', 'hostonly/models'], selection: 'skip', confirmedBaseUrls: ['proxy'] });
});

test('a failed copy shows the error and can start over with a new plan', async ({ page }) => {
  await openApp(page, { hostStatus: 'attention', code: 'pi_no_models', applyFails: true });
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await hostPage(page).getByRole('button', { name: 'Copy Pi setup from this computer…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Copy Pi setup to Dev box' });
  await dialog.getByRole('button', { name: 'Copy 1 API key, 1 base URL and 9 models' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Railyard could not reach dev-box.');
  await expect(dialog.getByRole('button', { name: 'Close' }).last()).toBeFocused();
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await expect(dialog.getByRole('checkbox', { name: 'azure: add 7 models' })).toBeChecked();
  expect((await calls(page)).filter(([kind]) => kind === 'plan')).toHaveLength(2);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await calls(page)).filter(([kind]) => kind === 'cancel')).toEqual([['cancel', `${'T'.repeat(31)}2`]]);
});
