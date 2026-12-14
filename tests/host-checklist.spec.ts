// Browser tests for the host setup checklist (H1). The page gets a minimal stand-in for the
// Electron bridge; host events with each step's progress are pushed in as main would send them.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const HOST_ID = '11111111-1111-4111-8111-111111111111';
const NEW_ID = '22222222-2222-4222-8222-222222222222';
const STEPS: [string, string][] = [
  ['reach', 'Reach the host'], ['host_key', 'Host key'], ['sign_in', 'SSH sign-in'], ['platform', 'Platform'], ['node', 'Node.js'], ['pi', 'Pi'],
  ['linger', 'Keep work running after logout'], ['relay_files', 'Relay folder'], ['relay_install', 'Install the relay'], ['relay_start', 'Start the relay'], ['pi_signin', 'Pi sign-in'],
];
const PI_SIGNIN = 'Pi on dev-box is not signed in. Run "ssh dev-box", start pi and sign in with /login (or add an API key), then retry.';

type Scenario = 'signin' | 'hostkey' | 'unreachable' | 'connected' | 'hostkey-new' | 'hostkey-changed' | 'linger' | 'linger-refused';
const FINGERPRINT = 'SHA256:9zVG9y87eYQp1hX9Xv+kzBDofnZdXemfDh3eD2gljhw';
const CHANGED = "WARNING: dev-box's host key has CHANGED since this computer last connected. This can mean someone is intercepting the connection (an attack). It can also mean dev-box was reinstalled or its key was replaced. Railyard never accepts a changed host key. Only if you know why it changed, remove the old key with ssh-keygen -R, then check again to compare the new key's fingerprint.";
const LINGER = 'dev-box stops your processes when you log out, so remote work would stop whenever Railyard disconnects. Run "loginctl enable-linger" on dev-box, then retry.';

async function openApp(page: Page, scenario: Scenario) {
  await page.addInitScript(({ hostId, newId, steps, scenario, piSignin, fingerprint, changed, linger }) => {
    const calls: unknown[][] = [];
    const win = window as unknown as { __calls: unknown[][]; __emit: (event: unknown) => void; __next: (() => void) | null; railyard: unknown };
    win.__calls = calls;
    let listener: (event: unknown) => void = () => {};
    win.__emit = (event) => listener(event);
    const view = (stop: number, status: string, extra: Record<string, unknown> = {}) => steps.map(([id, label], index) => ({
      id, label, status: index < stop ? 'ok' : index === stop ? status : 'pending', ...(index === stop ? extra : {}),
    }));
    const failures: Record<string, { host: Record<string, unknown> }> = {
      signin: { host: { status: 'attention', code: 'pi_signin', message: piSignin,
        steps: view(10, 'action', { code: 'pi_signin', message: piSignin, action: { id: 'copy_pi_setup', kind: 'one-click', label: 'Copy Pi setup from this computer…', available: true } }) } },
      hostkey: { host: { status: 'attention', code: 'host_key', message: 'dev-box\'s host key is not trusted on this computer yet. Run "ssh dev-box" once in a terminal to check and accept it, then retry.',
        steps: view(1, 'action', { code: 'host_key', message: 'dev-box\'s host key is not trusted on this computer yet. Run "ssh dev-box" once in a terminal to check and accept it, then retry.', action: { id: 'accept_host_key', kind: 'one-click', label: 'Check and trust the host key…', available: false } }) } },
      unreachable: { host: { status: 'disconnected', code: 'unreachable', message: 'Railyard could not reach dev-box. Check the host name and your network, and that "ssh dev-box" works in a terminal, then retry.',
        steps: view(0, 'failed', { code: 'unreachable', message: 'Railyard could not reach dev-box. Check the host name and your network, and that "ssh dev-box" works in a terminal, then retry.' }) } },
      connected: { host: { status: 'connected', steps: view(11, 'ok') } },
      'hostkey-new': { host: { status: 'attention', code: 'host_key', message: 'dev-box\'s host key is not trusted on this computer yet.',
        steps: view(1, 'action', { code: 'host_key', message: 'dev-box\'s host key is not trusted on this computer yet.', action: { id: 'accept_host_key', kind: 'one-click', label: 'Check and trust the host key…', available: true,
          description: 'Railyard fetches dev-box\'s host key and shows its fingerprint. Nothing is trusted until you compare it with the host\'s and accept it; then Railyard adds that key to the known_hosts file ssh uses.' } }) } },
      'hostkey-changed': { host: { status: 'attention', code: 'host_key_changed', message: changed,
        steps: view(1, 'action', { code: 'host_key_changed', message: changed, action: { id: 'remove_host_key', kind: 'assisted', label: 'Remove the old host key', available: true, command: 'ssh-keygen -R dev-box',
          description: 'Only if you know dev-box was reinstalled or its key was replaced: run this command in a terminal to remove the old key from this computer\'s known_hosts, then check again.' } }) } },
      linger: { host: { status: 'attention', code: 'linger', message: linger,
        steps: view(6, 'action', { code: 'linger', message: linger, action: { id: 'enable_linger', kind: 'one-click', label: 'Keep work running after you log out of dev-box', available: true,
          description: 'Runs "loginctl enable-linger" on dev-box, without sudo, so the relay and Pi keep running after you log out or Railyard disconnects.' } }) } },
    };
    failures['linger-refused'] = failures.linger;
    const host = { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, ...failures[scenario].host };
    const fresh = (extra: Record<string, unknown>) => ({ id: newId, kind: 'ssh', label: 'Fresh box', alias: 'me@fresh-box', autoReconnect: false, ...extra });
    // Adding a host ticks through every step, as main reports it, then ends connected. The
    // test moves it on one report at a time with __next().
    win.__next = null;
    const tick = () => new Promise<void>((resolve) => { win.__next = () => { win.__next = null; resolve(); }; });
    const add = async () => {
      calls.push(['add']);
      for (let index = 0; index < steps.length; index++) {
        // H3: a running step can say what it waits for, e.g. a Pi turn before an update.
        listener({ type: 'host', host: fresh({ status: 'connecting', steps: view(index, 'running', index === 5 ? { note: 'Waiting for the running Pi turn on me@fresh-box to finish before updating Pi.' } : {}) }) });
        await tick();
        listener({ type: 'host', host: fresh({ status: 'connecting', steps: view(index + 1, 'running').map((step, i) => i === index + 1 ? { ...step, status: 'pending' } : step) }) });
        await tick();
      }
      const done = fresh({ status: 'connected', steps: view(11, 'ok') });
      listener({ type: 'host', host: done });
      return done;
    };
    win.railyard = {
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
      onEvent: (callback: (event: unknown) => void) => { listener = callback; return () => {}; },
      hosts: {
        list: async () => [host],
        add,
        remove: async () => ({ removed: true }),
        connect: async (id: string) => { calls.push(['connect', id]); return host; },
        disconnect: async () => host,
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: [] }),
        setAutoReconnect: async () => host,
        planPiSetupCopy: async (id: string, direction: string) => {
          calls.push(['plan', id, direction]);
          return {
            token: 'T'.repeat(32), direction, hostId: id, hostLabel: 'Dev box', expiresAt: Date.now() + 600_000,
            source: { status: 'ok', files: { auth: 'ok', models: 'ok', settings: 'ok' }, skippedProviders: 0 },
            destination: { status: 'ok', files: { auth: 'ok', models: 'ok', settings: 'ok' } },
            providers: [{ id: 'azure', kind: 'api_key', status: 'will_add', label: 'API key and 7 models', models: 7, checkable: true, checked: true }],
            selection: { status: 'same', models: 7, missingModels: 0, defaultDecision: 'skip' },
          };
        },
        cancelPiSetupCopy: async () => ({ cancelled: true }),
        // H4: main's one-click fixes, as the window sees them.
        scanHostKey: async (id: string) => {
          calls.push(['scan', id]);
          return { alias: 'dev-box', hostname: '10.0.0.5', port: 22, keys: [{ type: 'ssh-ed25519', name: 'ED25519', fingerprint }] };
        },
        acceptHostKey: async (id: string) => {
          calls.push(['accept', id]);
          const done = { ...host, status: 'connected', code: undefined, message: undefined, steps: view(11, 'ok') };
          listener({ type: 'host', host: done });
          return { fingerprint, host: done };
        },
        cancelHostKey: async (id: string) => { calls.push(['cancel', id]); return { cancelled: true }; },
        enableLinger: async (id: string) => {
          calls.push(['linger', id]);
          if (scenario === 'linger-refused') return { enabled: false, command: 'sudo loginctl enable-linger me' };
          const done = { ...host, status: 'connected', code: undefined, message: undefined, steps: view(11, 'ok') };
          listener({ type: 'host', host: done });
          return { enabled: true, host: done };
        },
      },
    };
  }, { hostId: HOST_ID, newId: NEW_ID, steps: STEPS, scenario, piSignin: PI_SIGNIN, fingerprint: FINGERPRINT, changed: CHANGED, linger: LINGER });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const hostsRegion = (page: Page) => page.getByRole('region', { name: 'Hosts' });
// E: a host's row opens its page, which has its checklist.
const hostPage = (page: Page) => page.locator('.host-page');
const checklist = (page: Page) => hostPage(page).getByRole('list', { name: 'Setup checks' });
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: unknown[][] }).__calls);
const step = (page: Page, label: string) => checklist(page).getByRole('listitem').filter({ hasText: label });
const mark = (page: Page, label: string) => step(page, label).getByRole('img').first();

test('a new host shows its steps ticking in order, ending at Connected, using only the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'connected');
  await hostsRegion(page).getByRole('button', { name: 'Add host' }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('me@fresh-box');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Fresh box');
  await page.keyboard.press('Enter');

  // The new host's page opens by itself and its checklist fills in, one step after another.
  const next = async () => {
    await page.waitForFunction(() => Boolean((window as unknown as { __next: unknown }).__next));
    await page.evaluate(() => (window as unknown as { __next: () => void }).__next());
  };
  const marks = () => checklist(page).getByRole('img').evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')));
  const seen: string[][] = [];
  for (let report = 0; report < STEPS.length * 2; report++) {
    await page.waitForFunction(() => Boolean((window as unknown as { __next: unknown }).__next));
    const running = Math.floor(report / 2);
    const expected = STEPS.map((_, index) => index < running || (index === running && report % 2) ? 'Done' : index === running ? 'Checking' : 'Not checked yet');
    await expect.poll(marks).toEqual(expected);
    if (report === 10) {
      await expect(checklist(page).getByRole('listitem').nth(5)).toContainText('Pi · Waiting for the running Pi turn on me@fresh-box to finish before updating Pi.');
      await expect(hostPage(page).getByRole('status')).toHaveText('Pi: Waiting for the running Pi turn on me@fresh-box to finish before updating Pi.');
    }
    seen.push(expected);
    await next();
  }
  expect(seen.length).toBe(22);
  const fresh = hostsRegion(page).getByRole('button', { name: /Fresh box/u });
  await expect(fresh.getByRole('img', { name: 'Connected' })).toBeVisible();
  expect(await calls(page)).toEqual([['add']]);

  // A connected host folds its checklist into one line that opens from the keyboard.
  await fresh.focus();
  await page.keyboard.press('Enter');
  const summary = hostPage(page).getByText('Setup: all 11 checks passed');
  await expect(summary).toBeVisible();
  await expect(checklist(page)).toBeHidden();
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(checklist(page).getByRole('listitem')).toHaveCount(11);
  await expect(checklist(page).getByRole('img', { name: 'Done' })).toHaveCount(11);
});

test('a step with a one-click fix shows ⚠ and its button, reachable by keyboard; it fits at 850×560', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'signin');
  const row = hostsRegion(page).getByRole('button', { name: /Dev box/u });
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(mark(page, 'Pi sign-in')).toHaveAccessibleName('Needs your action');
  // The ten steps that passed fold into one line, which opens to list them.
  await expect(checklist(page).getByRole('listitem')).toHaveCount(1);
  const passed = hostPage(page).getByText('10 checks passed');
  await expect(passed).toBeVisible();
  // The message appears once, on its step, with the step's own fix.
  await expect(hostPage(page).getByText(PI_SIGNIN)).toHaveCount(1);
  await expect(step(page, 'Pi sign-in').getByText(PI_SIGNIN)).toBeVisible();
  const offer = hostPage(page).getByRole('button', { name: 'Copy Pi setup from this computer…' });
  await expect(offer).toHaveCount(1);

  // Tab from the page's heading reaches New session, the passed checks, then the fix.
  await expect(hostPage(page).getByRole('heading', { level: 1 })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(passed).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(offer).toBeFocused();

  // Fits: nothing overflows sideways, and the step and its button are on screen.
  const region = hostPage(page);
  expect(await region.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  const top = (await region.boundingBox())!.y;
  for (const target of [passed, offer, step(page, 'Pi sign-in').getByText(PI_SIGNIN)]) {
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(top);
    expect(box!.x + box!.width).toBeLessThanOrEqual(850);
    expect(box!.y + box!.height).toBeLessThanOrEqual(560);
  }
  await page.screenshot({ path: `review/host-checklist-850x560-${process.platform}.png`, caret: 'hide' });

  // The passed checks open from the keyboard too.
  await passed.focus();
  await page.keyboard.press('Enter');
  const passedList = hostPage(page).getByRole('list', { name: 'Checks passed' });
  await expect(passedList.getByRole('img', { name: 'Done' })).toHaveCount(10);
  await expect(passedList.getByRole('listitem').first()).toHaveText('Reach the host');
  await page.keyboard.press('Enter');
  await expect(passedList).toBeHidden();

  await offer.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Copy Pi setup to Dev box' });
  await expect(dialog.getByRole('list', { name: 'What to copy' })).toBeVisible();
  expect(await calls(page)).toEqual([['plan', HOST_ID, 'to_host']]);
});

test('a fix a later version adds offers Check again; an explain-only failure shows ✕ and its message', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'hostkey');
  const row = hostsRegion(page).getByRole('button', { name: /Dev box/u });
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(mark(page, 'Host key')).toHaveAccessibleName('Needs your action');
  await expect(checklist(page).getByRole('listitem')).toHaveCount(1);
  await expect(hostPage(page).getByText('1 check passed')).toBeVisible();
  await expect(hostPage(page).getByText('Not checked yet: SSH sign-in, Platform, Node.js, Pi,', { exact: false })).toBeVisible();
  await expect(step(page, 'Host key').getByText('host key is not trusted on this computer yet', { exact: false })).toBeVisible();
  await expect(hostPage(page).getByRole('heading', { level: 1 })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const again = step(page, 'Host key').getByRole('button', { name: 'Check again' });
  await expect(again).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => calls(page)).toEqual([['connect', HOST_ID]]);
});

test('an unreachable host shows ✕ on the reach step with its message', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'unreachable');
  await hostsRegion(page).getByRole('button', { name: /Dev box/u }).click();
  await expect(mark(page, 'Reach the host')).toHaveAccessibleName('Failed');
  await expect(step(page, 'Reach the host').getByText('Railyard could not reach dev-box.', { exact: false })).toBeVisible();
  await expect(hostPage(page).getByText('Railyard could not reach dev-box.', { exact: false })).toHaveCount(1);
  await expect(step(page, 'Reach the host').getByRole('button', { name: 'Check again' })).toBeVisible();
});

// ---- H4: one-click fixes -----------------------------------------------------------

const openHost = async (page: Page) => {
  const row = hostsRegion(page).getByRole('button', { name: /Dev box/u });
  await row.focus();
  await page.keyboard.press('Enter');
  return row;
};
const fitsOnScreen = async (page: Page, targets: import('@playwright/test').Locator[]) => {
  const region = hostPage(page);
  expect(await region.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  for (const target of targets) {
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(850);
    expect(box!.y + box!.height).toBeLessThanOrEqual(560);
  }
};

test('an unknown host key: the button says what happens, shows the fingerprint to compare, and declining trusts nothing', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'hostkey-new');
  await openHost(page);
  await expect(mark(page, 'Host key')).toHaveAccessibleName('Needs your action');
  await expect(step(page, 'Host key').getByText('Nothing is trusted until you compare it', { exact: false })).toBeVisible();
  const check = step(page, 'Host key').getByRole('button', { name: 'Check and trust the host key…' });
  await expect(hostPage(page).getByRole('heading', { level: 1 })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(check).toBeFocused();
  await page.keyboard.press('Enter');

  const group = hostPage(page).getByRole('group', { name: 'Host key fingerprint' });
  await expect(group.getByText(FINGERPRINT, { exact: true })).toBeVisible();
  await expect(group.getByText('ED25519', { exact: true })).toBeVisible();
  await expect(group.getByText('Compare the fingerprint with the host\'s', { exact: false })).toBeVisible();
  const trust = group.getByRole('button', { name: 'Trust and connect' });
  const decline = group.getByRole('button', { name: 'Don’t trust' });
  await fitsOnScreen(page, [group.getByText(FINGERPRINT, { exact: true }), trust, decline]);
  await page.screenshot({ path: `review/host-key-850x560-${process.platform}.png`, caret: 'hide' });

  await decline.click();
  await expect(group).toBeHidden();
  await expect(check).toBeVisible();
  expect(await calls(page)).toEqual([['scan', HOST_ID], ['cancel', HOST_ID]]);

  // Accepting: the host connects.
  await check.click();
  await hostPage(page).getByRole('group', { name: 'Host key fingerprint' }).getByRole('button', { name: 'Trust and connect' }).click();
  await expect(hostsRegion(page).getByRole('button', { name: /Dev box/u }).getByRole('img', { name: 'Connected' })).toBeVisible();
  expect(await calls(page)).toEqual([['scan', HOST_ID], ['cancel', HOST_ID], ['scan', HOST_ID], ['accept', HOST_ID]]);
});

test('a changed host key shows the warning and only the command to remove the old key; no button accepts it', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'hostkey-changed');
  await openHost(page);
  await expect(mark(page, 'Host key')).toHaveAccessibleName('Needs your action');
  const warning = step(page, 'Host key').getByText(CHANGED);
  await expect(warning).toBeVisible();
  await expect(warning).toHaveClass(/host-error/u);
  await expect(step(page, 'Host key').getByText('ssh-keygen -R dev-box', { exact: true })).toBeVisible();
  // Nothing on the host page trusts, accepts or fetches a key.
  await expect(hostPage(page).getByRole('button', { name: /trust|accept/iu })).toHaveCount(0);
  const copy = step(page, 'Host key').getByRole('button', { name: 'Copy the command to remove the old host key' });
  await copy.click();
  await expect(copy).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('ssh-keygen -R dev-box');
  await fitsOnScreen(page, [warning, copy, step(page, 'Host key').getByRole('button', { name: 'Check again' })]);
  await step(page, 'Host key').getByRole('button', { name: 'Check again' }).click();
  await expect.poll(() => calls(page)).toEqual([['connect', HOST_ID]]);
});

test('linger: one click keeps work running after logout and the host connects', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'linger');
  await openHost(page);
  await expect(step(page, 'Keep work running after logout').getByText('Runs "loginctl enable-linger" on dev-box, without sudo', { exact: false })).toBeVisible();
  const enable = step(page, 'Keep work running after logout').getByRole('button', { name: 'Keep work running after you log out of dev-box' });
  await fitsOnScreen(page, [enable]);
  await enable.click();
  await expect(hostsRegion(page).getByRole('button', { name: /Dev box/u }).getByRole('img', { name: 'Connected' })).toBeVisible();
  expect(await calls(page)).toEqual([['linger', HOST_ID]]);
});

test('linger refused: the assisted sudo command is shown with a copy button', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 850, height: 560 });
  await openApp(page, 'linger-refused');
  await openHost(page);
  await step(page, 'Keep work running after logout').getByRole('button', { name: 'Keep work running after you log out of dev-box' }).click();
  await expect(step(page, 'Keep work running after logout').getByText('dev-box did not allow this without an administrator.', { exact: false })).toBeVisible();
  await expect(step(page, 'Keep work running after logout').getByText('sudo loginctl enable-linger me', { exact: true })).toBeVisible();
  const copy = step(page, 'Keep work running after logout').getByRole('button', { name: 'Copy the command to keep work running after logout' });
  await copy.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('sudo loginctl enable-linger me');
  await expect(step(page, 'Keep work running after logout').getByRole('button', { name: 'Keep work running after you log out of dev-box' })).toHaveCount(0);
  await fitsOnScreen(page, [copy, step(page, 'Keep work running after logout').getByRole('button', { name: 'Check again' })]);
  expect(await calls(page)).toEqual([['linger', HOST_ID]]);
});
