/**
 * Eval runs on an environment that calls a real API need an explicit opt-in (API `live: {writes}`). The new-run
 * dialog offers it, unticked, only for such an environment, says what changes, and explains the server's 422
 * `live_upstream_opt_in` in console words.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createDb } from '@/mocks/db';
import { renderRoute } from '@/test/render';

const acme = (db: ReturnType<typeof createDb>) => db.servers.find((s) => s.seed.id === 'srv_acme_orders')!;

describe('new eval run: real API opt-in', () => {
  it('offers no opt-in on the mock and sends no live', async () => {
    const db = createDb({ speed: 0 });
    const { user, router } = await renderRoute('/evals?new=1&server=srv_acme_orders', { db });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('group', { name: 'Real API' })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(router.state.location.pathname).toMatch(/\/evals\/runs\//));
    expect(db.runs[0]!.row.live).toBeNull();
  });

  it('a real-API environment: unticked opt-in, a readable 422 without it, live {writes} with it', async () => {
    const db = createDb({ speed: 0 });
    const dev = acme(db).envs.find((e) => e.slug === 'dev')!;
    const before = db.runs.length;
    const { user, router } = await renderRoute('/evals?new=1&server=srv_acme_orders', { db });
    const dialog = await screen.findByRole('dialog');
    // the environments load after the dialog opens: wait for the option, not just the select
    await within(dialog).findByRole('option', { name: dev.slug });
    await user.selectOptions(within(dialog).getByLabelText('Target environment'), dev.id);

    const group = within(dialog).getByRole('group', { name: 'Real API' });
    const live = within(group).getByRole('checkbox', { name: 'Run against the real API' });
    const writes = within(group).getByRole('checkbox', { name: 'Allow writes' });
    expect(live).not.toBeChecked();
    expect(writes).not.toBeChecked();
    expect(writes).toHaveAttribute('aria-disabled', 'true');
    expect(group).toHaveTextContent(/no ground truth.*judge and the audit log/);

    // without the opt-in the server refuses; the console says what to do, not the API's `live` wording
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Tick "Run against the real API"');
    expect(alert).not.toHaveTextContent('live:');
    expect(db.runs.length).toBe(before);

    await user.click(live);
    expect(writes).not.toHaveAttribute('aria-disabled', 'true');
    await user.click(writes);
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(router.state.location.pathname).toMatch(/\/evals\/runs\//));
    expect(db.runs[0]!.row.environment.id).toBe(dev.id);
    expect(db.runs[0]!.row.live).toEqual({ writes: true });
  });

  it('read-only by default once opted in', async () => {
    const db = createDb({ speed: 0 });
    const dev = acme(db).envs.find((e) => e.slug === 'dev')!;
    const { user, router } = await renderRoute('/evals?new=1&server=srv_acme_orders', { db });
    const dialog = await screen.findByRole('dialog');
    // the environments load after the dialog opens: wait for the option, not just the select
    await within(dialog).findByRole('option', { name: dev.slug });
    await user.selectOptions(within(dialog).getByLabelText('Target environment'), dev.id);
    await user.click(within(dialog).getByRole('checkbox', { name: 'Run against the real API' }));
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    await waitFor(() => expect(router.state.location.pathname).toMatch(/\/evals\/runs\//));
    expect(db.runs[0]!.row.live).toEqual({ writes: false });
  });
});
