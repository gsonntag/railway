// Browser tests for slash commands in the composer (item K1): "/" at the start of the message
// opens a list of commands, filtered as the user types. Arrow keys move, Tab or Enter complete,
// Esc closes. Each entry shows its name, description and source. The page gets a stand-in for
// the Electron bridge that records what the window asks main to do.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

type Fake = { log: string[]; copied: string[]; results: Record<string, unknown>; emit: (event: PiEvent) => void };
const hostId = '11111111-1111-4111-8111-111111111111';

async function openApp(page: Page, size = { width: 1280, height: 800 }) {
  await page.setViewportSize(size);
  await page.addInitScript(({ hostId }) => {
    let listener: ((event: PiEvent) => void) | null = null;
    const fake: Fake = { log: [], copied: [], results: {}, emit: (event) => listener?.(event) };
    (window as unknown as { __fake: Fake }).__fake = fake;
    // /copy writes here instead of the system clipboard.
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { fake.copied.push(text); } } });
    const saved = [
      { id: 'alpha', title: 'Alpha', updatedAt: '2026-01-03T00:00:00.000Z' },
      { id: 'remote', title: 'On the build box', updatedAt: '2025-12-01T00:00:00.000Z', hostId },
    ].map((entry) => ({ cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2025-01-01T00:00:00.000Z', state: 'idle', ...entry }));
    const models = [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }, { id: 'test/other-model', name: 'Other Model', provider: 'test' }];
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
      renameSession: async (sessionId: string, name: string) => { fake.log.push(`rename:${sessionId}:${name}`); return { title: name }; },
      // K2: the app's slash commands, and /new's project ID for a local session's folder.
      runCommand: async (sessionId: string, command: string, args: Record<string, string>) => {
        fake.log.push(`run:${sessionId}:${command}:${JSON.stringify(args)}`);
        const result = fake.results[command];
        if (typeof result === 'string') throw new Error(result);
        return result ?? ({
          compact: { tokensBefore: 150000, estimatedTokensAfter: 32000 },
          model: { applied: true, modelId: args.modelId },
          thinking: { applied: true, level: args.level },
          stats: { messages: { user: 5, assistant: 5, toolCalls: 12 }, tokens: { input: 50000, output: 10000, cacheRead: 40000, cacheWrite: 5000, total: 105000 }, cost: 0.45, contextUsage: { tokens: 60000, contextWindow: 200000, percent: 30 } },
          export: { path: sessionId === 'remote' ? '/home/me/project/pi-session-2026.html' : '/home/me/Documents/Alpha.html' },
          copy: { text: 'The last reply from Pi' },
        } as Record<string, unknown>)[command];
      },
      projectFromSession: async (sessionId: string) => { fake.log.push(`project:${sessionId}`); return { id: 'project-2', path: '/home/me/project' }; },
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
  // Esc on "/", then deleting it and typing "/" again, opens the list again.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('/');
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.press('Backspace');
  await page.keyboard.type('/');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.type('sta');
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
  await expect(composer(page)).toBeFocused();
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
  await page.screenshot({ path: `review/slash-commands-850x560-${process.platform}.png` });
});

// ---- K2: the app's commands run through Pi's RPC ------------------------------------------

const banner = (page: Page) => page.locator('.local-banner');
const runs = async (page: Page) => (await log(page)).filter((entry) => /^(run|prompt|rename|project|start):/u.test(entry));
async function send(page: Page, text: string) {
  await composer(page).focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(text);
  // Typed in full, the command's own entry closes the list, so Enter runs it.
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.press('Enter');
}
async function startPi(page: Page, title: string) {
  await row(page, title).click();
  await send(page, 'Hello');
  await expect(page.locator('.turn .activity').last()).toContainText('Completed');
}

test('/model and /thinking complete their argument, change the pickers, and reach Pi once it runs', async ({ page }) => {
  await openApp(page);
  await row(page, 'Alpha').click();
  await composer(page).focus();
  // "/model " lists the catalog's models; typing filters them.
  await page.keyboard.type('/model ');
  expect(await optionNames(page)).toEqual(['test/test-model', 'test/other-model']);
  await expect(options(page).nth(1)).toContainText('Other Model · test');
  await page.keyboard.type('oth');
  expect(await optionNames(page)).toEqual(['test/other-model']);
  await page.keyboard.press('Tab');
  await expect(composer(page)).toHaveValue('/model test/other-model');
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Model')).toHaveValue('test/other-model');
  await expect(composer(page)).toHaveValue('');
  // Pi has not started for this session: the picker is what the next message uses.
  expect(await runs(page)).toEqual([]);
  // An unknown model changes nothing and says why.
  await send(page, '/model nope/x');
  await expect(banner(page)).toContainText('Pi has no model “nope/x”');
  await expect(page.getByLabel('Model')).toHaveValue('test/other-model');
  await expect(composer(page)).toHaveValue('/model nope/x');

  await send(page, 'Hello');
  await expect(page.locator('.turn .activity')).toContainText('Completed');
  // "/thinking " lists the model's levels.
  await page.keyboard.type('/thinking ');
  expect(await optionNames(page)).toEqual(['low', 'medium', 'high']);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(composer(page)).toHaveValue('/thinking high');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Effort')).toHaveValue('high');
  await send(page, '/model test/test-model');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await send(page, '/thinking turbo');
  await expect(banner(page)).toContainText('“turbo” is not a thinking level');
  expect((await runs(page)).filter((entry) => entry.startsWith('run:'))).toEqual(['run:alpha:thinking:{"level":"high"}', 'run:alpha:model:{"modelId":"test/test-model"}']);
});

test('/compact, /stats, /copy and /export run through Pi for a session; none is sent as a message', async ({ page }) => {
  await openApp(page);
  // A draft has nothing to compact.
  await page.keyboard.press('ControlOrMeta+n');
  await send(page, '/compact');
  await expect(banner(page)).toContainText('Nothing to compact yet');
  await startPi(page, 'Alpha');
  await send(page, '/compact keep the test names');
  await expect(banner(page)).toContainText('Pi compacted the conversation: about 150,000 → 32,000 tokens.');
  await expect(composer(page)).toHaveValue('');
  await send(page, '/stats');
  await expect(banner(page)).toContainText('105,000 tokens (50,000 in, 10,000 out, 40,000 cache read, 5,000 cache write) · $0.45 · context 30% of 200,000');
  await send(page, '/copy');
  await expect(banner(page)).toContainText('Copied Pi’s last reply.');
  expect(await page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.copied)).toEqual(['The last reply from Pi']);
  await send(page, '/export');
  await expect(banner(page)).toContainText('Saved this session to /home/me/Documents/Alpha.html');
  // A cancelled save dialog says nothing; a failure says why.
  await page.evaluate(() => { (window as unknown as { __fake: Fake }).__fake.results = { export: { cancelled: true }, compact: 'Pi could not compact this conversation.' }; });
  await send(page, '/export');
  await expect(banner(page)).toHaveCount(0);
  await send(page, '/compact');
  await expect(banner(page)).toContainText('Pi could not compact this conversation.');
  await expect(page.locator('.turn')).toHaveCount(1);
  expect(await runs(page)).toEqual([
    'start:alpha', 'prompt:alpha:Hello', 'run:alpha:compact:{"instructions":"keep the test names"}', 'run:alpha:stats:{}', 'run:alpha:copy:{}', 'run:alpha:export:{}', 'run:alpha:export:{}', 'run:alpha:compact:{}',
  ]);
});

test('a remote session\'s /export names the file on its host; /name renames; /new opens a draft on the same host and folder', async ({ page }) => {
  await openApp(page);
  await startPi(page, 'On the build box');
  await send(page, '/export');
  await expect(banner(page)).toContainText('Saved this session to /home/me/project/pi-session-2026.html on Build box');
  await send(page, '/name Release notes');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Release notes');
  await send(page, '/new');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New session');
  await expect(page.getByRole('combobox', { name: 'Host' })).toHaveValue(hostId);
  await expect(page.locator('.local-folder')).toContainText('project');
  await expect(composer(page)).toBeFocused();
  // The same from a local session: main gives a project ID for its folder.
  await row(page, 'Alpha').click();
  await send(page, '/new');
  await expect(page.getByRole('combobox', { name: 'Host' })).toHaveValue('local');
  await expect(page.locator('.local-folder')).toContainText('project');
  expect(await runs(page)).toEqual(['start:remote', 'prompt:remote:Hello', 'run:remote:export:{}', 'rename:remote:Release notes', 'project:alpha']);
});

test('an unknown "/foo" is sent as text only after the user confirms; Pi\'s own commands go as a message', async ({ page }) => {
  await openApp(page);
  await startPi(page, 'Alpha');
  const dialogs: string[] = [];
  let accept = false;
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void (accept ? dialog.accept() : dialog.dismiss()); });
  await send(page, '/foo bar');
  await expect.poll(() => dialogs).toEqual(["Send '/foo' to Pi as text?"]);
  await expect(composer(page)).toHaveValue('/foo bar');
  accept = true;
  await page.keyboard.press('Enter');
  await expect(page.locator('.prompt', { hasText: '/foo bar' })).toBeVisible();
  // Pi's prompt templates and skills are messages Pi expands.
  await send(page, '/review the parser');
  await expect(page.locator('.prompt', { hasText: '/review the parser' })).toBeVisible();
  expect(dialogs).toEqual(["Send '/foo' to Pi as text?", "Send '/foo' to Pi as text?"]);
  expect((await runs(page)).filter((entry) => entry.startsWith('prompt:'))).toEqual(['prompt:alpha:Hello', 'prompt:alpha:/foo bar', 'prompt:alpha:/review the parser']);
});
