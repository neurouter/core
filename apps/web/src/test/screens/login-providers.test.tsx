/** Login page: one button per enabled sign-in provider (0.5.2), and the 0.5.1 single-OIDC fallback. */
import { screen } from '@testing-library/react';
import { HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthConfig } from '@/contract';
import { browserNavigation } from '@/lib/navigation';
import { LOGIN_ERRORS, signInProviders } from '@/routes/auth/login';
import { renderRoute } from '@/test/render';

const base: AuthConfig = { oidc: { enabled: false, displayName: 'Single sign-on' }, localLink: false, demoReadOnly: false, orgName: 'Acme' };

describe('sign-in providers on the login page', () => {
  afterEach(() => vi.restoreAllMocks());

  it('falls back to the OIDC_* button for a server without `providers`', () => {
    expect(signInProviders({ ...base, oidc: { enabled: true, displayName: 'Acme SSO' } })).toEqual([{ id: 'oidc', displayName: 'Acme SSO', startUrl: '/api/auth/oidc/start' }]);
    expect(signInProviders(base)).toEqual([]);
    expect(signInProviders(undefined)).toEqual([]);
  });

  it('renders one button per provider; each navigates to its start URL with returnTo', async () => {
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => {});
    const providers = [
      { id: 'google', displayName: 'Google', startUrl: '/auth/login/google' },
      { id: 'github', displayName: 'GitHub', startUrl: '/auth/login/github' },
      { id: 'microsoft', displayName: 'Microsoft', startUrl: '/auth/login/microsoft' },
    ] as const;
    const { user } = await renderRoute('/auth/login?returnTo=%2Fservers', { me: null, fixtures: { 'auth.config': () => HttpResponse.json({ ...base, providers }) } });
    for (const p of providers) expect(await screen.findByRole('button', { name: `Sign in with ${p.displayName}` })).toBeInTheDocument();
    expect(screen.queryByLabelText('Console link')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign in with Microsoft' }));
    expect(assign).toHaveBeenCalledWith('/auth/login/microsoft?returnTo=%2Fservers');
  });

  it('shows the provider buttons next to the console-link form, and explains an unverified email', async () => {
    await renderRoute('/auth/login?error=email_not_verified', { me: null, fixtures: { 'auth.config': () => HttpResponse.json({ ...base, localLink: true, providers: [{ id: 'github', displayName: 'GitHub', startUrl: '/auth/login/github' }] }) } });
    expect(await screen.findByRole('button', { name: 'Sign in with GitHub' })).toBeInTheDocument();
    expect(screen.getByLabelText('Console link')).toBeInTheDocument();
    expect(screen.getByText(LOGIN_ERRORS.email_not_verified)).toBeInTheDocument();
  });
});
