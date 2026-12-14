// Browser tests for slash commands in the composer (item K1): "/" at the start of the message
// opens a list of commands, filtered as the user types. Arrow keys move, Tab or Enter complete,
// Esc closes. Each entry shows its name, description and source. The page gets a stand-in for
// the Electron bridge that records what the window asks main to do.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

type Fake = { log: string[]; emit: (event: PiEvent) => void };
const hostId = '11111111-1111-4111-8111-111111111111';

async function openApp(page: Page, size = { width: 1280, height: 800 }) {
  await page.setViewportSize(size);
  await page.addInitScript(({ hostId }) => {
    let listener: ((event: PiEvent) => void) | null = null;
    const fake: Fake = { log: [], emit: (event) => listener?.(event) };
    (window as unknown as { __fake: Fake }).__fake = fake;
    const saved = [
      { id: 'alpha', title: 'Alpha', updatedAt: '2026-01-03T00:00:00.000Z' },
      { id: 'remote', title: 'On the build box', updatedAt: '2025-12-01T00:00:00.000Z', hostId },
    ].map((entry) => ({ cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2025-01-01T00:00:00.000Z', state: 'idle', ...entry }));
    const models = [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }];
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => ({ id: 'project-1', path: '/home/me/new-project' }),
      startSession: async ({ sessionId }: { sessionId: string }) => { fake.log.push(`start:${sessionId}`); return { sessionId }; },
      prompt: async ({ sessionId, turnId, message }: { sessionId: string; turnId: string; message: string }) => {
        fake.log.push(`prompt:${sessionId}:${message}`);
        setTimeout(() => listener?.({ type: 'settled', sessionId, turnId, aborted: false, failed: false }), 20);
        return { accepted: true };
      },
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => saved,
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string | null, id?: string) => ({ hostId: id ?? 'local' }),
      renameSession: async (_sessionId: string, name: string) => ({ title: name }),
      // Pi's own commands for a session whose Pi has started.
      listCommands: async (sessionId: string) => {
        fake.log.push(`commands:${sessionId}`);
        return { commands: [
          { name: 'review', description: 'Review staged git changes', source: 'prompt' },
          { name: 'skill:pdf-tools', description: 'Extract text and tables from PDF files', source: 'skill' },
          { name: 'deploy', description: 'Deploy with the team script', source: 'extension' },
          { name: 'project-fix', description: 'Fix the project', source: 'prompt', needsApproval: true },
          // A Pi command named like one of the app's is left out: "/compact" runs the app's.
          { name: 'compact', description: 'A template that shadows a built-in', source: 'prompt' },
        ] };
      },
      onEvent: (callback: (event: PiEvent) => void) => { listener = callback; return () => { listener = null; }; },
      hosts: {
        list: async () => [{ id: hostId, kind: 'ssh', label: 'Build box', alias: 'build', status: 'connected', autoReconnect: false }],
        connect: async () => { throw new Error('not used'); },
      },
    };
  }, { hostId });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const composer = (page: Page) => page.getByRole('combobox', { name: 'Message' });
const menu = (page: Page) => page.getByRole('listbox', { name: 'Commands' });
const options = (page: Page) => menu(page).getByRole('option');
const optionNames = (page: Page) => options(page).locator('.slash-name').allInnerTexts();
const log = (page: Page) => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.log);
const row = (page: Page, title: string) => page.getByRole('navigation', { name: 'Local sessions' }).locator('.session-row', { hasText: title });
const builtins = ['/compact', '/model', '/thinking', '/name', '/new', '/stats', '/export', '/copy'];

/** The option aria-activedescendant names, which must be the one marked selected. */
async function active(page: Page) {
  const id = await composer(page).getAttribute('aria-activedescendant');
  if (!id) return null;
  const option = page.locator(`#${id}`);
  await expect(option).toHaveAttribute('aria-selected', 'true');
  return (await option.locator('.slash-name').innerText());
}

test('"/" in a draft lists the built-in commands; typing filters, arrows move, Tab completes and Esc closes', async ({ page }) => {
  await openApp(page);
  await page.keyboard.press('ControlOrMeta+n');
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.type('/');
  await expect(composer(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(composer(page)).toHaveAttribute('aria-autocomplete', 'list');
  expect(await composer(page).getAttribute('aria-controls')).toBe(await menu(page).getAttribute('id'));
  // A draft offers only the built-ins: Pi has not started for it.
  expect(await optionNames(page)).toEqual(builtins);
  await expect(options(page).first()).toContainText('Summarize the conversation');
  await expect(options(page).first().locator('.slash-source')).toHaveText('Railyard');
  await expect(options(page).nth(1).locator('.slash-hint')).toHaveText('<provider/id>');
  expect(await active(page)).toBe('/compact');
  // Arrows move and wrap; focus stays in the composer.
  await page.keyboard.press('ArrowDown');
  expect(await active(page)).toBe('/model');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  expect(await active(page)).toBe('/copy');
  await expect(composer(page)).toBeFocused();
  // Typing filters: names that start with the text, then those that contain it.
  await page.keyboard.type('n');
  expect(await optionNames(page)).toEqual(['/name', '/new', '/thinking']);
  expect(await active(page)).toBe('/name');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  await expect(composer(page)).toHaveValue('/new ');
  await expect(menu(page)).toHaveCount(0);
  await expect(composer(page)).toHaveAttribute('aria-expanded', 'false');
  // Esc closes the list and keeps the text; typing opens it again.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('/st');
  expect(await optionNames(page)).toEqual(['/stats']);
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(composer(page)).toHaveValue('/st');
  await page.keyboard.type('a');
  expect(await optionNames(page)).toEqual(['/stats']);
  // Enter completes too, and does not send.
  await page.keyboard.press('Enter');
  await expect(composer(page)).toHaveValue('/stats ');
  // No match: no list. Only "/" at the very start opens it.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('/zzz');
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('a /');
  await expect(menu(page)).toHaveCount(0);
  expect((await log(page)).filter((entry) => /^(commands|prompt|start):/u.test(entry))).toEqual([]);
});

for (const [label, title, sessionId] of [['local', 'Alpha', 'alpha'], ['remote', 'On the build box', 'remote']] as const) {
  test(`a ${label} session lists Pi's own commands with their source once its Pi has started`, async ({ page }) => {
    await openApp(page);
    await row(page, title).click();
    await composer(page).focus();
    // Before its Pi starts, only the built-ins.
    await page.keyboard.type('/');
    expect(await optionNames(page)).toEqual(builtins);
    expect((await log(page)).filter((entry) => entry.startsWith('commands:'))).toEqual([]);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Hello');
    await page.keyboard.press('Enter');
    await expect(page.locator('.turn .activity')).toContainText('Completed');
    await page.keyboard.type('/');
    await expect(options(page)).toHaveCount(builtins.length + 4);
    expect(await optionNames(page)).toEqual([...builtins, '/review', '/skill:pdf-tools', '/deploy', '/project-fix']);
    expect(await options(page).locator('.slash-source').allInnerTexts()).toEqual([...builtins.map(() => 'Railyard'), 'prompt', 'skill', 'extension', 'prompt']);
    // A project template Pi was not allowed to load is shown, but cannot be chosen.
    const blocked = options(page).filter({ hasText: '/project-fix' });
    await expect(blocked).toHaveAttribute('aria-disabled', 'true');
    await expect(blocked).toContainText('needs approval in Pi');
    await page.keyboard.press('ArrowUp');
    expect(await active(page), 'arrows skip an entry that needs approval').toBe('/deploy');
    await page.keyboard.press('ArrowDown');
    expect(await active(page)).toBe('/compact');
    // "pdf" finds the skill by a part of its name; Enter completes it.
    await page.keyboard.type('pdf');
    expect(await optionNames(page)).toEqual(['/skill:pdf-tools']);
    await expect(options(page).first()).toContainText('Extract text and tables from PDF files');
    await page.keyboard.press('Enter');
    await expect(composer(page)).toHaveValue('/skill:pdf-tools ');
    expect((await log(page)).filter((entry) => entry.startsWith('commands:'))).toEqual([`commands:${sessionId}`]);
  });
}

test('the list fits the window at 850×560, above the composer, and keeps the chosen entry in view', async ({ page }) => {
  await openApp(page, { width: 850, height: 560 });
  await page.keyboard.press('ControlOrMeta+n');
  await page.keyboard.type('/');
  await expect(menu(page)).toBeVisible();
  const list = await menu(page).boundingBox();
  const box = await composer(page).boundingBox();
  expect(list && box).toBeTruthy();
  if (!list || !box) return;
  expect(list.y).toBeGreaterThanOrEqual(0);
  expect(list.x).toBeGreaterThanOrEqual(0);
  expect(list.x + list.width).toBeLessThanOrEqual(850);
  expect(list.y + list.height, 'the list does not cover the text being typed').toBeLessThanOrEqual(box.y + 1);
  // The last entry is scrolled into view when chosen.
  await page.keyboard.press('ArrowUp');
  expect(await active(page)).toBe('/copy');
  const last = await options(page).last().boundingBox();
  expect(last && last.y >= list.y - 1 && last.y + last.height <= list.y + list.height + 1).toBe(true);
  await page.screenshot({ path: 'review/slash-commands-850x560-linux.png' });
});

