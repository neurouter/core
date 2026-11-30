import { describe, expect, it } from 'vitest';
import { buildIssueUrl, issueBody, reportPath, staticSegments } from './issue-url';

const BASE = 'https://github.com/neurouter/core/issues/new';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

// the console's route templates (a subset; the component passes all of them from the router)
const KNOWN = staticSegments(['/', '/servers/', '/servers/$serverId/tools/$toolId', '/tasks/$taskId', '/evals/runs/$runId', '/auth/login']);

const params = (url: string | null) => new URL(url!).searchParams;

describe('reportPath', () => {
  it.each([
    ['/', '/'],
    ['/servers/', '/servers'],
    ['/servers/$serverId', '/servers/:id'],
    ['/servers/$serverId/tools/$toolId', '/servers/:id/tools/:id'],
    ['/inbox/needs/$groupId', '/inbox/needs/:id'],
    ['/evals/runs/$runId', '/evals/runs/:id'],
    ['/auth/logged-out', '/auth/logged-out'],
    ['/files/$', '/files/*'],
  ])('route template %s → %s', (template, out) => expect(reportPath(template)).toBe(out));

  it('replaces UUIDs, numbers, prefixed ids and slugs even in a raw pathname, and drops query and hash', () => {
    expect(reportPath('/servers/srv_acme_orders/tools/getOrder?env=prod&token=nrk_live_x#frag')).toBe('/servers/:id/tools/:id');
    expect(reportPath('/tasks/3f2b8c1e-9d4a-4c4e-8f0a-1b2c3d4e5f60')).toBe('/tasks/:id');
    expect(reportPath('/evals/runs/14')).toBe('/evals/runs/:id');
    expect(reportPath('/servers/Acme%20Orders')).toBe('/servers/:id');
  });

  it('with the known static segments, a lowercase slug in a raw pathname becomes :id too', () => {
    expect([...staticSegments(['/servers/$serverId/tools/$toolId', '/auth/logged-out'])].sort()).toEqual(['auth', 'logged-out', 'servers', 'tools']);
    expect(reportPath('/servers/acme-orders/tools/orders', KNOWN)).toBe('/servers/:id/tools/:id');
    expect(reportPath('/servers/$serverId/tools/$toolId', KNOWN)).toBe('/servers/:id/tools/:id');
    expect(reportPath('/auth/login', KNOWN)).toBe('/auth/login');
  });

  it('is "unknown" without a matched route, and bounded in length', () => {
    expect(reportPath(null)).toBe('unknown');
    expect(reportPath('')).toBe('unknown');
    expect(reportPath(`/${'a/'.repeat(200)}`).length).toBeLessThanOrEqual(121);
  });
});

describe('issueBody', () => {
  it('has the template sections, the version, the page template and the browser', () => {
    const body = issueBody({ route: '/servers/$serverId/tools', version: '0.5.1', userAgent: UA });
    expect(body).toContain('### What happened?');
    expect(body).toContain('### What did you expect?');
    expect(body).toContain('- Neurouter: 0.5.1');
    expect(body).toContain('- Page: /servers/:id/tools');
    expect(body).toContain(`- Browser: ${UA}`);
  });

  it('omits the version when unknown (login page) and bounds the user agent', () => {
    const body = issueBody({ route: '/auth/login', version: null, userAgent: 'x'.repeat(1000) });
    expect(body).not.toContain('Neurouter:');
    expect(body).toContain('- Page: /auth/login');
    expect(body).toMatch(/- Browser: x{200}…\n/);
  });
});

describe('buildIssueUrl', () => {
  it('prefills title and body on the configured URL', () => {
    const url = buildIssueUrl(BASE, { route: '/keys', version: '0.5.1', userAgent: UA })!;
    expect(url.startsWith(`${BASE}?`)).toBe(true);
    const p = params(url);
    expect(p.get('title')).toBe('Bug: ');
    expect(p.get('body')).toBe(issueBody({ route: '/keys', version: '0.5.1', userAgent: UA }));
    expect([...p.keys()]).toEqual(['title', 'body']);
  });

  it('never carries slugs, ids, the query string or the hash of the current page', () => {
    const secrets = ['acme-orders', 'srv_acme_orders', 'getOrder', 'env=prod', 'nrk_live_abc123', 'frag', 'tenant=acme', '3f2b8c1e'];
    for (const route of [
      '/servers/$serverId/tools/$toolId',
      // even if a raw pathname were passed by mistake
      '/servers/acme-orders/tools/getOrder?env=prod&key=nrk_live_abc123&tenant=acme#frag',
      '/tasks/3f2b8c1e-9d4a-4c4e-8f0a-1b2c3d4e5f60',
    ]) {
      const url = buildIssueUrl(BASE, { route, version: '0.5.1', userAgent: UA, known: KNOWN })!;
      const decoded = decodeURIComponent(url.replace(/\+/g, ' '));
      for (const s of secrets) expect(decoded, `${route} leaks ${s}`).not.toContain(s);
      expect(params(url).get('body')).toMatch(/- Page: \/(servers\/:id\/tools\/:id|tasks\/:id)\n/);
    }
  });

  it('appends to a URL that already has a query string, and keeps its parameters', () => {
    const url = buildIssueUrl('https://git.acme.example/ops/neurouter/issues/new?labels=bug,console&template=bug.md', { route: '/', userAgent: UA })!;
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://git.acme.example/ops/neurouter/issues/new');
    expect(u.searchParams.get('labels')).toBe('bug,console');
    expect(u.searchParams.get('template')).toBe('bug.md');
    expect(u.searchParams.get('title')).toBe('Bug: ');
    expect(u.searchParams.get('body')).toContain('- Page: /');
    // a configured title/body is replaced, not duplicated
    const again = buildIssueUrl(`${BASE}?title=x&body=y`, { route: '/' })!;
    expect(params(again).getAll('title')).toEqual(['Bug: ']);
    expect(params(again).getAll('body')).toHaveLength(1);
  });

  it('encodes the body (newlines, #, &, spaces) so it round-trips', () => {
    const url = buildIssueUrl(BASE, { route: '/', version: '1.0.0 & co', userAgent: 'UA #1 & more' })!;
    expect(url).not.toMatch(/[\n #]/);
    expect(params(url).get('body')).toContain('- Browser: UA #1 & more');
  });

  it('stays short', () => {
    const url = buildIssueUrl(BASE, { route: '/servers/$serverId/tools/$toolId', version: '0.5.1', userAgent: 'x'.repeat(5000) })!;
    expect(url.length).toBeLessThan(1500);
  });

  it('is null when off/absent or not an http(s) URL', () => {
    for (const base of [null, undefined, '', 'not a url', 'javascript:alert(1)', 'ftp://example.com/new']) expect(buildIssueUrl(base, { route: '/' })).toBeNull();
  });
});
