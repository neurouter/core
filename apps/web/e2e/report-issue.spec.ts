import { expect, test, type Locator, type Page } from '@playwright/test';

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const reportLink = (page: Page) => page.getByRole('link', { name: 'Report an issue' });
const settle = (page: Page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));

/** The link is bottom-right inside the viewport and (when given) clear of every other control. */
async function expectBottomRight(page: Page, others: Locator[] = []) {
  const vp = page.viewportSize()!;
  const box = (await reportLink(page).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
  expect(box.x).toBeGreaterThan(vp.width / 2);
  expect(box.y).toBeGreaterThan(vp.height / 2);
  for (const o of others) {
    const b = await o.boundingBox();
    if (b) expect(overlaps(box, b), `covers ${String(o)}`).toBe(false);
  }
}

for (const width of [1440, 390]) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: width > 400 ? 900 : 844 } });

    test('login page: bottom-right, opens a prefilled new issue in a new tab', async ({ page }) => {
      await page.goto('/auth/login');
      await expect(page.getByRole('button', { name: /sign in with acme sso/i })).toBeVisible();
      const link = reportLink(page);
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      const body = new URL((await link.getAttribute('href'))!).searchParams.get('body')!;
      expect(body).toContain('- Page: /auth/login\n');
      await expectBottomRight(page, [page.getByRole('button', { name: /sign in with acme sso/i })]);
    });

    test('signed-in page: the route template only (no slug, ids or query), focus ring visible', async ({ page }) => {
      await page.goto('/servers/srv_acme_orders/tools?q=secret-query');
      await expect(page.locator('h1').first()).toBeVisible();
      const href = (await reportLink(page).getAttribute('href'))!;
      const body = new URL(href).searchParams.get('body')!;
      expect(body).toMatch(/- Neurouter: \d+\.\d+\.\d+/);
      expect(body).toContain('- Page: /servers/:id/tools\n');
      for (const leak of ['srv_acme_orders', 'acme', 'secret-query']) expect(decodeURIComponent(href).toLowerCase()).not.toContain(leak);
      await expectBottomRight(page, [page.getByRole('button', { name: 'Toggle sidebar (Ctrl+B)' })]);
      await reportLink(page).focus();
      const ring = await reportLink(page).evaluate((el) => getComputedStyle(el).boxShadow);
      expect(ring).not.toBe('none');
    });

    test('hidden behind the mobile nav sheet', async ({ page }) => {
      await page.goto('/tasks');
      await expect(page.locator('h1').first()).toBeVisible();
      await expect(reportLink(page)).toBeVisible();
      await page.getByRole('button', { name: 'Toggle sidebar (Ctrl+B)' }).click();
      if (width >= 768) return; // desktop: the toggle collapses the sidebar in place
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(reportLink(page)).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(reportLink(page)).toBeVisible();
    });

    test('sits above sticky bottom action bars (overlay draft bar, import wizard footer)', async ({ page }) => {
      await page.goto('/servers/srv_acme_orders/tools');
      const bar = page.getByRole('region', { name: 'Unpublished overlay changes' });
      await expect(bar).toBeVisible();
      for (const end of [false, true]) {
        if (end) await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await page.waitForTimeout(100);
        await expectBottomRight(page, [bar.getByRole('link', { name: /Review/ }), bar.getByRole('button', { name: 'Discard' })]);
        expect((await reportLink(page).boundingBox())!.y + (await reportLink(page).boundingBox())!.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
      }
      await page.goto('/servers/new');
      const footer = page.locator('footer[data-bottom-bar]');
      await expect(footer).toBeVisible();
      await page.waitForTimeout(100);
      expect((await reportLink(page).boundingBox())!.y + (await reportLink(page).boundingBox())!.height).toBeLessThanOrEqual((await footer.boundingBox())!.y);
    });

    test('never covers the key-created dialog (secret copy, snippet copy, Done)', async ({ page }) => {
      await page.goto('/keys');
      await expect(reportLink(page)).toBeVisible();
      await page.getByRole('button', { name: 'Create API key' }).click();
      await page.getByLabel('Name').fill(`e2e-report-${width}`);
      await page.getByRole('button', { name: 'Create key' }).click();
      await expect(page.getByLabel('API key secret')).toContainText('nrk_live_');
      await settle(page);
      await expect(reportLink(page)).toBeHidden();
      const dialog = page.getByRole('dialog');
      for (const target of [dialog.getByRole('button', { name: 'Copy', exact: true }), page.getByRole('button', { name: 'Copy the Claude Code snippet' }), dialog.getByRole('button', { name: 'Done' })]) {
        await target.scrollIntoViewIfNeeded();
        const b = (await target.boundingBox())!;
        // the element at the button's centre is the button itself (nothing floats over it)
        const onTop = await target.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x!, y!)), [b.x + b.width / 2, b.y + b.height / 2]);
        expect(onTop, `${String(target)} is covered`).toBe(true);
      }
      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(reportLink(page)).toBeVisible();
    });
  });
}
