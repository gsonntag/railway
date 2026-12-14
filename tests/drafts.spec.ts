// Browser tests for drafts (item D): a window has at most one unsent session, it is never saved,
// an empty one goes away when it is left, and a relaunch starts on the most recent session. The
// page gets a stand-in for the Electron bridge that records what the window asks main to do.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

type Fake = { log: string[] };
type Saved = { id: string; title: string; updatedAt: string; hostId?: string; archivedAt?: string };

const hostId = '11111111-1111-4111-8111-111111111111';
const standard: Saved[] = [
  { id: 'charlie', title: 'Charlie', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'alpha', title: 'Alpha', updatedAt: '2026-01-03T00:00:00.000Z' },
  { id: 'bravo', title: 'Bravo', updatedAt: '2026-01-02T00:00:00.000Z' },
  { id: 'delta', title: 'Delta', updatedAt: '2026-01-04T00:00:00.000Z', archivedAt: '2026-01-05T00:00:00.000Z' },
];

async function openApp(page: Page, saved: Saved[] = standard) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(({ saved, hostId }) => {
    let listener: ((event: PiEvent) => void) | null = null;
    const fake: Fake = { log: [] };
    (window as unknown as { __fake: Fake }).__fake = fake;
    const sessions = saved.map(({ id, title, updatedAt, hostId, archivedAt }) => ({
      id, title, updatedAt, cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2026-01-01T00:00:00.000Z', state: 'idle',
      ...(hostId ? { hostId } : {}), ...(archivedAt ? { archivedAt } : {}),
    }));
    const models = [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }];
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => { fake.log.push('choose-project'); return { id: 'project-1', path: '/home/me/new-project' }; },
      startSession: async ({ sessionId }: { sessionId: string }) => { fake.log.push(`start:${sessionId}`); return { sessionId }; },
      prompt: async ({ sessionId, message }: { sessionId: string; message: string }) => { fake.log.push(`prompt:${sessionId}:${message}`); return { accepted: true }; },
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => sessions,
      loadSession: async (sessionId: string) => ({ turns: [{
        id: `${sessionId}-turn`, prompt: `Earlier message in ${sessionId}`, modelId: 'test/test-model', modelName: 'Test Model', effort: 'medium',
        text: `Saved reply for ${sessionId}`, activity: 'Done', status: 'done',
      }] }),
      openSession: async (sessionId: string | null, id?: string) => { fake.log.push(`open:${sessionId}`); return { hostId: id ?? 'local' }; },
      archiveSession: async (sessionId: string) => { fake.log.push(`archive:${sessionId}`); return { archivedAt: new Date().toISOString() }; },
      unarchiveSession: async (sessionId: string) => { fake.log.push(`unarchive:${sessionId}`); return { archivedAt: null }; },
      onEvent: (callback: (event: PiEvent) => void) => { listener = callback; return () => { listener = null; }; },
      hosts: {
        list: async () => saved.some((entry) => entry.hostId) ? [{ id: hostId, kind: 'ssh', label: 'Remote one', alias: 'remote-one', status: 'disconnected', autoReconnect: false }] : [],
        connect: async () => { fake.log.push('connect'); throw new Error('not used'); },
      },
    };
    void listener;
  }, { saved, hostId });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Local sessions' });
const rows = (page: Page) => nav(page).locator('.local-session-list .session-row');
const row = (page: Page, title: string) => rows(page).filter({ hasText: title });
const current = (page: Page) => nav(page).locator('.local-session-list [aria-current="page"]');
const discard = (page: Page) => nav(page).getByRole('button', { name: 'Discard draft' });
const message = (page: Page) => page.getByRole('combobox', { name: 'Message', exact: true });
const toggle = (page: Page) => nav(page).getByRole('button', { name: /^Archived \(\d+\)$/u });
const log = (page: Page) => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.log);
const sent = async (page: Page) => (await log(page)).filter((entry) => /^(start|prompt|archive|unarchive):/u.test(entry));

/** Selects a session from the list with the keyboard. */
async function choose(page: Page, title: string) {
  await row(page, title).focus();
  await page.keyboard.press('Enter');
  await expect(current(page)).toHaveText(title);
}

/** The saved sessions are as they were: order, archive state and transcripts. */
async function savedUntouched(page: Page) {
  await expect(rows(page).filter({ hasNotText: 'New session' })).toHaveText(['Alpha', 'Bravo', 'Charlie']);
  await expect(toggle(page)).toHaveText('Archived (1)');
  for (const title of ['Alpha', 'Bravo', 'Charlie']) await expect(nav(page).getByRole('button', { name: `Archive ${title}`, exact: true })).toHaveCount(1);
  await choose(page, 'Bravo');
  await expect(page.getByText('Saved reply for bravo')).toBeVisible();
  expect((await sent(page)).filter((entry) => !entry.startsWith('prompt:') && !entry.startsWith('start:'))).toEqual([]);
}

test('⌘/Ctrl+N three times gives one draft: at the top, muted, with Discard draft and no Archive', async ({ page }) => {
  await openApp(page);
  // A launch opens the most recent session; there is no draft.
  await expect(rows(page)).toHaveText(['Alpha', 'Bravo', 'Charlie']);
  await expect(current(page)).toHaveText('Alpha');
  await expect(discard(page)).toHaveCount(0);

  for (let press = 0; press < 3; press++) await page.keyboard.press('ControlOrMeta+n');
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await expect(current(page)).toHaveText('New session');
  await expect(message(page)).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Choose a project' })).toBeVisible();
  const draftRow = row(page, 'New session');
  await expect(draftRow).toHaveClass(/is-draft/u);
  // Muted: italic, in the quiet color, also while it is selected.
  const styles = await page.evaluate(() => [...document.querySelectorAll('.local-session-list .session-row')].map((element) => {
    const style = getComputedStyle(element);
    return [style.fontStyle, style.color];
  }));
  const quiet = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--quiet').trim());
  expect(styles[0][0]).toBe('italic');
  expect(styles[1][0]).toBe('normal');
  expect(quiet).not.toBe('');
  expect(styles[0][1]).not.toBe(styles[1][1]);
  await expect(discard(page)).toHaveCount(1);
  await expect(nav(page).getByRole('button', { name: /^Archive New session/u })).toHaveCount(0);
  await expect(page.locator('.session-header').getByRole('button', { name: /Archive/u })).toHaveCount(0);
  // The button selects the same draft too.
  await page.getByRole('button', { name: /New Session/u }).focus();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  // Nothing about a draft reaches main's session cache.
  expect(await sent(page)).toEqual([]);
  await savedUntouched(page);
});

test('leaving an empty draft discards it; one with typed text or a chosen folder stays', async ({ page }) => {
  await openApp(page);
  await page.keyboard.press('ControlOrMeta+n');
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await choose(page, 'Charlie');
  await expect(rows(page)).toHaveText(['Alpha', 'Bravo', 'Charlie']);

  // Typed text keeps it, and ⌘/Ctrl+N goes back to it.
  await page.keyboard.press('ControlOrMeta+n');
  await expect(message(page)).toBeFocused();
  await page.keyboard.type('Half a thought');
  await choose(page, 'Alpha');
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await page.keyboard.press('ControlOrMeta+n');
  await expect(current(page)).toHaveText('New session');
  await expect(message(page)).toHaveValue('Half a thought');
  await expect(rows(page)).toHaveCount(4);

  // Cleared again, it goes when it is left.
  await message(page).press('ControlOrMeta+a');
  await message(page).press('Backspace');
  await choose(page, 'Bravo');
  await expect(rows(page)).toHaveText(['Alpha', 'Bravo', 'Charlie']);

  // A chosen folder keeps it too.
  await page.keyboard.press('ControlOrMeta+n');
  await page.getByRole('button', { name: 'Choose project folder' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.local-folder')).toContainText('new-project');
  await choose(page, 'Charlie');
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await savedUntouched(page);
});

test('a relaunch shows no draft; the window opens the most recent session', async ({ page }) => {
  await openApp(page);
  await page.keyboard.press('ControlOrMeta+n');
  await page.keyboard.type('Not sent before quitting');
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await page.reload();
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await expect(rows(page)).toHaveText(['Alpha', 'Bravo', 'Charlie']);
  await expect(current(page)).toHaveText('Alpha');
  await expect(page.getByText('Saved reply for alpha')).toBeVisible();
  await expect(discard(page)).toHaveCount(0);
  await expect(page.getByText('Not sent before quitting')).toHaveCount(0);
  await savedUntouched(page);
});

test('× (Discard draft) discards it, text and all; selection moves to the most recent session', async ({ page }) => {
  await openApp(page);
  await page.keyboard.press('ControlOrMeta+n');
  await page.keyboard.type('Never mind');
  // Keyboard only: the button follows the draft's row in the tab order.
  await row(page, 'New session').focus();
  await page.keyboard.press('Tab');
  await expect(discard(page)).toBeFocused();
  await expect(discard(page)).toHaveAttribute('title', 'Discard draft');
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveText(['Alpha', 'Bravo', 'Charlie']);
  await expect(current(page)).toHaveText('Alpha');
  await expect(current(page)).toBeFocused();

  // A draft that is not shown is discarded without moving the selection.
  await page.keyboard.press('ControlOrMeta+n');
  await page.keyboard.type('Another thought');
  await choose(page, 'Charlie');
  await discard(page).focus();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveText(['Alpha', 'Bravo', 'Charlie']);
  await expect(current(page)).toHaveText('Charlie');
  // ⌘/Ctrl+N then starts an empty draft.
  await page.keyboard.press('ControlOrMeta+n');
  await expect(message(page)).toHaveValue('');
  await savedUntouched(page);
});

test('sending from the draft makes it a session; the next ⌘/Ctrl+N starts a new draft', async ({ page }) => {
  await openApp(page);
  await page.keyboard.press('ControlOrMeta+n');
  await page.getByRole('button', { name: 'Choose project folder' }).focus();
  await page.keyboard.press('Enter');
  await message(page).focus();
  await page.keyboard.type('Start the work');
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveText(['Start the work', 'Alpha', 'Bravo', 'Charlie']);
  await expect(discard(page)).toHaveCount(0);
  await expect(row(page, 'Start the work')).not.toHaveClass(/is-draft/u);
  await page.keyboard.press('ControlOrMeta+n');
  await expect(rows(page)).toHaveText(['New session', 'Start the work', 'Alpha', 'Bravo', 'Charlie']);
  await choose(page, 'Start the work');
  await expect(rows(page)).toHaveText(['Start the work', 'Alpha', 'Bravo', 'Charlie']);
});

test('with no saved sessions the window starts on a draft; discarding it leaves a fresh one', async ({ page }) => {
  await openApp(page, []);
  await expect(rows(page)).toHaveText(['New session']);
  await expect(page.getByRole('heading', { name: 'Choose a project' })).toBeVisible();
  await message(page).focus();
  await page.keyboard.type('Scratch');
  await discard(page).focus();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveText(['New session']);
  await expect(message(page)).toHaveValue('');
});

test('a remote session opened at launch connects nothing until it is chosen', async ({ page }) => {
  await openApp(page, [
    { id: 'remote-1', title: 'On the server', updatedAt: '2026-01-09T00:00:00.000Z', hostId },
    { id: 'alpha', title: 'Alpha', updatedAt: '2026-01-03T00:00:00.000Z' },
  ]);
  await expect(current(page)).toHaveText(/On the server/u);
  await expect(page.getByText('Saved reply for remote-1')).toBeVisible();
  // Main is told no session is open (the window's first, empty draft may have been opened before the list loaded).
  const opens = (await log(page)).filter((entry) => entry.startsWith('open:'));
  expect(opens).not.toContain('open:remote-1');
  expect(opens.at(-1)).toBe('open:null');
  expect(await log(page)).not.toContain('connect');
  await row(page, 'On the server').focus();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await log(page)).at(-1)).toBe('open:remote-1');
});
