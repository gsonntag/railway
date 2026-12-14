// Browser tests for terminal tabs (side panel T2). The page gets a stand-in for the Electron
// bridge whose terminals echo what is typed, so the real window and xterm.js render.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const LOCAL_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const REMOTE_ID = '16fd2706-8baf-433b-82eb-8c7fada847da';
const HOST_ID = '11111111-1111-4111-8111-111111111111';
// A terminal still running on the remote session's host (T6).
const REMOTE_TERMINAL = 'remoteTerminal00000001';

type FakeTerminals = {
  opened: { sessionId: string; cols: number; rows: number; terminalId: string }[];
  inputs: [string, string][];
  resizes: [string, number, number][];
  closed: string[];
  attached: [string, string][];
  hostClosed: string[];
  acked: number;
  busy: boolean;
  /** The remote session's terminals the fake host still lists. */
  running: string[];
  /** The next shell opened exits with this code before its open() reply arrives. */
  exitBeforeReply: number | null;
  emit: (event: TerminalEvent) => void;
};

async function openApp(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(({ localId, remoteId, hostId, remoteTerminal }) => {
    let listener: ((event: TerminalEvent) => void) | null = null;
    const running = [remoteTerminal];
    const fake: FakeTerminals = { opened: [], inputs: [], resizes: [], closed: [], attached: [], hostClosed: [], acked: 0, busy: false, running, exitBeforeReply: null, emit: (event) => listener?.(event) };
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
        terminals: async () => ({ connected: true, terminals: running.map((terminalId, index) => ({ terminalId, sessionId: remoteId, createdAt: '2026-01-02T00:00:00.000Z', number: index + 1, attached: 1 })) }),
        closeTerminal: async (_hostId: string, terminalId: string) => {
          fake.hostClosed.push(terminalId);
          running.splice(running.indexOf(terminalId), 1);
          return { closed: true };
        },
      },
      terminals: {
        open: async (sessionId: string, cols: number, rows: number) => {
          const terminalId = `term${String(fake.opened.length + 1).padStart(18, '0')}`;
          fake.opened.push({ sessionId, cols, rows, terminalId });
          if (fake.exitBeforeReply !== null) {
            // Main hands the relay's early output and exit on before the open() reply.
            const exitCode = fake.exitBeforeReply;
            fake.exitBeforeReply = null;
            fake.emit({ type: 'data', terminalId, data: 'bash: cannot start\r\n' });
            fake.emit({ type: 'exit', terminalId, exitCode, signal: null });
            return { terminalId };
          }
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
        list: async (sessionId: string) => ({ terminals: sessionId === remoteId ? running.map((terminalId, index) => ({ terminalId, createdAt: null, number: index + 1 })) : [] }),
        attach: async (sessionId: string, terminalId: string) => {
          fake.attached.push([sessionId, terminalId]);
          return { terminalId, data: 'count 40\r\ncount 41\r\n' };
        },
        onEvent: (callback: (event: TerminalEvent) => void) => { listener = callback; return () => { listener = null; }; },
      },
    };
  }, { localId: LOCAL_ID, remoteId: REMOTE_ID, hostId: HOST_ID, remoteTerminal: REMOTE_TERMINAL });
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

test('C1: a shell that exits with 0 closes its tab; the last one hides the panel and focus goes back to the composer', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await page.keyboard.press('Control+j');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(2);
  const [first, second] = (await fake(page)).opened;
  await expect(page.locator('.side-panel-content:not([hidden]) .xterm-helper-textarea')).toBeFocused();
  // exit (or Ctrl-D) in Terminal 2: its tab closes, Terminal 1 is shown.
  await emit(page, { type: 'exit', terminalId: second.terminalId, exitCode: 0, signal: null });
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeFocused();
  // The last terminal ends too: the panel hides and focus is back in the composer.
  await page.locator('.side-panel-content:not([hidden]) .xterm').click();
  await emit(page, { type: 'exit', terminalId: first.terminalId, exitCode: 0, signal: null });
  await expect(page.getByRole('region', { name: /^Side panel for / })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Message', exact: true })).toBeFocused();
  // Its shell already ended: nothing is closed or opened for it.
  await page.waitForTimeout(200);
  expect((await fake(page)).closed).toEqual([]);
  expect((await fake(page)).opened.length).toBe(2);
  // A new terminal is a new tab and a new shell.
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(page.getByRole('tab', { name: 'Terminal 3' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(3);
});

test('C1: a shell that ends in a hidden session closes its tab there too', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect.poll(async () => (await fake(page)).opened.length).toBe(1);
  const [first] = (await fake(page)).opened;
  await openSession(page, 'New Session');
  await emit(page, { type: 'exit', terminalId: first.terminalId, exitCode: 0, signal: null });
  await openSession(page, 'Local project');
  await expect(page.getByRole('region', { name: /^Side panel for / })).toHaveCount(0);
  await page.keyboard.press('Control+\\');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveCount(0);
});

test('C1: a non-zero exit keeps the tab with its code and a Close button', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect.poll(async () => (await fake(page)).opened.length).toBe(1);
  const [first] = (await fake(page)).opened;
  await emit(page, { type: 'exit', terminalId: first.terminalId, exitCode: 2, signal: null });
  const panelContent = page.getByRole('tabpanel', { name: 'Terminal 1' });
  await expect(panelContent.getByRole('status')).toHaveText(/Exited with code 2\./u);
  await expect(visibleScreen(page)).toContainText('[Process exited with code 2]');
  await page.waitForTimeout(200);
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeVisible();
  await panelContent.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('region', { name: /^Side panel for / })).toHaveCount(0);
  expect((await fake(page)).opened.length).toBe(1);
});

test('C1: a shell that exits before its open() reply still ends its tab', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect.poll(async () => (await fake(page)).opened.length).toBe(1);
  // A non-zero exit before the reply: the tab shows what the shell wrote and its code.
  await page.evaluate(() => { (window as unknown as { __terminals: FakeTerminals }).__terminals.exitBeforeReply = 2; });
  await page.keyboard.press('Control+j');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(2);
  const panelContent = page.getByRole('tabpanel', { name: 'Terminal 2' });
  await expect(panelContent.getByRole('status')).toHaveText(/Exited with code 2\./u);
  await expect(visibleScreen(page)).toContainText('bash: cannot start');
  await expect(visibleScreen(page)).toContainText('[Process exited with code 2]');
  await panelContent.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveCount(0);
  // An exit with 0 before the reply closes the tab.
  await page.evaluate(() => { (window as unknown as { __terminals: FakeTerminals }).__terminals.exitBeforeReply = 0; });
  await page.keyboard.press('Control+j');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(3);
  await expect(page.getByRole('tab', { name: 'Terminal 3' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  // Its shell already ended: nothing is closed for it.
  await page.waitForTimeout(200);
  expect((await fake(page)).closed).toEqual([]);
});

test('unstarted sessions show a note instead of a terminal', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'New Session');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Terminal 1' })).toContainText('Send a first message in this session');
  expect((await fake(page)).opened.length).toBe(0);
});

test('T6: a remote session gets its running terminals back with recent output, opens new ones on the host, and the host panel lists them', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Remote project');
  // The terminal still running on the host comes back as a tab, showing its recent output.
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  await expect(visibleScreen(page)).toContainText('count 41');
  expect((await fake(page)).attached).toEqual([[REMOTE_ID, REMOTE_TERMINAL]]);
  // Live output and typing go to the same terminal.
  await emit(page, { type: 'data', terminalId: REMOTE_TERMINAL, data: 'count 42\r\n' });
  await expect(visibleScreen(page)).toContainText('count 42');
  await page.locator('.side-panel-content:not([hidden]) .xterm-helper-textarea').focus();
  await page.keyboard.type('x');
  await expect.poll(async () => (await fake(page)).inputs).toContainEqual([REMOTE_TERMINAL, 'x']);
  // A dropped connection says so; when it comes back the tab shows the replayed output.
  await emit(page, { type: 'disconnected', terminalId: REMOTE_TERMINAL });
  await expect(visibleScreen(page)).toContainText('Connection to the host lost');
  await emit(page, { type: 'replay', terminalId: REMOTE_TERMINAL, data: 'count 50\r\n' });
  await expect(visibleScreen(page)).toContainText('count 50');
  await expect(visibleScreen(page)).not.toContainText('count 41');
  // A new tab opens a new shell on the host, by session ID.
  await page.getByRole('button', { name: 'New terminal' }).click();
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => (await fake(page)).opened.map(({ sessionId }) => sessionId)).toEqual([REMOTE_ID]);
  // Switching away and back does not restore a tab twice.
  await openSession(page, 'Local project');
  await openSession(page, 'Remote project');
  await expect(page.getByRole('tab', { name: /^Terminal/u })).toHaveCount(2);
  expect((await fake(page)).attached.length).toBe(1);

  // The host's page lists its sessions' open terminals, each with a close button.
  await page.getByRole('region', { name: 'Hosts' }).getByRole('button', { name: /Dev box/u }).click();
  const list = page.getByRole('group', { name: 'Terminals open on Dev box' });
  await expect(list).toContainText('Terminal 1 · Remote project');
  await list.getByRole('button', { name: 'Close Terminal 1 in Remote project' }).click();
  await expect.poll(async () => (await fake(page)).hostClosed).toEqual([REMOTE_TERMINAL]);
  await expect(list).toContainText('No session terminals are open on Dev box.');
});

test('C2: a terminal that exited never starts or attaches again, even when a stale list still names it', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Remote project');
  // A terminal that survived a relaunch is reattached; then a new one opens beside it.
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  await expect(visibleScreen(page)).toContainText('count 41');
  await page.getByRole('button', { name: 'New terminal' }).click();
  await expect.poll(async () => (await fake(page)).opened.length).toBe(1);
  const [second] = (await fake(page)).opened;
  // The host's list still names it, as a list reply that raced its exit would.
  await page.evaluate((id) => { (window as unknown as { __terminals: FakeTerminals }).__terminals.running.push(id); }, second.terminalId);
  // Both shells exit (exit or Ctrl-D in each).
  await emit(page, { type: 'exit', terminalId: REMOTE_TERMINAL, exitCode: 0, signal: null });
  await emit(page, { type: 'exit', terminalId: second.terminalId, exitCode: 0, signal: null });
  // Re-renders, hiding and showing the panel, and switching sessions (which lists the host's
  // terminals again) never open, attach or restore anything for them.
  await page.keyboard.press('Control+\\');
  await page.keyboard.press('Control+\\');
  await openSession(page, 'Local project');
  await openSession(page, 'Remote project');
  await page.waitForTimeout(300);
  await openSession(page, 'Local project');
  await openSession(page, 'Remote project');
  await page.waitForTimeout(300);
  const after = await fake(page);
  expect(after.opened.length).toBe(1);
  expect(after.attached).toEqual([[REMOTE_ID, REMOTE_TERMINAL]]);
  // C1: both tabs closed when their shells ended, and none came back.
  await expect(page.getByRole('tab', { name: /^Terminal/u })).toHaveCount(0);
});

test('arrow keys, Home and End select a terminal tab without moving focus into the shell; a click, Enter or Space on the tab, or a new terminal, does', async ({ page }) => {
  await openApp(page);
  await openSession(page, 'Local project');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await page.keyboard.press('Control+j');
  await expect.poll(async () => (await fake(page)).opened.length).toBe(2);
  await expect(visibleScreen(page)).toContainText('$');
  const textarea = (name: string) => page.getByRole('tabpanel', { name }).locator('.xterm-helper-textarea');
  // Every element that gets focus from here on, even for a moment.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __focused: string[] }).__focused = seen;
    document.addEventListener('focusin', (event) => seen.push((event.target as HTMLElement).className || (event.target as HTMLElement).tagName));
  });
  const focused = () => page.evaluate(() => (window as unknown as { __focused: string[] }).__focused.splice(0));
  // Settles: two animation frames after the terminal shows.
  const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  await page.getByRole('tab', { name: 'Terminal 2' }).focus();
  await focused();
  for (const [key, name] of [['ArrowLeft', 'Terminal 1'], ['End', 'Terminal 2'], ['Home', 'Terminal 1'], ['ArrowRight', 'Terminal 2']] as const) {
    await page.keyboard.press(key);
    await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel', { name }).locator('.xterm-rows')).toContainText('$');
    await settle();
    await expect(page.getByRole('tab', { name }), key).toBeFocused();
    expect((await focused()).filter((target) => target.includes('xterm')), `${key}: the shell never got focus`).toEqual([]);
  }
  // The keys stay with the tab: F2 renames it, and nothing reached the shell.
  await page.keyboard.press('F2');
  await expect(page.getByRole('textbox', { name: 'Rename Terminal 2' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toBeFocused();
  expect((await fake(page)).inputs).toEqual([]);

  // Enter or Space on the tab, or a click on it, goes into the shell.
  await page.keyboard.press('ArrowLeft');
  await settle();
  await page.keyboard.press('Enter');
  await expect(textarea('Terminal 1')).toBeFocused();
  await page.getByRole('tab', { name: 'Terminal 2' }).focus();
  await page.keyboard.press(' ');
  await expect(textarea('Terminal 2')).toBeFocused();
  await page.getByRole('tab', { name: 'Terminal 1' }).click();
  await expect(textarea('Terminal 1')).toBeFocused();
  // So does a new terminal, from + or the shortcut.
  await page.getByRole('button', { name: 'New terminal' }).click();
  await expect(textarea('Terminal 3')).toBeFocused();
  await page.keyboard.press('Control+j');
  await expect(textarea('Terminal 4')).toBeFocused();
  expect((await fake(page)).inputs).toEqual([]);
});
