/**
 * Hosted deployments (0.5.3): the console follows the organization's plan (code mode, resource limits), says what
 * settings apply to, and offers a way forward to a signed-in user without an organization.
 */
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { PlanEntitlements, Settings } from '@/contract';
import { createDb } from '@/mocks/db';
import { contractFixtures, meFixture } from '@/mocks/fixtures';
import { ApiError } from '@/lib/api-client';
import { renderRoute } from '@/test/render';

const FREE: PlanEntitlements = { plan: 'Free', codeMode: { available: false }, limits: { server: { used: 1, limit: 1 }, api_key: { used: 1, limit: 10 } }, upgradeUrl: null };

describe('not a member of any organization', () => {
  it('links to the sign-up page when the deployment has one', async () => {
    await renderRoute('/', { me: meFixture('viewer', { noTenant: true }), fixtures: { 'auth.config': { oidc: { enabled: false, displayName: 'SSO' }, localLink: false, demoReadOnly: false, orgName: 'Neurouter', signupUrl: '/signup' } } });
    const link = await screen.findByRole('link', { name: /create a workspace/i });
    expect(link).toHaveAttribute('href', '/signup');
    expect(screen.getByRole('button', { name: /sign out/i })).toBeInTheDocument();
  });

  it('offers no sign-up link without one', async () => {
    await renderRoute('/', { me: meFixture('viewer', { noTenant: true }) });
    expect(await screen.findByText('You are not a member of any organization')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /create a workspace/i })).not.toBeInTheDocument();
  });
});

describe('a plan without code mode', () => {
  it('new keys do not get the code scope, and the dialog says why', async () => {
    await renderRoute('/keys?create=1', { me: meFixture('owner', { features: { codeMode: false } }), fixtures: { 'me.entitlements': FREE } });
    const dialog = await screen.findByRole('dialog', { name: 'Create an API key' });
    const code = within(dialog).getByRole('checkbox', { name: /code mode/i });
    expect(code).not.toBeChecked();
    expect(code).toHaveAttribute('aria-disabled', 'true');
    expect(await within(dialog).findByText(/not available on the Free plan/)).toBeInTheDocument();
  });

  it('keys keep the code scope by default when the organization has code mode', async () => {
    await renderRoute('/keys?create=1', { me: meFixture('owner') });
    const dialog = await screen.findByRole('dialog', { name: 'Create an API key' });
    expect(within(dialog).getByRole('checkbox', { name: /code mode/i })).toBeChecked();
  });

  it('Settings › Code mode shows it as not available on the plan instead of a switch', async () => {
    const db = createDb({ speed: 0 });
    const base = (contractFixtures(db)['settings.get'] as () => Settings)();
    await renderRoute('/settings?tab=code-mode', { db, fixtures: { 'settings.get': { ...base, codeMode: { ...base.codeMode, available: false }, scope: { kind: 'organization', instanceConfig: false } }, 'me.entitlements': FREE } });
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(await screen.findByText(/not part of the Free plan/)).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });
});

describe('settings scope wording', () => {
  const orgSettings = (instanceConfig: boolean) => {
    const db = createDb({ speed: 0 });
    const base = (contractFixtures(db)['settings.get'] as () => Settings)();
    return { db, fixtures: { 'settings.get': { ...base, scope: { kind: 'organization' as const, instanceConfig } } } };
  };

  it('an organization of a multi-tenant deployment: its own settings, no instance-wide wording, no neurouter.yaml tab', async () => {
    await renderRoute('/settings', orgSettings(false));
    expect(await screen.findByText(/They apply to this organization only\./)).toBeInTheDocument();
    expect(screen.queryByText(/Instance-wide settings/)).not.toBeInTheDocument();
    expect(screen.getByText('Organization name')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Config' })).not.toBeInTheDocument();
  });

  it('kill switches stop things in this organization', async () => {
    await renderRoute('/settings?tab=kill-switches', orgSettings(false));
    const kind = await screen.findByLabelText('Stop');
    expect(within(kind).getByRole('option', { name: 'Code mode, in this organization' })).toBeInTheDocument();
    expect(within(kind).queryByRole('option', { name: /everywhere/ })).not.toBeInTheDocument();
  });

  it('the operator organization keeps neurouter.yaml', async () => {
    await renderRoute('/settings', orgSettings(true));
    expect(await screen.findByText(/Fields set in neurouter.yaml are read-only here\./)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Config' })).toBeInTheDocument();
  });

  it('a single-organization install keeps the instance wording', async () => {
    await renderRoute('/settings');
    expect(await screen.findByText(/Instance-wide settings/)).toBeInTheDocument();
    expect(screen.getByText('Instance name')).toBeInTheDocument();
  });
});

describe('plan limits', () => {
  it('the import wizard says the server limit is reached before step 1', async () => {
    await renderRoute('/servers/new', { fixtures: { 'me.entitlements': FREE } });
    expect(await screen.findByText('Plan limit reached')).toBeInTheDocument();
    expect(screen.getByText(/The Free plan includes 1 server, and this organization has 1\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try the sample/i })).toBeDisabled();
  });

  it('the wizard starts normally under the limit', async () => {
    await renderRoute('/servers/new', { fixtures: { 'me.entitlements': { ...FREE, limits: { server: { used: 0, limit: 1 } } } } });
    expect(await screen.findByRole('button', { name: /try the sample/i })).toBeEnabled();
    expect(screen.queryByText('Plan limit reached')).not.toBeInTheDocument();
  });

  it('a 403 plan_limit is recognised, with its upgrade link (http(s) or same-origin only)', () => {
    const e = new ApiError({ status: 403, code: 'forbidden', title: 'Forbidden', detail: 'Your plan allows 1 server.', extensions: { reason: 'plan_limit', upgradeUrl: 'https://example.test/pricing' } });
    expect(e.isPlanLimit).toBe(true);
    expect(e.upgradeUrl).toBe('https://example.test/pricing');
    expect(new ApiError({ status: 403, code: 'forbidden', title: 'Forbidden', extensions: { reason: 'plan_limit', upgradeUrl: 'javascript:alert(1)' } }).upgradeUrl).toBeUndefined();
    expect(new ApiError({ status: 403, code: 'forbidden', title: 'Forbidden', extensions: { reason: 'capability' } }).isPlanLimit).toBe(false);
  });
});
