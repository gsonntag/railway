// Browser tests for the side panel and its tabs (T1). The page gets a minimal stand-in for the
// Electron bridge, so the real window (LocalApp) renders. Tab contents are placeholders for now.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

async function openApp(page: Page, size: { width: number; height: number } = { width: 1280, height: 800 }) {
  await page.setViewportSize(size);
  await page.addInitScript(() => {
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }] }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => ({ id: 'project-1', path: '/home/me/project' }),
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async () => ({ accepted: true }),
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => [],
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string, id?: string) => ({ hostId: id ?? 'local' }),
      onEvent: () => () => {},
    };
  });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
}

const sidePanel = (page: Page) => page.getByRole('region', { name: /^Side panel for / });
const tabs = (page: Page) => page.getByRole('tablist', { name: 'Panel tabs' }).getByRole('tab');
const header = (page: Page) => page.getByRole('group', { name: 'Side panel' });
const box = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;

test('toolbar buttons and shortcuts open, add and close tabs; the Diff tab is always first', async ({ page }) => {
  await openApp(page);
  await expect(sidePanel(page)).toHaveCount(0);

  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(tabs(page)).toHaveText(['Terminal 1']);
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeFocused();
  await expect(page.getByRole('tabpanel', { name: 'Terminal 1' })).toBeVisible();
  await expect(header(page).getByRole('button', { name: 'Terminal' })).toHaveAttribute('aria-pressed', 'true');

  // The Terminal button shows the open terminal; Ctrl+J always adds one.
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(tabs(page)).toHaveCount(1);
  await page.keyboard.press('Control+j');
  await expect(tabs(page)).toHaveText(['Terminal 1', 'Terminal 2']);
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveAttribute('aria-selected', 'true');

  // Diff goes first, and only once.
  await header(page).getByRole('button', { name: 'Diff' }).click();
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 1', 'Terminal 2']);
  await expect(page.getByRole('tab', { name: 'Diff' })).toHaveAttribute('aria-selected', 'true');
  await header(page).getByRole('button', { name: 'Diff' }).click();
  await expect(tabs(page)).toHaveCount(3);

  // + adds a terminal; numbering keeps counting.
  await sidePanel(page).getByRole('button', { name: 'New terminal' }).click();
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 1', 'Terminal 2', 'Terminal 3']);

  // Ctrl+\ hides and shows the panel with its tabs, from the composer too.
  await page.getByRole('combobox', { name: 'Message' }).focus();
  await page.keyboard.press('Control+\\');
  await expect(sidePanel(page)).toHaveCount(0);
  await page.keyboard.press('Control+\\');
  await expect(tabs(page)).toHaveCount(4);
  await expect(page.getByRole('tab', { name: 'Terminal 3' })).toBeFocused();

  // Close the Diff tab; reopening puts it first again.
  await sidePanel(page).getByRole('button', { name: 'Close Diff' }).click();
  await expect(tabs(page)).toHaveText(['Terminal 1', 'Terminal 2', 'Terminal 3']);
  await page.keyboard.press('Control+j');
  await header(page).getByRole('button', { name: 'Diff' }).click();
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 1', 'Terminal 2', 'Terminal 3', 'Terminal 4']);

  // Double-click renames a terminal tab; the Diff tab can't be renamed.
  await page.getByRole('tab', { name: 'Terminal 2' }).dblclick();
  const rename = sidePanel(page).getByRole('textbox', { name: 'Rename Terminal 2' });
  await rename.fill('Server logs');
  await rename.press('Enter');
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 1', 'Server logs', 'Terminal 3', 'Terminal 4']);
  await page.getByRole('tab', { name: 'Diff' }).dblclick();
  await expect(sidePanel(page).getByRole('textbox')).toHaveCount(0);

  // Closing every tab hides the panel; Ctrl+\ with no tabs shows the Diff tab.
  for (const name of ['Diff', 'Terminal 1', 'Server logs', 'Terminal 3', 'Terminal 4']) await sidePanel(page).getByRole('button', { name: `Close ${name}` }).click();
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Message' })).toBeFocused();
  await page.keyboard.press('Control+\\');
  await expect(tabs(page)).toHaveText(['Diff']);
});

test('each session has its own tabs', async ({ page }) => {
  await openApp(page);
  // The window has one draft (D), so the first session gets a message before New Session.
  await page.getByRole('button', { name: 'Choose project folder' }).click();
  await page.getByRole('combobox', { name: 'Message' }).fill('First session');
  await page.keyboard.press('Enter');
  const rows = page.getByRole('navigation', { name: 'Local sessions' }).locator('.session-row');
  await expect(rows).toHaveText(['First session']);
  await page.keyboard.press('Control+j');
  await page.keyboard.press('Control+j');
  await header(page).getByRole('button', { name: 'Diff' }).click();
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 1', 'Terminal 2']);

  await page.getByRole('button', { name: /New Session/u }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute('aria-current', 'page');
  await expect(sidePanel(page)).toHaveCount(0);
  await page.keyboard.press('Control+j');
  await expect(tabs(page)).toHaveText(['Terminal 1']);

  await rows.nth(1).click();
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 1', 'Terminal 2']);
  await expect(page.getByRole('tab', { name: 'Diff' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Terminal 2' }).click();
  await page.keyboard.press('Control+\\');
  await expect(sidePanel(page)).toHaveCount(0);

  await rows.first().click();
  await expect(tabs(page)).toHaveText(['Terminal 1']);
  await rows.nth(1).click();
  await expect(sidePanel(page)).toHaveCount(0);
  await page.keyboard.press('Control+\\');
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toHaveAttribute('aria-selected', 'true');
});

test('the panel resizes within the minimums by pointer and keyboard, and remembers its width after a relaunch', async ({ page }) => {
  await openApp(page);
  await header(page).getByRole('button', { name: 'Diff' }).click();
  const handle = page.getByRole('separator', { name: 'Side panel width' });
  const area = await box(page, '.chat-area');
  // 45% of the chat area by default.
  expect(Math.abs((await box(page, '.side-panel')).width - area.width * 0.45)).toBeLessThanOrEqual(1);
  await expect(handle).toHaveAttribute('aria-valuemin', '360');
  await expect(handle).toHaveAttribute('aria-valuemax', String(Math.floor(area.width - 420)));

  // Drag far left: the chat keeps 420px.
  const start = (await handle.boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + 200);
  await page.mouse.down();
  await page.mouse.move(100, start.y + 200, { steps: 4 });
  await page.mouse.up();
  expect(Math.round((await box(page, 'main.chat')).width)).toBe(420);
  // Drag far right: the panel keeps 360px.
  const wide = (await handle.boundingBox())!;
  await page.mouse.move(wide.x + wide.width / 2, wide.y + 200);
  await page.mouse.down();
  await page.mouse.move(1270, wide.y + 200, { steps: 4 });
  await page.mouse.up();
  expect(Math.round((await box(page, '.side-panel')).width)).toBe(360);

  // Keyboard: Left widens, Right narrows, Home and End go to the limits.
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', '392');
  await page.keyboard.press('ArrowRight');
  await expect(handle).toHaveAttribute('aria-valuenow', '376');
  await page.keyboard.press('End');
  await expect(handle).toHaveAttribute('aria-valuenow', String(Math.floor(area.width - 420)));
  await page.keyboard.press('Home');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  for (let index = 0; index < 5; index += 1) await page.keyboard.press('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', '440');

  // A relaunch keeps the width.
  await page.reload();
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await header(page).getByRole('button', { name: 'Terminal' }).click();
  await expect(page.getByRole('separator', { name: 'Side panel width' })).toHaveAttribute('aria-valuenow', '440');
  expect(Math.round((await box(page, '.side-panel')).width)).toBe(440);
  // A narrower window clamps it without forgetting it.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(page.getByRole('separator', { name: 'Side panel width' })).toHaveAttribute('aria-valuenow', String(1100 - 240 - 420));
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByRole('separator', { name: 'Side panel width' })).toHaveAttribute('aria-valuenow', '440');
});

test('at 850 × 560 the panel is a sheet over the chat that Esc closes; at 1280 × 800 it sits next to the chat', async ({ page }) => {
  await openApp(page, { width: 850, height: 560 });
  await header(page).getByRole('button', { name: 'Diff' }).click();
  await page.keyboard.press('Control+j');
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 1']);
  const area = await box(page, '.chat-area');
  const sheet = await box(page, '.side-panel');
  expect(sheet).toEqual(area);
  await expect(page.getByRole('separator', { name: 'Side panel width' })).toHaveCount(0);
  await expect(sidePanel(page).getByRole('button', { name: 'Close panel' })).toBeVisible();
  // The chat under the sheet can't be reached; the sidebar still can.
  expect(await page.locator('main.chat').evaluate((element) => (element as HTMLElement).inert)).toBe(true);
  await page.screenshot({ path: `review/side-panel-850x560-${process.platform}.png`, caret: 'hide' });

  await page.keyboard.press('Escape');
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Message' })).toBeFocused();
  // The close button closes it too.
  await page.keyboard.press('Control+\\');
  await sidePanel(page).getByRole('button', { name: 'Close panel' }).click();
  await expect(sidePanel(page)).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Message' }).fill('still here');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.keyboard.press('Control+\\');
  await expect(page.getByRole('separator', { name: 'Side panel width' })).toBeVisible();
  const chat = await box(page, 'main.chat');
  const docked = await box(page, '.side-panel');
  expect(chat.x + chat.width).toBeLessThanOrEqual(docked.x + 1);
  expect(chat.width).toBeGreaterThanOrEqual(420);
  // Esc does nothing to a docked panel.
  await page.keyboard.press('Escape');
  await expect(sidePanel(page)).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Message' })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: `review/side-panel-1280x800-${process.platform}.png`, caret: 'hide' });
});

test('keyboard only: tabs, + and close buttons work and have accessible names', async ({ page }) => {
  await openApp(page);
  // Reach the Terminal button from the folder button with Tab.
  await page.getByRole('button', { name: 'Choose project' }).first().focus();
  await page.keyboard.press('Tab');
  await expect(header(page).getByRole('button', { name: 'Terminal' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeFocused();

  // Tab moves: tab → its close button → + → close panel.
  await page.keyboard.press('Tab');
  await expect(sidePanel(page).getByRole('button', { name: 'Close Terminal 1' })).toBeFocused();
  await page.keyboard.press('Tab');
  const plus = sidePanel(page).getByRole('button', { name: 'New terminal' });
  await expect(plus).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toBeFocused();
  await page.keyboard.press('Control+\\');
  await page.keyboard.press('Control+\\');
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toBeFocused();
  await header(page).getByRole('button', { name: 'Diff' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: 'Diff' })).toBeFocused();

  // Arrow keys, Home and End move through the tabs and select them (roving tabindex).
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeFocused();
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'Terminal 1' })).toBeVisible();
  await page.keyboard.press('End');
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Diff' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(page.getByRole('tab', { name: 'Diff' })).toHaveAttribute('aria-selected', 'true');
  await expect(sidePanel(page).locator('[role="tab"][tabindex="0"]')).toHaveCount(1);

  // F2 renames; Escape cancels the rename without closing anything.
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeFocused();
  await page.keyboard.press('F2');
  const rename = sidePanel(page).getByRole('textbox', { name: 'Rename Terminal 1' });
  await expect(rename).toBeFocused();
  await page.keyboard.type('Build');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tab', { name: 'Terminal 1' })).toBeFocused();
  await page.keyboard.press('F2');
  await page.keyboard.type('Build');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: 'Build' })).toBeFocused();

  // Delete closes the focused tab; the close button works with Enter.
  await page.keyboard.press('Delete');
  await expect(tabs(page)).toHaveText(['Diff', 'Terminal 2']);
  await expect(page.getByRole('tab', { name: 'Terminal 2' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(sidePanel(page).getByRole('button', { name: 'Close Terminal 2' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(tabs(page)).toHaveText(['Diff']);
  await expect(page.getByRole('tab', { name: 'Diff' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(sidePanel(page)).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Message' })).toBeFocused();

  // The resize handle is in the tab order with a name.
  await page.keyboard.press('Control+\\');
  await expect(page.getByRole('tab', { name: 'Diff' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('separator', { name: 'Side panel width' })).toBeFocused();
});
