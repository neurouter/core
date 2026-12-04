/** R-05: the server's Spec page has a Rebuild action (compile again with this compiler version) and shows each build's compiler. */
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createDb } from '@/mocks/db';
import { contractFixtures, type ContractFixtures, type Resolver } from '@/mocks/fixtures';
import { renderRoute } from '@/test/render';

describe('Spec page: Rebuild', () => {
  it('starts a rebuild job, waits for it and says which compiler built the server', async () => {
    const db = createDb({ speed: 0 });
    let started = 0;
    const base = contractFixtures(db, {});
    const fixtures: ContractFixtures = {
      'servers.rebuild': async (ctx) => {
        started++;
        return (base['servers.rebuild'] as Resolver)(ctx);
      },
    };
    const { user } = await renderRoute('/servers/srv_acme_orders/spec', { db, fixtures });
    expect((await screen.findAllByText(/compiler 0\.1\.0/)).length).toBeGreaterThan(0);
    await user.click(await screen.findByRole('button', { name: 'Rebuild' }));
    expect(await screen.findByText('Already built with compiler 0.1.0')).toBeInTheDocument();
    expect(started).toBe(1);
  });

  it('shows why a rebuild failed (a spec too large for the memory)', async () => {
    const db = createDb({ speed: 0 });
    const fixtures: ContractFixtures = {
      'jobs.get': (ctx) => {
        const id = String(ctx.params.id);
        return { id, kind: 'server_rebuild', status: 'failed', progress: 1, result: null, error: 'x', problem: { code: 'spec_too_large', detail: "The spec is too large to compile in this deployment's memory: …" }, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() };
      },
    };
    const { user } = await renderRoute('/servers/srv_acme_orders/spec', { db, fixtures });
    await user.click(await screen.findByRole('button', { name: 'Rebuild' }));
    expect(await screen.findByText(/too large to compile in this deployment's memory/)).toBeInTheDocument();
  });
});
