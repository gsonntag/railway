// Browser tests for terminal tabs (side panel T2). The page gets a stand-in for the Electron
// bridge whose terminals echo what is typed, so the real window and xterm.js render.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const LOCAL_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const REMOTE_ID = '16fd2706-8baf-433b-82eb-8c7fada847da';
const HOST_ID = '11111111-1111-4111-8111-111111111111';

type FakeTerminals = {
  opened: { sessionId: string; cols: number; rows: number; terminalId: string }[];
  inputs: [string, string][];
  resizes: [string, number, number][];
  closed: string[];
  acked: number;
  busy: boolean;
  emit: (event: TerminalEvent) => void;
};

async function openApp(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(({ localId, remoteId, hostId }) => {
    let listener: ((event: TerminalEvent) => void) | null = null;
    const fake: FakeTerminals = { opened: [], inputs: [], resizes: [], closed: [], acked: 0, busy: false, emit: (event) => listener?.(event) };
    (window as unknown as { __terminals: FakeTerminals }).__terminals = fake;
    const saved = (id: string, title: string, extra = {}) => ({
      id, title, cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', state: 'idle', ...extra,
    });
    const host = { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, status: 'connected' };
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }] }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async () => ({ accepted: true }),
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => [saved(localId, 'Local project'), saved(remoteId, 'Remote project', { hostId })],
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string, id?: string) => ({ hostId: id ?? 'local' }),
      onEvent: () => () => {},
      hosts: {
        list: async () => [host], add: async () => host, remove: async () => ({ removed: true }), connect: async () => host, disconnect: async () => host,
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: [] }), setAutoReconnect: async () => host,
      },
      terminals: {
        open: async (sessionId: string, cols: number, rows: number) => {
          const terminalId = `term${String(fake.opened.length + 1).padStart(18, '0')}`;
          fake.opened.push({ sessionId, cols, rows, terminalId });
          setTimeout(() => fake.emit({ type: 'data', terminalId, data: '$ ' }), 0);
          return { terminalId };
        },
        // A shell stand-in: echoes typing, and answers Enter with a new prompt.
        input: async (terminalId: string, data: string) => {
          fake.inputs.push([terminalId, data]);
          fake.emit({ type: 'data', terminalId, data: data === '\r' ? '\r\n$ ' : data });
        },
        resize: async (terminalId: string, cols: number, rows: number) => { fake.resizes.push([terminalId, cols, rows]); },
        ack: async (_terminalId: string, count: number) => { fake.acked += count; },
        busy: async () => fake.busy,
        close: async (terminalId: string) => { fake.closed.push(terminalId); return { closed: true }; },
        onEvent: (callback: (event: TerminalEvent) => void) => { listener = callback; return () => { listener = null; }; },
      },
    };
  }, { localId: LOCAL_ID, remoteId: REMOTE_ID, hostId: HOST_ID });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const fake = (page: Page) => page.evaluate(() => {
  const { emit: _emit, ...rest } = (window as unknown as { __terminals: FakeTerminals }).__terminals;
  return rest;
});
const emit = (page: Page, event: TerminalEvent) => page.evaluate((value) => (window as unknown as { __terminals: FakeTerminals }).__terminals.emit(value), event);
const setBusy = (page: Page, busy: boolean) => page.evaluate((value) => { (window as unknown as { __terminals: FakeTerminals }).__terminals.busy = value; }, busy);
const header = (page: Page) => page.getByRole('group', { name: 'Side panel' });
const visibleScreen = (page: Page) => page.locator('.side-panel-content:not([hidden]) .xterm-rows');
const openSession = (page: Page, title: string) => page.getByRole('button', { name: title }).first().click();

test('a terminal tab opens a shell for the session by ID and shows its output', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(visibleScreen(page)).toContainText('$');
  const [opened] = (await fake(page)).opened;
  expect(opened.sessionId).toBe(LOCAL_ID);
  expect(opened.cols).toBeGreaterThan(20);
  expect(opened.rows).toBeGreaterThan(5);

  // Typing reaches the shell, and its output is drawn and acknowledged.
  await page.locator('.side-panel-content:not([hidden]) .xterm').click();
  await page.keyboard.type('echo hi');
  await page.keyboard.press('Enter');
  await expect(visibleScreen(page)).toContainText('$ echo hi');
  await expect.poll(async () => (await fake(page)).inputs.map(([, data]) => data).join('')).toBe('echo hi\r');
  await expect.poll(async () => (await fake(page)).acked).toBeGreaterThan(8);
  await emit(page, { type: 'data', terminalId: opened.terminalId, data: '\x1b[31mred output\x1b[0m' });
  await expect(page.locator('.side-panel-content:not([hidden]) .xterm-rows span.xterm-fg-1', { hasText: 'red output' })).toBeVisible();

  // The terminal follows the panel's width.
  const before = (await fake(page)).resizes.length;
  await page.getByRole('separator', { name: 'Side panel width' }).focus();
  await page.keyboard.press('End');
  await expect.poll(async () => (await fake(page)).resizes.length).toBeGreaterThan(before);
  const [, cols] = (await fake(page)).resizes.at(-1)!;
  expect(cols).toBeGreaterThan(opened.cols);

  // The app's shortcuts still work from inside the terminal.
  await page.locator('.side-panel-content:not([hidden]) .xterm').click();
  await page.keyboard.press('Control+j');
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(2);
  expect((await fake(page)).inputs.some(([, data]) => data === '\n')).toBe(false);
});

test('a hidden tab shows a dot for new output, and switching sessions keeps the shell', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await page.keyboard.press('Control+j');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(2);
  const [first] = (await fake(page)).opened;
  const firstTab = page.getByRole('tab', { name: 'Terminal 1' });
  await expect(firstTab.getByRole('img', { name: 'New output' })).toHaveCount(0);
  await emit(page, { type: 'data', terminalId: first.terminalId, data: 'build finished\r\n' });
  await expect(firstTab.getByRole('img', { name: 'New output' })).toBeVisible();
  await firstTab.click();
  await expect(firstTab.getByRole('img', { name: 'New output' })).toHaveCount(0);
  await expect(visibleScreen(page)).toContainText('build finished');

  // Another session, then back: the same terminal, with its output, and nothing closed.
  await openSession(page, 'New Session');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveCount(0);
  await emit(page, { type: 'data', terminalId: first.terminalId, data: 'while away\r\n' });
  await openSession(page, 'Local project');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeVisible();
  await page.getByRole('tab', { name: 'Terminal 1' }).click();
  await expect(visibleScreen(page)).toContainText('while away');
  expect((await fake(page)).opened.length).toBe(2);
  expect((await fake(page)).closed).toEqual([]);
});

test('closing a busy terminal asks first; an idle one closes at once', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await page.keyboard.press('Control+j');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(2);
  const [first, second] = (await fake(page)).opened;

  await setBusy(page, true);
  await page.getByRole('button', { name: 'Close Terminal 2' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Close Terminal 2?' });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toBeVisible();
  expect((await fake(page)).closed).toEqual([]);

  // Keyboard: Delete on the tab asks too; confirming closes it and ends the shell.
  await page.getByRole('tab', { name: 'Terminal 2' }).focus();
  await page.keyboard.press('Delete');
  await confirm.getByRole('button', { name: 'Close terminal' }).click();
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveCount(0);
  expect((await fake(page)).closed).toEqual([second.terminalId]);

  await setBusy(page, false);
  await page.getByRole('button', { name: 'Close Terminal 1' }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.getByRole('region', { name: /^Side panel for / })).toHaveCount(0);
  expect((await fake(page)).closed).toEqual([second.terminalId, first.terminalId]);
});

test('a shell that exits says so; remote and unstarted sessions show a note instead of a terminal', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect.poll(async () => (await fake(page)).opened.length).toBe(1);
  const [first] = (await fake(page)).opened;
  await emit(page, { type: 'exit', terminalId: first.terminalId, exitCode: 0, signal: null });
  await expect(visibleScreen(page)).toContainText('[Process exited]');

  await openSession(page, 'Remote project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Terminal 1' })).toContainText('Terminals for sessions on a remote host are coming in a later update.');

  await openSession(page, 'New Session');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Terminal 1' })).toContainText('Send a first message in this session');
  expect((await fake(page)).opened.length).toBe(1);
});
