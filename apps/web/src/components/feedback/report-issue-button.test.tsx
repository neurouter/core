import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { contractFixtures } from '@/mocks/fixtures';
import { createDb } from '@/mocks/db';
import { renderRoute } from '@/test/render';

const issueLink = () => screen.findByRole('link', { name: 'Report an issue' });
const bodyOf = (a: HTMLElement) => new URL(a.getAttribute('href')!).searchParams.get('body') ?? '';

describe('Report an issue button', () => {
  it('signed in: opens a prefilled new issue in a new tab with the version and the route template only', async () => {
    const { db, router } = await renderRoute('/servers/srv_acme_orders/tools?q=secret-query#frag');
    await waitFor(() => expect(router.state.location.pathname).toBe('/servers/srv_acme_orders/tools'));
    const a = await issueLink();
    expect(a).toHaveAttribute('target', '_blank');
    expect(a).toHaveAttribute('rel', 'noopener noreferrer');
    const href = a.getAttribute('href')!;
    expect(href.startsWith('https://github.com/neurouter/core/issues/new?')).toBe(true);
    await waitFor(() => expect(bodyOf(a)).toMatch(/- Neurouter: \d+\.\d+\.\d+/));
    expect(bodyOf(a)).toContain('- Page: /servers/:id/tools\n');
    const decoded = decodeURIComponent(a.getAttribute('href')!.replace(/\+/g, ' '));
    const server = db.servers.find((s) => s.seed.id === 'srv_acme_orders')!;
    for (const leak of ['srv_acme_orders', server.seed.slug, server.name, 'secret-query', 'frag', '@'])
      expect(decoded, leak).not.toContain(leak);
  });

  it('on the login page: no version (not public), page is the login route', async () => {
    await renderRoute('/auth/login', { me: null });
    const a = await issueLink();
    expect(bodyOf(a)).not.toContain('Neurouter:');
    expect(bodyOf(a)).toContain('- Page: /auth/login\n');
  });

  it('is hidden when NEUROUTER_ISSUE_URL=off (issueUrl null) or the server does not send it', async () => {
    const db = createDb({ speed: 0 });
    const base = contractFixtures(db, {})['auth.config'] as Record<string, unknown>;
    await renderRoute('/auth/login', { me: null, db, fixtures: { 'auth.config': { ...base, issueUrl: null } } });
    await screen.findByRole('button', { name: /sign in with acme sso/i });
    expect(screen.queryByRole('link', { name: 'Report an issue' })).not.toBeInTheDocument();
  });

  it('appends to a configured URL with a query string', async () => {
    const db = createDb({ speed: 0 });
    const base = contractFixtures(db, {})['auth.config'] as Record<string, unknown>;
    await renderRoute('/traces', { db, fixtures: { 'auth.config': { ...base, issueUrl: 'https://git.acme.example/ops/issues/new?labels=bug' } } });
    const u = new URL((await issueLink()).getAttribute('href')!);
    expect(u.origin + u.pathname).toBe('https://git.acme.example/ops/issues/new');
    expect(u.searchParams.get('labels')).toBe('bug');
    expect(u.searchParams.get('body')).toContain('- Page: /traces\n');
  });
});
