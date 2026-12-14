// Browser tests for host pages (item E): clicking a host in the sidebar, This computer included,
// shows that host's page in place of the chat: its status and setup, its Pi, its sessions, its
// terminals and "New session on <host>". The page gets a stand-in for the Electron bridge that
// records what the window asks main to do.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

type Fake = { log: string[]; local: PiRuntimeInfo; failExtensions?: boolean; emitTerminal: (event: TerminalEvent) => void; running: RemoteTerminalInfo[] };
const DEV = '11111111-1111-4111-8111-111111111111';
const OLD = '22222222-2222-4222-8222-222222222222';
const models = [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }];

type Options = { local?: PiRuntimeInfo; running?: RemoteTerminalInfo[] };

async function openApp(page: Page, options: Options = {}, size = { width: 1280, height: 800 }) {
  await page.setViewportSize(size);
  await page.addInitScript(({ DEV, OLD, models, local, running }) => {
    let terminalListener: ((event: TerminalEvent) => void) | null = null;
    const fake: Fake = { log: [], local, running, emitTerminal: (event) => terminalListener?.(event) };
    (window as unknown as { __fake: Fake }).__fake = fake;
    const saved = [
      { id: 'here', title: 'Local work', updatedAt: '2026-01-03T00:00:00.000Z' },
      { id: 'dev-one', title: 'Dev work', updatedAt: '2026-01-02T00:00:00.000Z', hostId: DEV, cwd: '/home/me/app' },
      { id: 'dev-two', title: 'More dev work', updatedAt: '2026-01-01T00:00:00.000Z', hostId: DEV, cwd: '/home/me/lib' },
      { id: 'old-one', title: 'Old work', updatedAt: '2025-12-01T00:00:00.000Z', hostId: OLD },
    ].map((entry) => ({ cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2025-01-01T00:00:00.000Z', state: 'idle', ...entry }));
    const steps = [
      { id: 'reach', label: 'Reach the host', status: 'ok' },
      { id: 'sign_in', label: 'SSH sign-in', status: 'ok' },
    ];
    const hosts = [
      { id: DEV, kind: 'ssh', label: 'Dev box', alias: 'dev-box', status: 'connected', autoReconnect: true, steps,
        environment: { status: 'ok', shell: 'bash', message: "Pi on Dev box uses your login shell's environment (bash), as your terminal there does." } },
      { id: OLD, kind: 'ssh', label: 'Old box', alias: 'old-box', status: 'disconnected', autoReconnect: false, message: 'Not connected.' },
    ];
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async (hostId?: string) => !hostId ? (fake.log.push('inspect:local'), fake.local) : hostId === DEV ? { status: 'ready', version: '1.10.0', models } : { status: 'unsupported', message: 'Not connected.' },
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async () => ({ accepted: true }),
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => saved,
      loadSession: async () => ({ turns: [] }),
      openSession: async (sessionId: string | null, id?: string) => { fake.log.push(`open:${sessionId}`); return { hostId: id ?? 'local' }; },
      onEvent: () => () => {},
      // E2: terminals by host ID. Each opened terminal greets with its own name.
      terminals: (() => {
        let opened = 0;
        const greet = (terminalId: string, text: string) => setTimeout(() => terminalListener?.({ type: 'data', terminalId, data: text }), 0);
        return {
          open: async (sessionId: string) => { fake.log.push(`open-session:${sessionId}`); throw new Error('not used'); },
          openHome: async (hostId: string, cols: number, rows: number) => {
            const terminalId = `home${String(++opened).padStart(18, '0')}`;
            fake.log.push(`openHome:${hostId}:${cols > 1 && rows > 0}`);
            greet(terminalId, `shell ${opened} in ~ on ${hostId}\r\n$ `);
            return { terminalId };
          },
          listHome: async (hostId: string) => { fake.log.push(`listHome:${hostId}`); return { terminals: hostId === DEV ? fake.running : [] }; },
          attachHome: async (hostId: string, terminalId: string) => { fake.log.push(`attachHome:${hostId}:${terminalId}`); return { terminalId, data: 'kept running on the host\r\n$ ' }; },
          list: async () => ({ terminals: [] }),
          attach: async () => { throw new Error('not used'); },
          input: async (terminalId: string, data: string) => { fake.log.push(`input:${terminalId}:${data}`); },
          resize: async () => {},
          ack: async () => {},
          busy: async () => false,
          close: async (terminalId: string) => { fake.log.push(`close:${terminalId}`); return { closed: true }; },
          onEvent: (callback: (event: TerminalEvent) => void) => { terminalListener = callback; return () => { terminalListener = null; }; },
        };
      })(),
      hosts: {
        list: async () => hosts,
        connect: async (id: string) => { fake.log.push(`connect:${id}`); return hosts.find((host) => host.id === id); },
        disconnect: async (id: string) => { fake.log.push(`disconnect:${id}`); return { ...hosts.find((host) => host.id === id), status: 'disconnected' }; },
        remove: async (id: string) => { fake.log.push(`remove:${id}`); return { removed: true }; },
        setAutoReconnect: async (id: string, enabled: boolean) => { fake.log.push(`auto:${id}:${enabled}`); return { ...hosts.find((host) => host.id === id), autoReconnect: enabled }; },
        // K3: "Load Pi extensions on <host>", by host ID ('local' for This computer).
        setExtensions: async (id: string, enabled: boolean) => {
          fake.log.push(`extensions:${id}:${enabled}`);
          if (fake.failExtensions) throw new Error('Could not save the setting.');
          if (id === 'local') fake.local = { ...fake.local, extensions: enabled };
          return { extensions: enabled };
        },
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: ['proj'] }),
        planPiSetupCopy: async () => { throw new Error('not used'); },
        applyPiSetupCopy: async () => { throw new Error('not used'); },
        cancelPiSetupCopy: async () => ({ cancelled: true }),
        reloadEnvironment: async (id: string) => hosts.find((host) => host.id === id),
        testPi: async () => ({ ok: true, reply: 'pong' }),
        removeRailyard: async (id: string) => hosts.find((host) => host.id === id),
        terminals: async () => ({ connected: true, terminals: [] }),
        closeTerminal: async () => ({ closed: false }),
      },
    };
  }, { DEV, OLD, models, local: options.local ?? { status: 'ready', version: '1.9.1', models }, running: options.running ?? [] });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const hostsRegion = (page: Page) => page.getByRole('region', { name: 'Hosts' });
const hostRow = (page: Page, name: RegExp) => hostsRegion(page).getByRole('button', { name });
const hostPage = (page: Page, name: string) => page.getByRole('main', { name });
const composer = (page: Page) => page.getByRole('combobox', { name: 'Message' });
const log = (page: Page) => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.log);

test('a remote host row opens its page in place of the chat, with its status, Pi, setup, settings and sessions', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^Dev box/u).click();
  const dev = hostPage(page, 'Dev box');
  await expect(dev).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  await expect(dev.getByRole('heading', { level: 1, name: 'Dev box' })).toBeFocused();
  await expect(hostRow(page, /^Dev box/u)).toHaveAttribute('aria-current', 'page');
  // No session is shown as current while a host's page is.
  await expect(page.locator('.local-session-list [aria-current="page"]')).toHaveCount(0);
  // The old panel under the row is gone.
  await expect(hostsRegion(page).locator('.host-panel')).toHaveCount(0);
  await expect(dev.getByText('dev-box', { exact: true })).toBeVisible();
  await expect(dev.getByRole('img', { name: 'Connected' })).toBeVisible();
  await expect(dev.getByText('Pi 1.10.0 is ready.')).toBeVisible();
  await expect(dev.getByText('Setup: all 2 checks passed')).toBeVisible();
  await expect(dev.getByRole('checkbox', { name: 'Reconnect automatically when sessions were working' })).toBeChecked();
  await expect(dev.getByRole('button', { name: 'Test Pi' })).toBeVisible();
  await expect(dev.getByRole('button', { name: 'Reload environment' })).toBeVisible();
  await expect(dev.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  await expect(dev.getByRole('button', { name: 'Remove host' })).toBeVisible();
  await expect(dev.getByRole('button', { name: 'Copy Pi setup to this host…' })).toBeVisible();
  await expect(dev.getByRole('button', { name: 'Import Pi setup from this host…' })).toBeVisible();
  // Only this host's sessions; a click opens one.
  const sessions = dev.getByRole('list', { name: 'Sessions on Dev box' });
  await expect(sessions.getByRole('button')).toHaveText([/Dev work/u, /More dev work/u]);
  await sessions.getByRole('button', { name: /More dev work/u }).click();
  await expect(hostPage(page, 'Dev box')).toHaveCount(0);
  await expect(page.locator('.session-header h1')).toHaveText('More dev work');
  await expect(page.locator('.local-session-list [aria-current="page"]')).toHaveText(/More dev work/u);
  await expect(hostRow(page, /^Dev box/u)).not.toHaveAttribute('aria-current', 'page');
});

test('a session row in the sidebar goes back from a host page to the chat', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^Old box/u).click();
  const old = hostPage(page, 'Old box');
  await expect(old.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await expect(old.getByRole('list', { name: 'Sessions on Old box' }).getByRole('button')).toHaveText([/Old work/u]);
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: /^Local work/u }).click();
  await expect(old).toHaveCount(0);
  await expect(page.locator('.session-header h1')).toHaveText('Local work');
});

test('New session on a host opens the draft with that host chosen', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^Dev box/u).click();
  await hostPage(page, 'Dev box').getByRole('button', { name: 'New session on Dev box' }).click();
  await expect(hostPage(page, 'Dev box')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Host' })).toHaveValue(DEV);
  await expect(page.locator('.local-session-list [aria-current="page"]')).toHaveText(/New session/u);
  await expect(composer(page)).toBeFocused();
  await expect(page.getByRole('button', { name: 'Choose remote folder' })).toBeEnabled();
  // And back to This computer from its page.
  await hostRow(page, /^This computer/u).click();
  await hostPage(page, 'This computer').getByRole('button', { name: 'New session on This computer' }).click();
  await expect(page.getByRole('combobox', { name: 'Host' })).toHaveValue('local');
  await expect(page.locator('.local-session-list .session-row')).toHaveCount(5);
});

test('This computer has a page too: its Pi and sessions, without Disconnect or Remove', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^This computer/u).click();
  const local = hostPage(page, 'This computer');
  await expect(local.getByText('Pi 1.9.1 is ready.')).toBeVisible();
  await expect(local.getByRole('list', { name: 'Sessions on This computer' }).getByRole('button')).toHaveText([/Local work/u]);
  await expect(local.getByRole('button', { name: /Disconnect|Remove|Connect/u })).toHaveCount(0);
  await expect(local.getByRole('button', { name: 'Check again' })).toBeVisible();
});

test('F2: the footer warning opens This computer’s page', async ({ page }) => {
  const message = 'Pi was not found. Install Pi or set RAILYARD_PI_PATH, then restart.';
  await openApp(page, { local: { status: 'missing', message } });
  await page.locator('aside.sidebar').getByRole('button', { name: /^Pi isn’t ready on this computer/u }).click();
  const local = hostPage(page, 'This computer');
  await expect(local.getByText(message)).toBeVisible();
  await expect(local.getByRole('heading', { level: 1, name: 'This computer' })).toBeFocused();
  await page.evaluate((info) => { (window as unknown as { __fake: Fake }).__fake.local = info; }, { status: 'ready', version: '1.10.0', models } as PiRuntimeInfo);
  await local.getByRole('button', { name: 'Check again' }).click();
  await expect(local.getByText('Pi 1.10.0 is ready.')).toBeVisible();
});

test('the host page fits 850 × 560 and every control is reachable with the keyboard', async ({ page }) => {
  await openApp(page, {}, { width: 850, height: 560 });
  await hostRow(page, /^Dev box/u).focus();
  await page.keyboard.press('Enter');
  const dev = hostPage(page, 'Dev box');
  await expect(dev.getByRole('heading', { level: 1, name: 'Dev box' })).toBeFocused();
  // Nothing sticks out sideways.
  expect(await dev.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const box = await dev.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(850);
  // Tab reaches each control in turn, each one scrolled into view.
  const wanted = ['New session on Dev box', 'Dev work', 'More dev work', 'Test Pi', 'Disconnect', 'Remove host'];
  const reached: string[] = [];
  for (let index = 0; index < 40 && reached.length < wanted.length; index += 1) {
    await page.keyboard.press('Tab');
    const name = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement | null;
      if (!active?.closest('.host-page')) return '';
      return (active.getAttribute('aria-label') || active.textContent || '').trim();
    });
    const match = wanted.find((entry) => name.startsWith(entry));
    if (match && !reached.includes(match)) {
      reached.push(match);
      await expect(page.locator(':focus')).toBeInViewport();
    }
  }
  expect(reached.sort()).toEqual([...wanted].sort());
});

test('Disconnect and Remove act on the page’s host; removing goes back to the chat', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^Dev box/u).click();
  const dev = hostPage(page, 'Dev box');
  await dev.getByRole('button', { name: 'Disconnect' }).click();
  await expect(dev.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await dev.getByRole('button', { name: 'Remove host' }).click();
  await expect(dev).toHaveCount(0);
  await expect(hostRow(page, /^Dev box/u)).toHaveCount(0);
  await expect(composer(page)).toBeVisible();
  expect(await log(page)).toEqual(expect.arrayContaining([`disconnect:${DEV}`, `remove:${DEV}`]));
});

// ---- E2: host terminals ------------------------------------------------------------

const terminalArea = (page: Page, label: string) => page.getByRole('group', { name: `Terminals on ${label}` });
const emitTerminal = (page: Page, event: TerminalEvent) => page.evaluate((value) => (window as unknown as { __fake: Fake }).__fake.emitTerminal(value), event);
const home = (n: number) => `home${String(n).padStart(18, '0')}`;

test('E2: This computer\'s page opens several terminals in its home folder, by host ID, from the mouse and the keyboard', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^This computer/u).click();
  const area = terminalArea(page, 'This computer');
  await expect(area.getByText('No terminals open on This computer.', { exact: false })).toBeVisible();
  await area.getByRole('button', { name: 'New terminal on This computer' }).click();
  const one = area.getByRole('tab', { name: 'Terminal 1' });
  await expect(one).toHaveAttribute('aria-selected', 'true');
  await expect(area.locator('.xterm-rows')).toContainText('shell 1 in ~ on local');
  // Focus is in the terminal: typing reaches the shell.
  await page.keyboard.type('pwd');
  await expect.poll(async () => (await log(page)).filter((entry) => entry.startsWith('input:')).map((entry) => entry.split(':').slice(2).join(':')).join('')).toContain('pwd');
  // ⌘/Ctrl+J opens another one on this host's page.
  await page.keyboard.press('Control+j');
  await expect(area.getByRole('tab', { name: 'Terminal 2' })).toHaveAttribute('aria-selected', 'true');
  expect((await log(page)).filter((entry) => entry.startsWith('openHome'))).toEqual(['openHome:local:true', 'openHome:local:true']);
  // Arrow keys move between the tabs; Delete closes one.
  await area.getByRole('tab', { name: 'Terminal 2' }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(one).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(one).toHaveCount(0);
  expect(await log(page)).toContain(`close:${home(1)}`);
  // A shell that exits closes its tab, as in a session's panel.
  await emitTerminal(page, { type: 'exit', terminalId: home(2), exitCode: 0, signal: null });
  await expect(area.getByRole('tab')).toHaveCount(0);
  await expect(area.getByText('No terminals open on This computer.', { exact: false })).toBeVisible();
  // Nothing opened a session's terminal or named a folder.
  expect((await log(page)).filter((entry) => entry.startsWith('open-session'))).toEqual([]);
});

test('E2: a remote host\'s running terminals come back as tabs on its page, attached by host ID', async ({ page }) => {
  const running = [{ terminalId: 'kept000000000000000001', createdAt: null, number: 1 }, { terminalId: 'kept000000000000000002', createdAt: null, number: 2 }];
  await openApp(page, { running });
  await hostRow(page, /^Dev box/u).click();
  const area = terminalArea(page, 'Dev box');
  await expect(area.getByRole('tab')).toHaveText(['Terminal 1', 'Terminal 2']);
  await expect(area.locator('.xterm-rows').first()).toContainText('kept running on the host');
  await expect.poll(async () => (await log(page)).filter((entry) => entry.startsWith('attachHome')).sort()).toEqual(running.map(({ terminalId }) => `attachHome:${DEV}:${terminalId}`));
  await area.getByRole('tab', { name: 'Terminal 2' }).click();
  await expect(area.getByRole('tabpanel', { name: 'Terminal 2' }).locator('.xterm-rows')).toContainText('kept running on the host');
  // Leaving the page and coming back does not attach or list twice into new tabs.
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: /^Dev work/u }).click();
  await hostRow(page, /^Dev box/u).click();
  await expect(area.getByRole('tab')).toHaveText(['Terminal 1', 'Terminal 2']);
  expect((await log(page)).filter((entry) => entry.startsWith('attachHome')).length).toBe(2);
  // A new one gets the next number.
  await area.getByRole('button', { name: 'New terminal on Dev box' }).click();
  await expect(area.getByRole('tab', { name: 'Terminal 3' })).toHaveAttribute('aria-selected', 'true');
  expect(await log(page)).toContain(`openHome:${DEV}:true`);
});

test('E2: a disconnected host\'s page says to connect before opening a terminal', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^Old box/u).click();
  const area = terminalArea(page, 'Old box');
  await expect(area.getByRole('button', { name: 'New terminal on Old box' })).toBeDisabled();
  await expect(area.getByText('Connect to Old box to open a terminal there.')).toBeVisible();
  await page.keyboard.press('Control+j');
  expect((await log(page)).filter((entry) => entry.startsWith('openHome'))).toEqual([]);
});

test('E2: the host page with a terminal fits 850 × 560', async ({ page }) => {
  await openApp(page, {}, { width: 850, height: 560 });
  await hostRow(page, /^Dev box/u).click();
  const area = terminalArea(page, 'Dev box');
  const add = area.getByRole('button', { name: 'New terminal on Dev box' });
  await add.focus();
  await page.keyboard.press('Enter');
  await expect(area.locator('.xterm-rows')).toContainText(`shell 1 in ~ on ${DEV}`);
  await expect(area.getByRole('tab', { name: 'Terminal 1' })).toBeInViewport();
  const dev = hostPage(page, 'Dev box');
  expect(await dev.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const box = await area.boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(850);
  expect(box!.height).toBeGreaterThanOrEqual(200);
  await page.screenshot({ path: `review/host-page-850x560-${process.platform}.png`, caret: 'hide' });
});

test('K3: each host page has "Load Pi extensions on <host>", off by default, with a note; it is saved by host ID', async ({ page }) => {
  await openApp(page);
  await hostRow(page, /^Dev box/u).click();
  const dev = hostPage(page, 'Dev box');
  const devBox = dev.getByRole('checkbox', { name: 'Load Pi extensions on Dev box' });
  await expect(devBox).not.toBeChecked();
  await expect(dev.getByText(/Extensions run code with your account’s access on Dev box and may need Pi’s terminal UI/u)).toBeVisible();
  await devBox.check();
  await expect(devBox).toBeChecked();
  expect(await log(page)).toContain(`extensions:${DEV}:true`);

  // This computer's setting is its own; after a change Railyard reads Pi again (its models may change).
  await hostRow(page, /^This computer/u).click();
  const local = hostPage(page, 'This computer');
  const localBox = local.getByRole('checkbox', { name: 'Load Pi extensions on This computer' });
  await expect(localBox).not.toBeChecked();
  const inspects = (await log(page)).filter((entry) => entry === 'inspect:local').length;
  await localBox.check();
  await expect(localBox).toBeChecked();
  await expect.poll(async () => (await log(page)).filter((entry) => entry === 'inspect:local').length).toBeGreaterThan(inspects);
  expect(await log(page)).toContain('extensions:local:true');

  // A setting that could not be saved goes back.
  await page.evaluate(() => { (window as unknown as { __fake: Fake }).__fake.failExtensions = true; });
  await localBox.click();
  await expect(localBox).toBeChecked();
  expect(await log(page)).toContain('extensions:local:false');
});
