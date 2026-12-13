// Browser tests for archiving sessions (A1). The page gets a stand-in for the Electron bridge
// that records what the window asks main to do, so the real window (LocalApp) renders.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

type Fake = {
  log: string[];
  terminalBusy: boolean;
  emit: (event: PiEvent) => void;
};

async function openApp(page: Page, { archivedCount = 0, size = { width: 1280, height: 800 } } = {}) {
  await page.setViewportSize(size);
  await page.addInitScript(({ archivedCount }) => {
    let listener: ((event: PiEvent) => void) | null = null;
    let terminalListener: ((event: TerminalEvent) => void) | null = null;
    const fake: Fake = { log: [], terminalBusy: false, emit: (event) => listener?.(event) };
    (window as unknown as { __fake: Fake }).__fake = fake;
    const saved = (id: string, title: string, updatedAt: string, extra = {}) => ({
      id, title, cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2026-01-01T00:00:00.000Z', updatedAt, state: 'idle', ...extra,
    });
    const sessions = [
      saved('charlie', 'Charlie', '2026-01-01T00:00:00.000Z'),
      saved('alpha', 'Alpha', '2026-01-03T00:00:00.000Z'),
      saved('bravo', 'Bravo', '2026-01-02T00:00:00.000Z'),
      ...Array.from({ length: archivedCount }, (_, index) => saved(`old-${index + 1}`, `Archived session ${index + 1} with a long title that needs truncating`,
        '2025-12-01T00:00:00.000Z', { archivedAt: `2026-01-05T00:00:${String(index).padStart(2, '0')}.000Z` })),
    ];
    let terminals = 0;
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }] }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => { fake.log.push(`start:${sessionId}`); return { sessionId }; },
      prompt: async ({ sessionId, message }: { sessionId: string; message: string }) => { fake.log.push(`prompt:${sessionId}:${message}`); return { accepted: true }; },
      stopSession: async (sessionId: string) => {
        fake.log.push(`stop:${sessionId}`);
        return { stopped: true };
      },
      listSessions: async () => sessions,
      loadSession: async (sessionId: string) => ({ turns: [{
        id: `${sessionId}-turn`, prompt: `Earlier message in ${sessionId}`, modelId: 'test/test-model', modelName: 'Test Model', effort: 'medium',
        text: `Saved reply for ${sessionId}`, activity: 'Done', status: 'done',
      }] }),
      openSession: async (sessionId: string | null, id?: string) => { fake.log.push(`open:${sessionId}`); return { hostId: id ?? 'local' }; },
      archiveSession: async (sessionId: string) => { fake.log.push(`archive:${sessionId}`); return { archivedAt: new Date().toISOString() }; },
      unarchiveSession: async (sessionId: string) => { fake.log.push(`unarchive:${sessionId}`); return { archivedAt: null }; },
      onEvent: (callback: (event: PiEvent) => void) => { listener = callback; return () => { listener = null; }; },
      terminals: {
        open: async () => {
          const terminalId = `term${String(++terminals).padStart(18, '0')}`;
          fake.log.push(`terminal-open:${terminalId}`);
          setTimeout(() => terminalListener?.({ type: 'data', terminalId, data: '$ ' }), 0);
          return { terminalId };
        },
        list: async () => ({ terminals: [] }),
        attach: async () => { throw new Error('not used'); },
        input: async () => {},
        resize: async () => {},
        ack: async () => {},
        busy: async () => fake.terminalBusy,
        close: async (terminalId: string) => { fake.log.push(`terminal-close:${terminalId}`); return { closed: true }; },
        onEvent: (callback: (event: TerminalEvent) => void) => { terminalListener = callback; return () => { terminalListener = null; }; },
      },
    };
  }, { archivedCount });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await expect(rows(page)).toHaveCount(4);
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Local sessions' });
// The session rows of the list (not the archive buttons beside them).
const rows = (page: Page) => nav(page).locator('.local-session-list .session-row');
const archivedRows = (page: Page) => page.getByRole('list', { name: 'Archived sessions' }).locator('.session-row');
const row = (page: Page, title: string) => rows(page).filter({ hasText: title });
const log = (page: Page) => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.log);
const archiveLog = async (page: Page) => (await log(page)).filter((entry) => /^(archive|unarchive|stop|prompt|terminal-close):/u.test(entry));
const header = (page: Page) => page.locator('.session-header');
const toggle = (page: Page) => nav(page).getByRole('button', { name: /^Archived \(\d+\)$/u });

test('the row button archives into a collapsed Archived (n); the archived session is read-only; Unarchive puts it back by last activity', async ({ page }) => {
  await openApp(page);
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await expect(toggle(page)).toHaveCount(0);
  await row(page, 'Bravo').click();
  await expect(page.getByText('Saved reply for bravo')).toBeVisible();

  // Keyboard only: the row's Archive button follows the row in the tab order and shows when focused.
  await row(page, 'Bravo').focus();
  await page.keyboard.press('Tab');
  const button = nav(page).getByRole('button', { name: 'Archive Bravo', exact: true });
  await expect(button).toBeFocused();
  expect(await button.evaluate((element) => getComputedStyle(element).opacity)).toBe('1');
  await page.keyboard.press('Enter');

  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Charlie']);
  await expect(toggle(page)).toHaveText('Archived (1)');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('list', { name: 'Archived sessions' })).toHaveCount(0);
  // Selection moved to the next session in the list.
  await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Charlie');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Charlie');
  const toast = page.getByRole('status').filter({ hasText: 'Archived “Bravo”' });
  await expect(toast).toBeVisible();
  await expect(toast.getByRole('button', { name: 'Undo' })).toBeFocused();
  expect(await archiveLog(page)).toEqual(['archive:bravo']);

  // Open the archived session: its transcript, read-only, with Unarchive in the header.
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(nav(page).getByRole('button', { name: 'Unarchive all' })).toBeVisible();
  await expect(archivedRows(page)).toHaveText(['Bravo']);
  await archivedRows(page).first().click();
  await expect(page.getByText('Saved reply for bravo')).toBeVisible();
  await expect(page.getByText('This session is archived.', { exact: false })).toBeVisible();
  await expect(header(page).getByRole('button', { name: 'Unarchive' })).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+A Meta+Shift+A');
  await expect(header(page).getByRole('button', { name: 'Archive', exact: true })).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Side panel' }).getByRole('button', { name: 'Terminal' })).toBeDisabled();
  await expect(page.getByRole('group', { name: 'Side panel' }).getByRole('button', { name: 'Diff' })).toBeDisabled();
  // Opening it connects nothing: main is told no session is open.
  expect((await log(page)).at(-1)).toBe('open:null');

  await header(page).getByRole('button', { name: 'Unarchive' }).click();
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await expect(toggle(page)).toHaveCount(0);
  await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Bravo');
  await expect(header(page).getByRole('button', { name: 'Archive', exact: true })).toBeVisible();
  expect(await archiveLog(page)).toEqual(['archive:bravo', 'unarchive:bravo']);
});

test('Undo within 8 seconds restores the session and its selection; the toast goes after 8 seconds', async ({ page }) => {
  await page.clock.install();
  await openApp(page);
  await row(page, 'Alpha').click();
  await page.getByRole('textbox', { name: 'Message' }).focus();
  // ⌘/Ctrl+Shift+A from the composer: focus stays there while typing.
  await page.keyboard.press('Control+Shift+A');
  await expect(rows(page)).toHaveText(['New session', 'Bravo', 'Charlie']);
  await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Bravo');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused();
  await page.clock.fastForward(7_500);
  const undo = page.getByRole('button', { name: 'Undo' });
  await undo.click();
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Alpha');
  await expect(undo).toHaveCount(0);
  expect(await archiveLog(page)).toEqual(['archive:alpha', 'unarchive:alpha']);

  // Archived from the row button with no focus in a text field: Undo gets focus, and the toast
  // goes after 8 seconds.
  await row(page, 'Charlie').hover();
  await nav(page).getByRole('button', { name: 'Archive Charlie', exact: true }).click();
  await expect(undo).toBeFocused();
  await page.clock.fastForward(7_900);
  await expect(undo).toBeVisible();
  await page.clock.fastForward(200);
  await expect(undo).toHaveCount(0);
  // Focus goes back to the selected session, which did not change.
  await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Alpha');
  await expect(nav(page).locator('[aria-current="page"]')).toBeFocused();
  await expect(toggle(page)).toHaveText('Archived (1)');
});

test('a working session: Stop and archive asks once, cancelling changes nothing, confirming stops Pi first', async ({ page }) => {
  await openApp(page);
  await row(page, 'Alpha').click();
  await page.getByRole('textbox', { name: 'Message' }).fill('Keep working');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await expect(nav(page).getByRole('button', { name: 'Stop and archive Alpha' })).toHaveCount(1);
  const action = header(page).getByRole('button', { name: 'Stop and archive' });
  await action.click();
  const dialog = page.getByRole('alertdialog', { name: 'Stop Pi and archive “Alpha”?' });
  await expect(dialog).toContainText('Pi is still working on this session. Archiving stops it first');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(action).toBeFocused();
  // Escape cancels too, from the shortcut.
  await page.keyboard.press('Control+Shift+A');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  expect(await archiveLog(page)).toEqual(['prompt:alpha:Keep working']);

  await action.click();
  await dialog.getByRole('button', { name: 'Stop and archive' }).click();
  await expect(rows(page)).toHaveText(['New session', 'Bravo', 'Charlie']);
  expect(await archiveLog(page)).toEqual(['prompt:alpha:Keep working', 'stop:alpha', 'archive:alpha']);
});

test('archiving closes the session\'s terminals, asking first when one is running a program', async ({ page }) => {
  await openApp(page);
  await row(page, 'Alpha').click();
  await page.getByRole('group', { name: 'Side panel' }).getByRole('button', { name: 'Terminal' }).click();
  await expect(page.locator('.side-panel-content:not([hidden]) .xterm-rows')).toContainText('$');
  await page.keyboard.press('Control+j');
  await expect(page.getByRole('tab')).toHaveCount(2);
  await page.evaluate(() => { (window as unknown as { __fake: Fake }).__fake.terminalBusy = true; });
  await page.keyboard.press('Control+Shift+A');
  const dialog = page.getByRole('alertdialog', { name: 'Archive “Alpha”?' });
  await expect(dialog).toContainText('A program is still running in one of its terminals.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('tab')).toHaveCount(2);
  expect(await archiveLog(page)).toEqual([]);
  await page.keyboard.press('Control+Shift+A');
  await dialog.getByRole('button', { name: 'Close terminals and archive' }).click();
  await expect(rows(page)).toHaveText(['New session', 'Bravo', 'Charlie']);
  const closed = (await archiveLog(page)).filter((entry) => entry.startsWith('terminal-close:'));
  expect(closed).toHaveLength(2);
  expect((await archiveLog(page))[0]).toBe('archive:alpha');
  // Undo brings the session back without its terminals.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(nav(page).locator('[aria-current="page"]')).toHaveText('Alpha');
  await expect(page.locator('#side-panel')).toHaveCount(0);
});

test('sending a message to an archived session unarchives it first, then runs the message', async ({ page }) => {
  await openApp(page);
  await row(page, 'Bravo').hover();
  await nav(page).getByRole('button', { name: 'Archive Bravo', exact: true }).click();
  await toggle(page).click();
  await archivedRows(page).filter({ hasText: 'Bravo' }).click();
  await expect(page.getByText('This session is archived.', { exact: false })).toBeVisible();
  await page.getByRole('textbox', { name: 'Message' }).fill('Pick this up again');
  await page.keyboard.press('Enter');
  await expect(page.locator('.turn', { hasText: 'Pick this up again' })).toBeVisible();
  await expect(rows(page)).toHaveText(['New session', 'Alpha', 'Bravo', 'Charlie']);
  await expect(page.getByText('This session is archived.', { exact: false })).toHaveCount(0);
  const entries = await archiveLog(page);
  expect(entries).toEqual(['archive:bravo', 'unarchive:bravo', 'prompt:bravo:Pick this up again']);
});

test('keyboard only with accessible names; the layout at 850×560 with 30 archived sessions; Unarchive all', async ({ page }) => {
  await openApp(page, { archivedCount: 30, size: { width: 850, height: 560 } });
  await expect(toggle(page)).toHaveText('Archived (30)');
  await toggle(page).focus();
  await page.keyboard.press('Enter');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(archivedRows(page)).toHaveCount(30);
  // Most recently archived first.
  await expect(archivedRows(page).first()).toHaveText('Archived session 30 with a long title that needs truncating');
  for (const title of ['Alpha', 'Bravo', 'Charlie']) await expect(nav(page).getByRole('button', { name: `Archive ${title}`, exact: true })).toHaveCount(1);
  await expect(nav(page).getByRole('button', { name: 'Unarchive Archived session 7 with a long title that needs truncating' })).toHaveCount(1);
  // The header action with its shortcut, reachable with the keyboard.
  await row(page, 'Alpha').click();
  const action = header(page).getByRole('button', { name: 'Archive', exact: true });
  await expect(action).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+A Meta+Shift+A');
  await expect(action).toBeInViewport();
  const layout = await page.evaluate(() => {
    const navigation = document.querySelector('.session-nav')!;
    return {
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      navScrolls: navigation.scrollHeight > navigation.clientHeight,
      statusBottom: document.querySelector('.sidebar-status')!.getBoundingClientRect().bottom,
      composerBottom: document.querySelector('.composer')!.getBoundingClientRect().bottom,
    };
  });
  expect(layout.scrollWidth).toBe(850);
  expect(layout.scrollHeight).toBe(560);
  expect(layout.navScrolls).toBe(true);
  expect(layout.statusBottom).toBeLessThanOrEqual(560);
  expect(layout.composerBottom).toBeLessThanOrEqual(560);
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport();
  // Archive with the header action from the keyboard, then show the list scrolled to Archived.
  await action.focus();
  await page.keyboard.press('Enter');
  await expect(toggle(page)).toHaveText('Archived (31)');
  await expect(page.getByRole('button', { name: 'Undo' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeInViewport();
  await toggle(page).scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `review/archive-850x560-${process.platform}.png`, caret: 'hide' });

  await nav(page).getByRole('button', { name: 'Unarchive all' }).focus();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveCount(34);
  await expect(toggle(page)).toHaveCount(0);
  expect((await archiveLog(page)).filter((entry) => entry.startsWith('unarchive:'))).toHaveLength(31);
});
