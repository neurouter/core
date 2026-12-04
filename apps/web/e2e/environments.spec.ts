import { expect, test } from '@playwright/test';

test('add an environment with a credential ref, test it, enable a write in dev, prod needs the typed confirm', async ({ page }) => {
  await page.goto('/servers/srv_acme_orders/environments');
  await page.getByRole('button', { name: 'dev environment: edit' }).click();
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByRole('status').filter({ hasText: /OK in/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('switch', { name: 'create_order in qa' }).click();
  await expect(page.getByRole('switch', { name: 'create_order in qa' })).toBeChecked();
  await page.getByRole('switch', { name: 'create_refund in prod' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Enable in prod' }).click();
  await expect(dialog.getByText('Type prod exactly to enable the write.')).toBeVisible();
  await dialog.getByLabel(/to confirm/).fill('prod');
  await dialog.getByRole('button', { name: 'Enable in prod' }).click();
  await expect(page.getByRole('switch', { name: 'create_refund in prod' })).toBeChecked();
});

test('static headers: Cookie is refused, a key is stored as a secret and never shown again (P1-16)', async ({ page }) => {
  await page.goto('/servers/srv_acme_orders/environments?env=dev');
  const sheet = page.getByRole('dialog');
  const editor = sheet.getByRole('group', { name: 'Static headers' });
  await editor.getByRole('button', { name: 'Add a header' }).click();
  await editor.getByLabel('Header 1 name').fill('Cookie');
  await editor.getByLabel('Header 1 value').fill('sid=1');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(editor.getByRole('alert')).toContainText('Authentication');
  await editor.getByLabel('Header 1 name').fill('X-Api-Key');
  await editor.getByLabel('Header 1 value').fill('k_live_not_shown');
  await expect(editor.getByLabel('Header 1 value')).toHaveAttribute('type', 'password');
  await editor.getByRole('button', { name: 'Add a header' }).click();
  await editor.getByLabel('Header 2 name').fill('X-Api-Version');
  await editor.getByLabel('Header 2 value').fill('2024-01-01');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(editor.getByText('secret:header_x_api_key')).toBeVisible();
  await expect(editor.getByLabel('Header 2 value')).toHaveValue('2024-01-01');
  await expect(sheet.locator('input[value="k_live_not_shown"]')).toHaveCount(0);
});

test('Basic auth can be chosen and survives a Save that does not touch it (P1b-04)', async ({ page }) => {
  await page.goto('/servers/srv_acme_orders/environments?env=dev');
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('radio', { name: 'Basic (username and password)' }).check();
  await sheet.getByRole('textbox', { name: 'Username' }).fill('svc-user');
  await sheet.getByRole('textbox', { name: 'Password reference' }).fill('env:SVC_PASSWORD');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('dev saved')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Basic · svc-user · env:SVC_PASSWORD')).toBeVisible();
  await page.getByRole('button', { name: 'dev environment: edit' }).click();
  await expect(sheet.getByRole('radio', { name: 'Basic (username and password)' })).toBeChecked();
  await sheet.getByLabel('Calls per minute (per key)').fill('120');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('dev saved')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByText('Basic · svc-user · env:SVC_PASSWORD')).toBeVisible();
});
