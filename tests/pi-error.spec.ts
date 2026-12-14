// Browser tests for H0: a turn Pi fails shows Pi's own error under the turn and in the banner,
// for local and remote sessions, live and after a relaunch from the session cache.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const LOCAL_ID = '6a1b2c3d-1111-4aaa-8bbb-000000000001';
const REMOTE_ID = '6a1b2c3d-2222-4aaa-8bbb-000000000002';
const HOST_ID = '22222222-2222-4222-8222-222222222222';
const AZURE = 'Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.';

type Fake = { prompts: { sessionId: string; turnId: string }[]; emit: (event: PiEvent) => void };

// `saved` is what the session cache holds at launch: per session, its state and turns.
async function openApp(page: Page, saved: Record<string, { state: SavedSessionState; turns: SavedTurn[] }> = {}) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(({ localId, remoteId, hostId, cache }) => {
    let listener: ((event: PiEvent) => void) | null = null;
    const fake: Fake = { prompts: [], emit: (event) => listener?.(event) };
    (window as unknown as { __fake: Fake }).__fake = fake;
    const entry = (id: string, title: string, extra = {}) => ({
      id, title, cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
      state: cache[id]?.state ?? 'idle', ...extra,
    });
    const host = { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, status: 'connected' };
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }] }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async (options: { sessionId: string; turnId: string }) => { fake.prompts.push({ sessionId: options.sessionId, turnId: options.turnId }); return { accepted: true }; },
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => [entry(localId, 'Local project'), entry(remoteId, 'Remote project', { hostId, updatedAt: '2026-01-01T00:00:00.000Z' })],
      loadSession: async (id: string) => ({ turns: cache[id]?.turns ?? [] }),
      // Opening a remote session reports its host as connected, as main does.
      openSession: async (_sessionId: string, id?: string) => {
        if (id) setTimeout(() => listener?.({ type: 'host', host } as PiEvent), 0);
        return { hostId: id ?? 'local' };
      },
      onEvent: (callback: (event: PiEvent) => void) => { listener = callback; return () => { listener = null; }; },
      hosts: {
        list: async () => [host], add: async () => host, remove: async () => ({ removed: true }), connect: async () => host, disconnect: async () => host,
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: [] }), setAutoReconnect: async () => host,
      },
    };
  }, { localId: LOCAL_ID, remoteId: REMOTE_ID, hostId: HOST_ID, cache: saved });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const selectSession = async (page: Page, title: string) => {
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: title }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
};
const conversation = (page: Page) => page.getByRole('log', { name: 'Conversation messages' });
const banner = (page: Page) => page.locator('.local-banner');

for (const [title, sessionId] of [['Local project', LOCAL_ID], ['Remote project', REMOTE_ID]] as const) {
  test(`a failed turn in the ${title.split(' ')[0].toLowerCase()} session shows Pi's error under the turn and in the banner`, async ({ page }) => {
    await openApp(page);
    await selectSession(page, title);
    const message = page.getByRole('combobox', { name: 'Message' });
    await message.fill('hello');
    await message.press('Enter');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.prompts.length)).toBe(1);
    const { turnId } = await page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.prompts[0]);
    await page.evaluate(({ id, turn, text }) => (window as unknown as { __fake: Fake }).__fake.emit({ type: 'settled', sessionId: id, turnId: turn, aborted: false, failed: true, errorMessage: text }),
      { id: sessionId, turn: turnId, text: AZURE });
    await expect(conversation(page)).toContainText('This response did not finish.');
    await expect(conversation(page).locator('.turn-error')).toHaveText(`Pi reported: ${AZURE}`);
    await expect(banner(page)).toHaveText(`Pi could not finish this response: ${AZURE}`);
    await expect(banner(page)).toHaveClass(/is-error/u);
  });
}

test('a failed turn without a message from Pi keeps the general notice', async ({ page }) => {
  await openApp(page);
  await selectSession(page, 'Local project');
  const message = page.getByRole('combobox', { name: 'Message' });
  await message.fill('hello');
  await message.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.prompts.length)).toBe(1);
  const { turnId } = await page.evaluate(() => (window as unknown as { __fake: Fake }).__fake.prompts[0]);
  await page.evaluate(({ id, turn }) => (window as unknown as { __fake: Fake }).__fake.emit({ type: 'settled', sessionId: id, turnId: turn, aborted: false, failed: true }), { id: LOCAL_ID, turn: turnId });
  await expect(conversation(page)).toContainText('This response did not finish.');
  await expect(conversation(page).locator('.turn-error')).toHaveCount(0);
  await expect(banner(page)).toHaveText('Pi could not finish this response. Queued messages are paused.');
});

test('after a relaunch, failed turns from the cache show Pi\'s error, locally and for a remote host', async ({ page }) => {
  const turn = (id: string, extra: Partial<SavedTurn>): SavedTurn => ({
    id, prompt: 'hello', modelId: 'test/test-model', modelName: 'Test Model', effort: 'medium', text: '', activity: 'Working…', status: 'error',
    startedAt: '2026-01-02T00:00:00.000Z', settledAt: '2026-01-02T00:00:01.000Z', ...extra,
  });
  await openApp(page, {
    [LOCAL_ID]: { state: 'failed', turns: [turn('turn-local', { errorMessage: AZURE })] },
    [REMOTE_ID]: { state: 'failed', turns: [turn('turn-old', { status: 'done', text: 'Earlier reply' }), turn('turn-remote', { errorMessage: 'Remote provider said no.' })] },
  });
  await selectSession(page, 'Local project');
  await expect(conversation(page).locator('.turn-error')).toHaveText(`Pi reported: ${AZURE}`);
  await expect(banner(page)).toHaveText(`Pi could not finish this response: ${AZURE}`);

  await selectSession(page, 'Remote project');
  await expect(conversation(page).locator('.turn-error')).toHaveText('Pi reported: Remote provider said no.');
  await expect(banner(page)).toHaveText('Pi could not finish this response: Remote provider said no.');
});
