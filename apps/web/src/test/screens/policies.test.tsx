import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { contractFixtures, meFixture, type Resolver } from '@/mocks/fixtures';
import { createDb } from '@/mocks/db';
import { renderRoute } from '@/test/render';

const ENV = 'env_acme-orders_prod';

/** Publishes a revision of the prod environment's layer straight through the mock (the console has no editor). */
async function publish(db: ReturnType<typeof createDb>, shorthand: unknown[], message: string) {
  const put = contractFixtures(db)['policies.putEnv'] as Resolver;
  const request = new Request(`http://mock/api/environments/${ENV}/policies`, { method: 'PUT', body: JSON.stringify({ shorthand, message }), headers: { 'content-type': 'application/json' } });
  return put({ request, params: { id: ENV } });
}

/** Read-only policies view (Cedar design §14): published revision, validation, revisions and revert. */
describe('policies view', () => {
  it('shows both layers with validation, "applies to" and revisions; reverts an environment revision', async () => {
    const db = createDb({ speed: 0 });
    await publish(db, [{ name: 'no-refunds', deny: { tools: ['create_refund'] }, message: 'Refunds go through support.' }], 'Block refunds in prod');
    const { user } = await renderRoute('/servers/srv_acme_orders/policies?env=prod', { db });
    const org = await screen.findByRole('region', { name: 'Organization policies' });
    expect(await within(org).findByText('org:no-deletes')).toBeInTheDocument();
    expect(within(org).getByText('valid')).toBeInTheDocument();
    expect(within(org).getByText('Block destructive tools everywhere')).toBeInTheDocument();

    const env = screen.getByRole('region', { name: 'Environment policies' });
    expect(await within(env).findByText('env:no-refunds')).toBeInTheDocument();
    expect(within(env).getByText('applies to 1 tool')).toBeInTheDocument();
    expect(within(env).getByText('Block refunds in prod')).toBeInTheDocument();
    expect(within(env).getByText('migration')).toBeInTheDocument();
    expect(within(env).getByText('Compiled Cedar')).toBeInTheDocument();

    await user.click(within(env).getByRole('button', { name: /revert to this/i }));
    await user.click(await screen.findByRole('button', { name: 'Revert' }));
    expect(await within(env).findByText('Revert to v1')).toBeInTheDocument();
    expect(within(env).queryByText('env:no-refunds')).toBeNull();
  });

  it('viewers see the view; revert is disabled for them', async () => {
    const db = createDb({ speed: 0 });
    await publish(db, [], 'Clear');
    await renderRoute('/servers/srv_acme_orders/policies?env=prod', { db, me: meFixture('viewer') });
    const env = await screen.findByRole('region', { name: 'Environment policies' });
    expect(await within(env).findByText('Clear')).toBeInTheDocument();
    expect(within(env).getByRole('button', { name: /revert to this/i })).toBeDisabled();
  });

  it('a host policy editor adds an Edit link per layer (with the layer and organization); none without one', async () => {
    const db = createDb({ speed: 0 });
    await publish(db, [], 'Clear');
    const me = meFixture('admin', { features: { policyTools: { editorUrl: '/host/policy-editor', simulate: false, analyze: false, publishGate: true } } });
    await renderRoute('/servers/srv_acme_orders/policies?env=prod', { db, me });
    const env = await screen.findByRole('region', { name: 'Environment policies' });
    const link = await within(env).findByRole('link', { name: /edit/i });
    const href = new URL(link.getAttribute('href')!, 'http://x');
    expect(href.pathname).toBe('/host/policy-editor');
    expect(Object.fromEntries(href.searchParams)).toMatchObject({ scope: 'environment', environmentId: ENV });
    const org = screen.getByRole('region', { name: 'Organization policies' });
    expect(new URL((await within(org).findByRole('link', { name: /edit/i })).getAttribute('href')!, 'http://x').searchParams.get('scope')).toBe('org');
  });

  it('no host editor: no Edit link; a revert held for approval says so and publishes nothing', async () => {
    const db = createDb({ speed: 0 });
    await publish(db, [{ name: 'no-refunds', deny: { tools: ['create_refund'] } }], 'Block refunds in prod');
    const getEnv = contractFixtures(db)['policies.getEnv'] as Resolver;
    const pending: Resolver = async (ctx) => ({ status: 'pending', pending: { id: 'apr_1', message: 'Waits for a second admin.', url: null }, set: await getEnv(ctx), warnings: [] });
    const { user } = await renderRoute('/servers/srv_acme_orders/policies?env=prod', { db, fixtures: { 'policies.revertEnv': pending } });
    const env = await screen.findByRole('region', { name: 'Environment policies' });
    expect(await within(env).findByText('env:no-refunds')).toBeInTheDocument();
    expect(within(env).queryByRole('link', { name: /edit/i })).toBeNull();
    await user.click(within(env).getAllByRole('button', { name: /revert to this/i })[0]!);
    await user.click(await screen.findByRole('button', { name: 'Revert' }));
    expect(await screen.findByText('Revert waits for approval')).toBeInTheDocument();
    expect(within(env).getByText('env:no-refunds')).toBeInTheDocument();
  });
});
