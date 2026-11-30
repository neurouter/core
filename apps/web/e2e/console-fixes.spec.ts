import { expect, test, type Page } from '@playwright/test';

/** Console fixes from the 0.5.0 staging bug hunt (mock backend; its state lives in the page, so flows stay in-app). */

async function signInAs(page: Page, email: string) {
  await page.goto(`/auth/login?token=${encodeURIComponent(`as:${email}`)}`);
  await expect(page).toHaveURL(/\/$/);
}

test('a spec that does not compile: "Compile failed", Parse failed, later stages not run, the error listed', async ({ page }) => {
  await page.goto('/servers/new?tab=paste');
  await page.getByLabel('Spec').fill('openapi: 3.0.0\ninfo: [unclosed\n  title: x\npaths: {');
  await page.getByRole('button', { name: 'Compile', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Compile failed' })).toBeVisible();
  const stages = page.getByRole('list', { name: 'Compile stages' });
  await expect(stages.getByText('Parse: failed')).toBeAttached();
  await expect(stages.getByText('Validate: not run')).toBeAttached();
  await expect(page.getByText('Diagnostics (1 error, 0 warnings)')).toBeVisible();
  await expect(page.getByText(/not valid JSON or YAML/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next: Tools' })).toBeDisabled();
});

test('a spec URL that answers 404 says so', async ({ page }) => {
  await page.goto('/servers/new?tab=url');
  await page.getByLabel('Spec URL').fill('https://specs.example.test/does-not-exist.json');
  await page.getByRole('button', { name: 'Fetch and compile' }).click();
  await expect(page.getByText(/The spec URL answered 404/)).toBeVisible();
  await expect(page.getByText(/did not respond/)).toHaveCount(0);
});

test('compile step: a too-long name blocks Next with an error and the typed slug is kept and saved', async ({ page }) => {
  await page.goto('/servers/new');
  await page.getByRole('button', { name: /Try the sample/ }).click();
  await expect(page.getByRole('heading', { name: 'Compiled' })).toBeVisible();
  await expect(page.getByText('Diagnostics (0 errors, 2 warnings, 1 info)')).toBeVisible();
  await page.getByLabel('Server name').fill('x'.repeat(120));
  await page.getByLabel('Slug').fill('my-chosen-slug');
  await page.getByRole('button', { name: 'Next: Tools' }).click();
  await expect(page.getByText('Use at most 100 characters (this one has 120).')).toBeVisible();
  await expect(page).toHaveURL(/step=compile/);
  await expect(page.getByLabel('Slug')).toHaveValue('my-chosen-slug');
  await page.getByLabel('Server name').fill('My API');
  await page.getByRole('button', { name: 'Next: Tools' }).click();
  await expect(page).toHaveURL(/step=tools/);
  await page.getByRole('button', { name: 'Next: Environment' }).click();
  await page.getByRole('button', { name: 'Skip for now' }).last().click();
  await page.getByRole('button', { name: 'Finish' }).click();
  // the search flag is a plain ?connect=1, not a JSON string
  await expect(page).toHaveURL(/\/servers\/srv_[^?]+\?connect=1$/);
  const connect = page.getByRole('dialog', { name: 'Connect a client' });
  await expect(connect.getByText(/\/mcp\/my-chosen-slug\//).first()).toBeVisible();
});

test('tools step: restoring the original name clears "already used" and re-enables Next', async ({ page }) => {
  await page.goto('/servers/new');
  await page.getByRole('button', { name: /Try the sample/ }).click();
  await page.getByRole('button', { name: 'Next: Tools' }).click();
  const field = page.getByRole('textbox', { name: /Tool name for/ }).first();
  const original = await field.inputValue();
  const other = await page.getByRole('textbox', { name: /Tool name for/ }).nth(1).inputValue();
  await field.fill(other);
  await expect(page.getByText(`${other} is already used by another tool`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next: Environment' })).toBeDisabled();
  await field.fill(original); // one input event, like a paste
  await field.blur();
  await expect(page.getByText(`${other} is already used by another tool`)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Next: Environment' })).toBeEnabled();
});

test('a server with only the mock environment: Overview connects to mock (no endless skeleton)', async ({ page }) => {
  await page.goto('/servers/new?tab=paste');
  await page.getByLabel('Spec').fill('openapi: 3.1.0\ninfo:\n  title: Pets\npaths:\n  /pets:\n    get:\n      operationId: listPets\n');
  await page.getByRole('button', { name: 'Compile', exact: true }).click();
  await page.getByRole('button', { name: 'Next: Tools' }).click();
  await page.getByRole('button', { name: 'Next: Environment' }).click();
  await page.getByRole('button', { name: 'Skip for now' }).last().click();
  await page.getByRole('button', { name: 'Finish' }).click();
  await page.getByRole('dialog', { name: 'Connect a client' }).getByRole('button', { name: 'Close' }).click();
  const card = page.locator('#connect');
  await expect(card.getByText('MCP endpoint (mock)')).toBeVisible();
  await expect(card.locator('[data-slot=skeleton]')).toHaveCount(0);
});

test('GraphQL tools show their operation, never "POST null"', async ({ page }) => {
  await page.goto('/servers/srv_lumen/tools');
  await expect(page.getByText('query stockLevel').first()).toBeVisible();
  await expect(page.getByText('POST null')).toHaveCount(0);
});

test('"What agents will see" lists the tools of tools/list, not a fixed ops list', async ({ page }) => {
  await page.goto('/connect?server=srv_acme_orders');
  const panel = page.locator('section', { has: page.getByRole('heading', { name: 'What agents will see' }) });
  await expect(panel.getByText(/31 API tools/)).toBeVisible();
  await expect(panel.locator('code', { hasText: /^run_script$/ })).toBeVisible();
  await expect(panel.getByText(/Ops tools on/)).toHaveCount(0);
});

test('a malformed id renders the not-found state without Retry, after one request', async ({ page }) => {
  let calls = 0;
  page.on('request', (r) => {
    if (r.url().includes('/api/servers/01a2aaaa')) calls++;
  });
  await page.goto('/servers/01a2aaaa-0000-7000-8000-000000000000');
  await expect(page.getByText('Server not found')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Go to the overview' })).toBeVisible();
  expect(calls).toBe(1);
});

test('audit rows open the detail drawer from the keyboard', async ({ page }) => {
  await page.goto('/audit');
  const open = page.getByRole('button', { name: /^Details: / }).first();
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).toHaveURL(/event=/);
});

test('the command palette gives focus back to its trigger on Esc', async ({ page }) => {
  await page.goto('/');
  const trigger = page.getByRole('button', { name: 'Search tools, tasks and pages' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('combobox', { name: 'Search tools, tasks and pages' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('"Console link" accepts the whole link, not only its token', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /User menu/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/logged-out/);
  await page.goto('/auth/login?returnTo=%2Ftasks');
  await page.getByLabel('Console link').fill(`https://console.example.test/auth/link#t=${encodeURIComponent('as:priya.raman@acme.test')}`);
  await page.getByRole('button', { name: 'Sign in with the link' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole('button', { name: /User menu: Priya/ })).toBeVisible();
});

test('a viewer: triage shows why it is disabled; the issue page has no literal "null" evidence', async ({ page }) => {
  await signInAs(page, 'priya.raman@acme.test');
  await page.goto('/inbox?tab=issues');
  await page.locator('a[href*="/inbox/issues/"]').first().click();
  await expect(page.getByLabel('Status')).toBeDisabled();
  await expect(page.getByText('Viewer role: ask an admin').first()).toBeVisible();
  await expect(page.getByText(/^null$/)).toHaveCount(0);
});

test('Overview has a Docs link', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: /Docs/ }).first()).toHaveAttribute('href', 'https://neurouter.com/docs');
});

test('environment editor: Test connection tests the unsaved base URL', async ({ page }) => {
  await page.goto('/servers/srv_acme_orders/environments?env=dev');
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Base URL').fill('https://nonexistent-host.invalid');
  await sheet.getByRole('button', { name: 'Test connection' }).click();
  await expect(sheet.getByText(/nonexistent-host\.invalid did not respond/)).toBeVisible();
  await expect(sheet.getByText(/unsaved URL/)).toBeVisible();
});
