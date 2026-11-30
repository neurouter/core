import { expect, test, type Page } from '@playwright/test';

const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

for (const url of ['/', '/servers/srv_acme_orders', '/tasks', '/inbox', '/evals/runs/run_14', '/servers/srv_acme_orders/overlay', '/connect', '/settings', '/audit']) {
  test(`390px read flow ${url}: no horizontal page scroll`, async ({ page }) => {
    await page.goto(url);
    await expect(page.locator('h1').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    await noSideScroll(page);
  });
}

test('the sidebar is a sheet on phones and closes after navigation', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Toggle sidebar (Ctrl+B)' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'Inbox' }).click();
  await expect(page).toHaveURL(/\/inbox/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('390px: a server with a long name fits on Overview and in the /connect server select', async ({ page }) => {
  const name = 'Pet store with a rather long name for a phone screen';
  await page.goto('/servers/new?tab=paste');
  await page.getByLabel('Spec').fill(`openapi: 3.1.0\ninfo:\n  title: ${name}\npaths:\n  /pets:\n    get:\n      operationId: listPets\n`);
  await page.getByRole('button', { name: 'Compile', exact: true }).click();
  await page.getByRole('button', { name: 'Next: Tools' }).click();
  await page.getByRole('button', { name: 'Next: Environment' }).click();
  await page.getByRole('button', { name: 'Skip for now' }).last().click();
  await page.getByRole('button', { name: 'Finish' }).click();
  await page.getByRole('dialog', { name: 'Connect a client' }).getByRole('link', { name: 'More options and API keys' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Connect a client' })).toBeVisible();
  await noSideScroll(page);
  await page.getByRole('button', { name: 'Toggle sidebar (Ctrl+B)' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'Overview' }).click();
  await expect(page.getByText(name).first()).toBeVisible();
  await noSideScroll(page);
});

test('390px: tapping a disabled action shows why (viewer)', async ({ page }) => {
  await page.goto(`/auth/login?token=${encodeURIComponent('as:priya.raman@acme.test')}`);
  await expect(page).toHaveURL(/\/$/);
  await page.getByLabel('Viewer role: ask an admin').first().tap();
  await expect(page.locator('[data-slot=tooltip-content]')).toContainText('Viewer role: ask an admin');
});

test('390px: the snippet copy button does not cover the snippet', async ({ page }) => {
  await page.goto('/connect');
  const pre = page.getByLabel('Claude Code configuration');
  await expect(pre).toBeVisible();
  const btn = (await page.getByRole('button', { name: 'Copy the Claude Code snippet' }).boundingBox())!;
  const box = (await pre.boundingBox())!;
  expect(btn.y + btn.height).toBeLessThanOrEqual(box.y);
});
