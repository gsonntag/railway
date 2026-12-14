// Browser tests for renaming sessions by hand (item J): the chat header's title and a session's
// row turn into a name field in place. Enter or leaving the field saves, Esc cancels, and an
// empty name keeps the old one. A draft keeps its name when it is sent. The page gets a
// stand-in for the Electron bridge that records what the window asks main to do.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

type Fake = { log: string[]; renameReply: RenameResult | null; renameError: string | null; emit: (event: PiEvent) => void };
const hostId = '11111111-1111-4111-8111-111111111111';

async function openApp(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(({ hostId }) => {
    let listener: ((event: PiEvent) => void) | null = null;
    const fake: Fake = { log: [], renameReply: null, renameError: null, emit: (event) => listener?.(event) };
    (window as unknown as { __fake: Fake }).__fake = fake;
    const saved = [
      { id: 'charlie', title: 'Charlie', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'alpha', title: 'Alpha', updatedAt: '2026-01-03T00:00:00.000Z' },
      { id: 'bravo', title: 'Bravo', updatedAt: '2026-01-02T00:00:00.000Z' },
      { id: 'remote', title: 'On the build box', updatedAt: '2025-12-01T00:00:00.000Z', hostId },
      { id: 'pending', title: 'Kept here', updatedAt: '2025-11-01T00:00:00.000Z', hostId, titleSource: 'manual', titlePending: true },
    ].map((entry) => ({ cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2025-01-01T00:00:00.000Z', state: 'idle', ...entry }));
    const models = [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }];
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => ({ id: 'project-1', path: '/home/me/new-project' }),
      startSession: async ({ sessionId }: { sessionId: string }) => { fake.log.push(`start:${sessionId}`); return { sessionId }; },
      prompt: async ({ sessionId, message }: { sessionId: string; message: string }) => { fake.log.push(`prompt:${sessionId}:${message}`); return { accepted: true }; },
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => saved,
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string | null, id?: string) => ({ hostId: id ?? 'local' }),
      archiveSession: async () => ({ archivedAt: new Date().toISOString() }),
      unarchiveSession: async () => ({ archivedAt: null }),
      renameSession: async (sessionId: string, name: string) => {
        fake.log.push(`rename:${sessionId}:${name}`);
        if (fake.renameError) throw new Error(fake.renameError);
        return fake.renameReply ?? { title: name };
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

const nav = (page: Page) => page.getByRole('navigation', { name: 'Local sessions' });
const rows = (page: Page) => nav(page).locator('.local-session-list .session-row');
const row = (page: Page, title: string) => rows(page).filter({ hasText: title });
const current = (page: Page) => nav(page).locator('.local-session-list [aria-current="page"]');
const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const titleButton = (page: Page) => page.locator('.session-header').getByRole('button', { name: /./u }).first();
const field = (page: Page) => page.getByRole('textbox', { name: 'Session name' });
const log = (page: Page) => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.log);
const renames = async (page: Page) => (await log(page)).filter((entry) => entry.startsWith('rename:'));

test('the header title is renamed in place with the keyboard: Enter saves, Esc and an empty name keep the old one', async ({ page }) => {
  await openApp(page);
  await expect(heading(page)).toHaveText('Alpha');
  // Enter on the title opens the field with the name selected.
  await titleButton(page).focus();
  await page.keyboard.press('Enter');
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveValue('Alpha');
  expect(await field(page).evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, 5]);
  await page.keyboard.type('Release notes');
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText('Release notes');
  await expect(current(page)).toHaveText('Release notes');
  await expect(titleButton(page)).toBeFocused();
  expect(await renames(page)).toEqual(['rename:alpha:Release notes']);

  // Esc cancels (F2 opens the field too).
  await page.keyboard.press('F2');
  await expect(field(page)).toBeFocused();
  await page.keyboard.type('Not this');
  await page.keyboard.press('Escape');
  await expect(heading(page)).toHaveText('Release notes');
  await expect(titleButton(page)).toBeFocused();
  // An empty name (or only spaces) keeps the old one.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Delete');
  await page.keyboard.type('   ');
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText('Release notes');
  // Spaces around a name go; the field holds at most 200 characters.
  await page.keyboard.press('Enter');
  await page.keyboard.type(`  ${'x'.repeat(205)}`);
  await expect(field(page)).toHaveValue(`  ${'x'.repeat(198)}`);
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText('x'.repeat(198));
  expect(await renames(page)).toEqual(['rename:alpha:Release notes', `rename:alpha:${'x'.repeat(198)}`]);
});

test('a row is renamed with F2 or a double-click; leaving the field saves, Esc cancels', async ({ page }) => {
  await openApp(page);
  await row(page, 'Bravo').focus();
  await page.keyboard.press('F2');
  await expect(field(page)).toBeFocused();
  await expect(nav(page).getByRole('textbox', { name: 'Session name' })).toHaveValue('Bravo');
  await page.keyboard.type('Bravo, renamed');
  await page.keyboard.press('Enter');
  await expect(rows(page).nth(1)).toHaveText('Bravo, renamed');
  await expect(row(page, 'Bravo, renamed')).toBeFocused();
  await expect(current(page)).toHaveText('Alpha', { useInnerText: true });
  // Esc in the row keeps the name.
  await page.keyboard.press('F2');
  await page.keyboard.type('Nope');
  await page.keyboard.press('Escape');
  await expect(row(page, 'Bravo, renamed')).toBeFocused();
  // Double-click, type, and move on with Tab: leaving the field saves.
  await row(page, 'Charlie').dblclick();
  await expect(field(page)).toBeFocused();
  await page.keyboard.type('Charlie two');
  await page.keyboard.press('Tab');
  await expect(row(page, 'Charlie two')).toHaveCount(1);
  expect(await renames(page)).toEqual(['rename:bravo:Bravo, renamed', 'rename:charlie:Charlie two']);
  // A rename that fails keeps the old name and says why.
  await page.evaluate(() => { (window as unknown as { __fake: Fake }).__fake.renameError = 'Railyard could not save this change to its session list.'; });
  await row(page, 'Charlie two').focus();
  await page.keyboard.press('F2');
  await page.keyboard.type('Will fail');
  await page.keyboard.press('Enter');
  await expect(row(page, 'Charlie two')).toHaveCount(1);
});

test('a draft named before its first message keeps the name when sent, and its name reaches main after its Pi starts', async ({ page }) => {
  await openApp(page);
  await page.keyboard.press('ControlOrMeta+n');
  await expect(heading(page)).toHaveText('New session');
  await titleButton(page).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Named draft');
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText('Named draft');
  await expect(rows(page).first()).toHaveText('Named draft');
  expect(await renames(page), 'nothing about a draft reaches main yet').toEqual([]);
  // A named draft is kept when it is left.
  await row(page, 'Alpha').focus();
  await page.keyboard.press('Enter');
  await row(page, 'Named draft').focus();
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText('Named draft');
  await page.getByRole('button', { name: 'Choose project folder' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.local-folder')).toContainText('new-project');
  await page.getByRole('combobox', { name: 'Message', exact: true }).focus();
  await page.keyboard.type('Write the first fixture');
  await page.keyboard.press('Enter');
  await expect(page.locator('.prompt', { hasText: 'Write the first fixture' })).toBeVisible();
  await expect(heading(page)).toHaveText('Named draft');
  const sent = (await log(page)).filter((entry) => /^(start|rename|prompt):/u.test(entry)).map((entry) => entry.replace(/:[0-9a-f-]{36}/u, ':<id>'));
  expect(sent).toEqual(['start:<id>', 'rename:<id>:Named draft', 'prompt:<id>:Write the first fixture']);
});

test('a remote session: a name the host cannot take yet says so quietly, and a rename from another client shows live', async ({ page }) => {
  await openApp(page);
  await row(page, 'Kept here').click();
  await expect(page.locator('.title-note')).toHaveText('Name saved on this computer only for now.');
  await row(page, 'On the build box').click();
  await expect(page.locator('.title-note')).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { __fake: Fake }).__fake.renameReply = { title: 'Remote name', synced: false, reason: 'relay_outdated' }; });
  await titleButton(page).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Remote name');
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText('Remote name');
  await expect(page.locator('.title-note')).toHaveText('Name saved on this computer only: the host’s relay is an older version.');
  // Another Railyard renamed it on the host: the relay's event updates the title and the row.
  await page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.emit({ type: 'renamed', sessionId: 'remote', title: 'Named elsewhere' }));
  await expect(heading(page)).toHaveText('Named elsewhere');
  await expect(row(page, 'Named elsewhere')).toHaveCount(1);
  await expect(page.locator('.title-note')).toHaveCount(0);
});
