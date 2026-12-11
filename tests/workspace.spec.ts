import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const message = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });
const folderTrigger = (page: Page) => page.getByRole('button', { name: /^Allowed folders, primary/ });
const folderInput = (page: Page) => page.getByRole('textbox', { name: 'Folder path' });
const selected = (page: Page) => page.locator('.session-row[aria-current=page]');

async function assertLayout(page: Page) {
  const sizes = await page.evaluate(() => {
    const composer = document.querySelector('.composer')!.getBoundingClientRect();
    const conversation = document.querySelector('.conversation')?.getBoundingClientRect();
    return {
      scroll: document.documentElement.scrollWidth,
      viewport: innerWidth,
      bottom: composer.bottom,
      height: innerHeight,
      alignment: conversation ? [Math.abs(composer.left - conversation.left), Math.abs(composer.right - conversation.right)] : [0, 0],
    };
  });
  expect(sizes.scroll).toBe(sizes.viewport);
  expect(sizes.bottom).toBeLessThan(sizes.height);
  for (const difference of sizes.alignment) expect(difference).toBeLessThanOrEqual(1);
  await expect(page.getByRole('button', { name: /New Session/ })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 });
}

for (const [width, height] of [[1280, 800], [850, 560]]) {
  test(`review both session states at ${width} × ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Release checklist' })).toBeVisible();
    await expect(page.getByText('Reviewed release notes and preview scope')).toBeInViewport({ ratio: 1 });
    await expect(page.getByText('The preview is ready for a design pass.', { exact: false })).toBeInViewport({ ratio: 1 });
    await assertLayout(page);
    await page.screenshot({ path: `review/remote-${width}x${height}.png` });

    const newSession = page.getByRole('button', { name: /New Session/ });
    await newSession.focus();
    await page.keyboard.press('Enter');
    await expect(message(page)).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Start a conversation' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Machine' })).toHaveValue('local');
    await assertLayout(page);
    await page.screenshot({ path: `review/local-${width}x${height}.png`, caret: 'hide' });
  });
}

test('sidebar resizes with pointer and keyboard; long paths, keyboard focus and composer fit at minimum size', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await page.goto('/');
  const divider = page.getByRole('separator', { name: 'Sidebar width' });
  const bounds = (await divider.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2, 300);
  await page.mouse.down();
  await page.mouse.move(300, 300, { steps: 4 });
  await page.mouse.up();
  await expect(divider).toHaveAttribute('aria-valuenow', '300');
  await divider.focus();
  await page.keyboard.press('ArrowRight');
  await expect(divider).toHaveAttribute('aria-valuenow', '316');
  await page.keyboard.press('End');
  await expect(divider).toHaveAttribute('aria-valuenow', '330');
  await assertLayout(page);
  await page.keyboard.press('Control+n');
  await folderTrigger(page).focus();
  await page.keyboard.press('Enter');
  const longPath = `/Users/dev/${'extra-long-directory-name/'.repeat(5)}relay`;
  await folderInput(page).fill(longPath);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toContainText(longPath);
  await page.keyboard.press('Escape');
  await expect(folderTrigger(page)).toBeFocused();
  await expect(page.locator('.full-path-tip')).toBeVisible();
  await expect(page.locator('.full-path-tip')).toHaveText(longPath);
  const folderRow = page.locator('.folder-row').filter({ has: page.locator('.path-full', { hasText: longPath }) });
  await folderRow.focus();
  await expect(folderRow.locator('.path-full')).toBeVisible();
  await message(page).focus();
  await page.keyboard.type('First line');
  await page.keyboard.press('Meta+Enter');
  await page.keyboard.type('Second line');
  await expect(message(page)).toHaveValue('First line\nSecond line');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('combobox', { name: 'Model' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('combobox', { name: 'Effort' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Send' })).toBeFocused();
  await assertLayout(page);
});

test('keyboard targeting, sending, reply routing, folder promotion and fallback', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await page.goto('/');
  await page.clock.install();
  await page.keyboard.press('Control+n');
  const machine = page.getByRole('combobox', { name: 'Machine' });
  await message(page).fill('  \n  ');
  await page.keyboard.press('Enter');
  await expect(machine).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await message(page).fill('Send to the build machine');
  await folderTrigger(page).focus();
  await page.keyboard.press('Enter');
  await expect(folderInput(page)).toBeFocused();
  await folderInput(page).fill('/local/relay');
  await page.keyboard.press('Enter');
  await folderInput(page).fill('/unfinished');
  await page.keyboard.press('Escape');
  await expect(folderTrigger(page)).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(machine).toBeFocused();
  await page.keyboard.press('b');
  await expect(machine).toHaveValue('build');
  await expect(message(page)).toHaveValue('Send to the build machine');
  await folderTrigger(page).focus();
  await page.keyboard.press('Enter');
  await expect(folderInput(page)).toHaveValue('');
  await expect(page.getByRole('dialog')).not.toContainText('/local/relay');
  for (const path of ['/srv/work/railyard', '/var/other/railyard']) {
    await folderInput(page).fill(path);
    await page.keyboard.press('Enter');
  }
  await expect(page.locator('.session-row').filter({ hasText: 'New session' })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await message(page).focus();
  await page.keyboard.press('Enter');
  await expect(machine).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Permission' })).toBeDisabled();
  await expect(page.getByText('Preparing a mock response…')).toBeVisible();
  await page.getByRole('combobox', { name: 'Model' }).selectOption('Railyard Pro');
  await page.getByRole('combobox', { name: 'Effort' }).selectOption('Deep');
  await message(page).fill('Draft saved during reply');
  await page.getByRole('button', { name: 'Release checklist' }).focus();
  await page.keyboard.press('Enter');
  await message(page).fill('Remote draft');
  await page.clock.fastForward(8000);
  await expect(page.getByText('Send to the build machine')).toHaveCount(0);
  await page.getByRole('button', { name: 'New session', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(message(page)).toHaveValue('Draft saved during reply');
  await expect(page.getByText('I received your message on Build Server:')).toBeVisible();
  await expect(page.getByText('Railyard Small · Balanced')).toBeVisible();
  await message(page).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Railyard Pro · Deep')).toBeVisible();
  await folderTrigger(page).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Remove /srv/work/railyard' }).focus();
  await page.keyboard.press('Enter');
  await expect(folderInput(page)).toBeFocused();
  await expect(folderTrigger(page)).toHaveAccessibleName('Allowed folders, primary /var/other/railyard');
  await expect(selected(page)).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: 'Remove /var/other/railyard' }).focus();
  await page.keyboard.press('Enter');
  await expect(folderTrigger(page)).toHaveAccessibleName('Allowed folders, primary ~/');
  await page.keyboard.press('Escape');
  await expect(selected(page)).toHaveText('New session');
  await expect(page.getByText('Railyard Pro · Deep')).toBeVisible();
  await page.getByRole('button', { name: 'Release checklist' }).focus();
  await page.keyboard.press('Enter');
  await expect(message(page)).toHaveValue('Remote draft');
});

test('Tab queues without Enter; queued prompts can steer, edit, reorder, and send one at a time', async ({ page }) => {
  await page.setViewportSize({ width: 850, height: 560 });
  await page.goto('/');
  await page.clock.install();
  await page.keyboard.press('Control+n');
  const composer = message(page);
  const conversation = page.getByRole('log');
  await composer.fill('Initial request');
  await page.keyboard.press('Enter');
  await expect(conversation.getByText('Preparing a mock response…')).toHaveCount(1);

  const queue = page.getByRole('list', { name: 'Queued messages' });
  const queued = queue.locator('.queued-prompt');
  const row = (prompt: string) => queue.getByRole('listitem').filter({ hasText: prompt });
  for (const prompt of ['First queued', 'Second queued', 'Promote me', 'Edit me']) {
    await composer.fill(prompt);
    await page.keyboard.press('Tab');
    await expect(composer).toHaveValue('');
    await expect(composer).toBeFocused();
  }
  await expect(page.getByText('4 messages queued')).toBeVisible();
  await expect(conversation.getByText('First queued')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('combobox', { name: 'Model' })).toBeFocused();
  await expect(row('First queued').getByRole('button', { name: 'Move up' })).toBeDisabled();
  await expect(row('Edit me').getByRole('button', { name: 'Move down' })).toBeDisabled();
  await row('First queued').getByRole('button', { name: 'Move down' }).click();
  await expect(queued).toHaveText(['Second queued', 'First queued', 'Promote me', 'Edit me']);
  const moveUp = row('Promote me').getByRole('button', { name: 'Move up' });
  await moveUp.focus();
  await page.keyboard.press('Enter');
  await expect(queued).toHaveText(['Second queued', 'Promote me', 'First queued', 'Edit me']);
  await expect(moveUp).toBeFocused();
  await composer.fill('Protect my draft');
  await expect(row('Edit me').getByRole('button', { name: 'Edit in composer' })).toBeDisabled();
  await composer.fill('');
  await row('Edit me').getByRole('button', { name: 'Edit in composer' }).click();
  await expect(composer).toHaveValue('Edit me');
  await expect(composer).toBeFocused();
  await expect(queued).toHaveText(['Second queued', 'Promote me', 'First queued']);
  await composer.fill('Edited follow-up');
  await page.keyboard.press('Tab');
  await row('Promote me').getByRole('button', { name: 'Steer now' }).click();
  await expect(queued).toHaveText(['Second queued', 'First queued', 'Edited follow-up']);
  await expect(conversation.getByText('Promote me', { exact: true })).toBeAttached();

  await composer.fill('Steering request');
  await page.keyboard.press('Enter');
  await expect(conversation.getByText('Steering request', { exact: true })).toBeVisible();
  await expect(conversation.getByText('Received · waiting for the current work to finish')).toHaveCount(2);
  await expect(conversation.getByText('Preparing a mock response…')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Steer', exact: true })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: 'review/queue-850x560.png', caret: 'hide' });

  await page.clock.fastForward(8000);
  await expect(conversation.getByText('“Initial request”', { exact: true })).toBeAttached();
  await expect(conversation.getByText('“Promote me”', { exact: true })).toHaveCount(0);
  await expect(queued).toHaveText(['Second queued', 'First queued', 'Edited follow-up']);
  await page.clock.fastForward(8000);
  await expect(conversation.getByText('“Promote me”', { exact: true })).toBeAttached();
  await page.clock.fastForward(8000);
  await expect(conversation.getByText('“Steering request”', { exact: true })).toBeAttached();
  await expect(queued).toHaveText(['First queued', 'Edited follow-up']);
  await expect(conversation.getByText('Second queued', { exact: true })).toBeAttached();
  await expect(conversation.getByText('First queued', { exact: true })).toHaveCount(0);
  await page.clock.fastForward(8000);
  await expect(conversation.getByText('“Second queued”', { exact: true })).toBeAttached();
  await expect(queued).toHaveText(['Edited follow-up']);
  await page.clock.fastForward(8000);
  await expect(conversation.getByText('“First queued”', { exact: true })).toBeAttached();
  await expect(queued).toHaveCount(0);
  await page.clock.fastForward(8000);
  await expect(conversation.getByText('“Edited follow-up”', { exact: true })).toBeAttached();
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeInViewport({ ratio: 1 });
});
