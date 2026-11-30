import { expect, test } from '@playwright/test';

test('create a key for dev, copy the Claude Code snippet, revoke it', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/keys');
  await page.getByRole('button', { name: 'Create API key' }).click();
  await page.getByLabel('Name').fill('e2e-bot');
  await page.getByRole('button', { name: 'Create key' }).click();
  await expect(page.getByLabel('API key secret')).toContainText('nrk_live_');
  const token = (await page.getByLabel('API key secret').textContent())!.trim();
  // The snippet carries the new key, and stays inside the dialog (it scrolls, it doesn't widen it).
  const pre = page.getByLabel('Claude Code configuration');
  await expect(pre).toContainText(`Bearer ${token}`);
  await expect(pre).not.toContainText('NEUROUTER_API_KEY');
  // measure after the dialog's open animation (it scales in)
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const dialog = (await page.getByRole('dialog').boundingBox())!;
  const box = (await pre.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(dialog.x + dialog.width);
  await page.getByRole('button', { name: 'Copy the Claude Code snippet' }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('claude mcp add');
  expect(copied).toContain(token);
  await page.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'Revoke e2e-bot' }).click();
  await page.getByRole('button', { name: 'Revoke key' }).click();
  await expect(page.getByRole('row', { name: /e2e-bot/ })).toContainText('Revoked');
});
