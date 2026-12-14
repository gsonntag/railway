// Browser tests for the app's chrome: the sidebar header (I), the composer's credential chip
// (F1) and the sidebar footer (F2). The page gets a stand-in for the Electron bridge whose Pi
// status, sign-in and hosts each test sets.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { productName } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { productName: string };

type Options = {
  local?: PiRuntimeInfo;
  auth?: PiAuthInfo | 'fail';
  hosts?: Array<{ id: string; label: string; status: HostStatus; runtime?: PiRuntimeInfo }>;
};
type Fake = { checks: number; inspects: number; auth: PiAuthInfo | 'fail'; local: PiRuntimeInfo };

const models = [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }];
const ready: PiRuntimeInfo = { status: 'ready', version: '1.9.1', models };

async function openApp(page: Page, options: Options = {}) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(({ local, auth, hosts }) => {
    const fake: Fake = { checks: 0, inspects: 0, auth, local };
    (window as unknown as { __fake: Fake }).__fake = fake;
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async (hostId?: string) => {
        if (!hostId) { fake.inspects += 1; return fake.local; }
        return hosts.find(({ id }) => id === hostId)?.runtime ?? { status: 'unsupported', message: 'Not connected.' };
      },
      checkAuth: async () => {
        fake.checks += 1;
        if (fake.auth === 'fail') throw new Error('check failed');
        return fake.auth;
      },
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async () => ({ accepted: true }),
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => [],
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string | null, id?: string) => ({ hostId: id ?? 'local' }),
      onEvent: () => () => {},
      hosts: {
        list: async () => hosts.map(({ id, label, status }) => ({ id, kind: 'ssh', label, alias: label.toLowerCase().replace(/ /gu, '-'), status, autoReconnect: false })),
        connect: async () => { throw new Error('not used'); },
        disconnect: async () => { throw new Error('not used'); },
      },
    };
  }, { local: options.local ?? ready, auth: options.auth ?? { status: 'ready', provider: 'azure', source: 'api-key' }, hosts: options.hosts ?? [] });
  await page.goto('/');
}

const sidebar = (page: Page) => page.locator('aside.sidebar');

test('I: the sidebar header is the product name from package.json, without an icon', async ({ page }) => {
  await openApp(page);
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  const brand = sidebar(page).locator('.brand');
  await expect(brand).toHaveText(productName);
  await expect(brand.locator('svg')).toHaveCount(0);
  await expect(page).toHaveTitle(productName);
});

const chip = (page: Page) => page.locator('.composer-footer button.credential-status');
const checks = (page: Page) => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.checks);
const setAuth = (page: Page, auth: PiAuthInfo | 'fail') => page.evaluate((value) => { (window as unknown as { __fake: Fake }).__fake.auth = value; }, auth);

test('F1: no credential chip when Pi is signed in and ready', async ({ page }) => {
  await openApp(page);
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await expect.poll(() => checks(page)).toBe(1);
  await expect(chip(page)).toHaveCount(0);
  await expect(page.getByText('azure · API key')).toHaveCount(0);
});

test('F1: not signed in shows the chip, and a click checks again until it goes away', async ({ page }) => {
  await openApp(page, { auth: { status: 'not_ready', provider: 'azure' } });
  await expect(chip(page)).toHaveText('Sign in to Pi');
  await expect(chip(page)).toBeEnabled();
  await chip(page).click();
  await expect.poll(() => checks(page)).toBe(2);
  await expect(chip(page)).toHaveText('Sign in to Pi');
  await setAuth(page, { status: 'ready', provider: 'azure', source: 'sign-in' });
  await chip(page).click();
  await expect(chip(page)).toHaveCount(0);
  expect(await checks(page)).toBe(3);
});

test('F1: a rejected key or a failed check shows the chip with a recheck', async ({ page }) => {
  await openApp(page, { auth: { status: 'invalid', provider: 'azure', source: 'api-key' } });
  await expect(chip(page)).toHaveText('Check Pi sign-in');
  await setAuth(page, 'fail');
  await chip(page).click();
  await expect.poll(() => checks(page)).toBe(2);
  await expect(chip(page)).toHaveText('Check Pi sign-in');
  await setAuth(page, { status: 'ready', provider: 'azure', source: 'api-key' });
  await chip(page).click();
  await expect(chip(page)).toHaveCount(0);
});

test('F1: a failed first check shows the chip', async ({ page }) => {
  await openApp(page, { auth: 'fail' });
  await expect(chip(page)).toHaveText('Check Pi sign-in');
  await expect(chip(page)).toBeEnabled();
});
