/** P1-16 (static headers editor) and P1b-04 (every auth type shown; Save never drops a credential it did not edit). */
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { UpstreamAuthOut } from '@/contract';
import { forcedSecretReason, headerRowsFrom, headerSecretName, planHeaders } from '@/features/environments/static-headers';
import { createDb } from '@/mocks/db';
import { renderRoute } from '@/test/render';

const devOf = (db: ReturnType<typeof createDb>) => db.servers.find((s) => s.seed.id === 'srv_acme_orders')!.envs.find((e) => e.slug === 'dev')!;

describe('static headers: planning', () => {
  it('sends secrets as references, refuses credentials, and keeps stored secrets unseen', () => {
    const rows = [
      ...headerRowsFrom({ 'X-Stored': 'secret:header_x_stored' }),
      { key: 'a', name: 'X-Api-Version', value: '2024-01-01', secret: false },
      { key: 'b', name: 'X-Api-Key', value: 'k', secret: false },
      { key: 'c', name: 'Authorization', value: 'Bearer abc', secret: false },
      { key: 'd', name: 'X-Trace', value: 'sk_live_51HqABCDEFGHIJKLMNOP', secret: false },
    ];
    expect(rows[0]).toMatchObject({ value: '', storedRef: 'secret:header_x_stored' });
    const plan = planHeaders(rows);
    expect(plan.headers).toEqual({ 'X-Stored': 'secret:header_x_stored', 'X-Api-Version': '2024-01-01', 'X-Api-Key': 'secret:header_x_api_key', 'X-Trace': 'secret:header_x_trace' });
    expect(plan.secrets).toEqual([
      { name: 'header_x_api_key', value: 'k' },
      { name: 'header_x_trace', value: 'sk_live_51HqABCDEFGHIJKLMNOP' },
    ]);
    expect(plan.problems.get('c')).toMatch(/Authentication/);
    expect(headerSecretName('X-Api-Key')).toBe('header_x_api_key');
    expect(forcedSecretReason({ name: 'X-Api-Version', value: '2024-01-01' })).toBeNull();
  });
});

describe('environment editor: static headers (P1-16)', () => {
  it('refuses Authorization with a pointer to Authentication, stores a key-like value as a secret, and never shows it again', async () => {
    const db = createDb({ speed: 0 });
    const authBefore = devOf(db).auth;
    const { user } = await renderRoute('/servers/srv_acme_orders/environments?env=dev', { db });
    const sheet = await screen.findByRole('dialog');
    const editor = within(sheet).getByRole('group', { name: 'Static headers' });

    await user.click(within(editor).getByRole('button', { name: 'Add a header' }));
    await user.type(within(editor).getByLabelText('Header 1 name'), 'Authorization');
    await user.type(within(editor).getByLabelText('Header 1 value'), 'Bearer abc');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    expect(await within(editor).findByRole('alert')).toHaveTextContent(/Authentication/);
    expect(devOf(db).headers).toEqual({});

    await user.clear(within(editor).getByLabelText('Header 1 name'));
    await user.type(within(editor).getByLabelText('Header 1 name'), 'X-Api-Key');
    await user.clear(within(editor).getByLabelText('Header 1 value'));
    await user.type(within(editor).getByLabelText('Header 1 value'), 'not-shown-again');
    // a credential-like name forces the secret: the value is masked and the checkbox cannot be cleared
    expect(within(editor).getByLabelText('Header 1 value')).toHaveAttribute('type', 'password');
    expect(within(editor).getByRole('checkbox', { name: /Store as a secret/ })).toBeDisabled();

    await user.click(within(editor).getByRole('button', { name: 'Add a header' }));
    await user.type(within(editor).getByLabelText('Header 2 name'), 'X-Api-Version');
    await user.type(within(editor).getByLabelText('Header 2 value'), '2024-01-01');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(devOf(db).headers).toEqual({ 'X-Api-Key': 'secret:header_x_api_key', 'X-Api-Version': '2024-01-01' }));
    expect(await within(editor).findByText('secret:header_x_api_key')).toBeInTheDocument();
    expect(within(sheet).queryByDisplayValue('not-shown-again')).toBeNull();
    // the auth was not touched, so it was not sent (and is unchanged)
    expect(devOf(db).auth).toBe(authBefore);
  });
});

describe('environment editor: auth types (P1b-04)', () => {
  it('shows Basic as Basic, with its username, and Save without edits keeps it', async () => {
    const db = createDb({ speed: 0 });
    const dev = devOf(db);
    dev.auth = { type: 'basic', username: 'AC_test', secretRef: 'secret:api_token', hasSecret: true, secretUpdatedAt: null };
    const { user } = await renderRoute('/servers/srv_acme_orders/environments?env=dev', { db });
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('radio', { name: 'Basic (username and password)' })).toBeChecked();
    expect(within(sheet).getByRole('radio', { name: 'None' })).not.toBeChecked();
    expect(within(sheet).getByLabelText('Username')).toHaveValue('AC_test');
    const rate = within(sheet).getByLabelText('Calls per minute (per key)');
    await user.clear(rate);
    await user.type(rate, '120');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(dev.limits.rateLimit.perMinute).toBe(120));
    expect(dev.auth).toMatchObject({ type: 'basic', username: 'AC_test', secretRef: 'secret:api_token' });
  });

  // an auth type the editor cannot edit (a service account): shown, and kept exactly as stored on Save. A type
  // unknown to the contract does not get this far: the response fails validation and the page shows an error.
  it('an auth type the form cannot edit is shown and kept as is on Save, never shown as None', async () => {
    const db = createDb({ speed: 0 });
    const dev = devOf(db);
    const stored: UpstreamAuthOut = { type: 'oauth_client_credentials', tokenUrl: 'https://auth.example.test/token', clientId: 'svc-client', clientSecretRef: 'secret:svc_client_secret', scopes: ['read'], hasSecret: true, secretUpdatedAt: null };
    dev.auth = stored;
    const { user } = await renderRoute('/servers/srv_acme_orders/environments?env=dev', { db });
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('radio', { name: 'Service account (OAuth client credentials)' })).toBeChecked();
    expect(within(sheet).getByRole('radio', { name: 'None' })).not.toBeChecked();
    expect(within(sheet).getByText(/Saving keeps it/)).toBeInTheDocument();
    const url = within(sheet).getByLabelText('Base URL');
    await user.clear(url);
    await user.type(url, 'https://api.example.test/v9');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(dev.baseUrl).toBe('https://api.example.test/v9'));
    expect(dev.auth).toBe(stored);
  });

  it('shows a query-parameter key as such and keeps it on Save', async () => {
    const db = createDb({ speed: 0 });
    const dev = devOf(db);
    const stored: UpstreamAuthOut = { type: 'query', paramName: 'api_key', secretRef: 'env:QUERY_KEY', hasSecret: true, secretUpdatedAt: null };
    dev.auth = stored;
    dev.updatedAt = '2020-01-01T00:00:00.000Z';
    const { user } = await renderRoute('/servers/srv_acme_orders/environments?env=dev', { db });
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('radio', { name: 'API key in a query parameter' })).toBeChecked();
    expect(within(sheet).getByLabelText('Query parameter')).toHaveValue('api_key');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(dev.updatedAt).not.toBe('2020-01-01T00:00:00.000Z'));
    expect(dev.auth).toBe(stored);
  });

  it('can switch an environment to Basic', async () => {
    const db = createDb({ speed: 0 });
    const dev = devOf(db);
    const { user } = await renderRoute('/servers/srv_acme_orders/environments?env=dev', { db });
    const sheet = await screen.findByRole('dialog');
    await user.click(within(sheet).getByRole('radio', { name: 'Basic (username and password)' }));
    await user.type(within(sheet).getByLabelText('Username'), 'svc-user');
    const ref = within(sheet).getByLabelText('Password reference');
    await user.clear(ref);
    await user.type(ref, 'env:SVC_PASSWORD');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(dev.auth).toMatchObject({ type: 'basic', username: 'svc-user', secretRef: 'env:SVC_PASSWORD' }));
  });
});

describe('import wizard: Basic auth (P1b-04)', () => {
  it('creates the environment with Basic auth', async () => {
    const { toEnvironmentCreate } = await import('@/routes/_app/servers/new');
    const [env] = toEnvironmentCreate({ add: true, slug: 'live', kind: 'dev', baseUrl: 'https://api.example.test', authType: 'basic', headerName: 'X-Api-Key', username: ' AC_test ', secretRef: 'env:API_TOKEN' });
    expect(env!.auth).toEqual({ type: 'basic', username: 'AC_test', secretRef: 'env:API_TOKEN' });
  });
});

describe('import wizard: the credential type from the spec (P1b-14)', () => {
  it('an OpenAPI hint prefills Basic, bearer or the apiKey header; the environment stays opt-in', async () => {
    const { envDraftFromHint } = await import('@/routes/_app/servers/new');
    const hint = (auth: { type: 'header' | 'bearer' | 'basic' | 'query'; headerName: string } | null) => ({ source: 'openapi_servers' as const, baseUrl: 'https://api.example.test', endpointPath: null, auth: auth && { ...auth, secretRef: null } });
    expect(envDraftFromHint(hint({ type: 'basic', headerName: 'Authorization' }))).toMatchObject({ add: false, baseUrl: 'https://api.example.test', authType: 'basic', secretRef: '' });
    expect(envDraftFromHint(hint({ type: 'bearer', headerName: 'Authorization' }))).toMatchObject({ add: false, authType: 'bearer' });
    expect(envDraftFromHint(hint({ type: 'header', headerName: 'X-Key' }))).toMatchObject({ add: false, authType: 'header', headerName: 'X-Key' });
    expect(envDraftFromHint(hint({ type: 'query', headerName: 'api_key' }))).toMatchObject({ add: false, authType: 'header', headerName: 'X-Api-Key' });
    expect(envDraftFromHint(hint(null))).toMatchObject({ add: false, authType: 'header' });
  });
});
