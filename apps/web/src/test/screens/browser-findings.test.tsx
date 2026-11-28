/** Findings of the 0.4.0 staging browser test (2026-11-28): F1 (console side), F2, F3, F4, F6. */
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb } from '@/mocks/db';
import { createTenancy } from '@/mocks/tenancy';
import { renderRoute } from '@/test/render';

function dbAs(userId: string) {
  const db = createDb({ speed: 0 });
  db.tenancy = createTenancy('single');
  db.tenancy.sessionUserId = userId;
  return db;
}

/** Records the member PATCH/DELETE requests the page sends. */
function memberWrites() {
  const sent: string[] = [];
  const onRequest = ({ request }: { request: Request }) => {
    if (/\/api\/members\//.test(request.url) && request.method !== 'GET') sent.push(`${request.method} ${new URL(request.url).pathname}`);
  };
  return { sent, onRequest };
}

describe('F1: the Audit page warns when the audit writer is degraded', () => {
  it('shows nothing while the writer is healthy', async () => {
    await renderRoute('/audit');
    await screen.findByRole('heading', { level: 1, name: 'Audit log' });
    await screen.findByRole('table', { name: /audit/i }).catch(() => null);
    expect(screen.queryByRole('alert', { name: 'Audit writer status' })).not.toBeInTheDocument();
  });

  it('says events are not being written, how many wait in memory, and that a restart loses them', async () => {
    await renderRoute('/audit', { fixtures: { 'audit.status': { state: 'degraded', reason: 'write_failing', queueDepth: 13, queueMax: 10_000, dropped: 0, quarantined: 0, failingSince: new Date(Date.now() - 10 * 60_000).toISOString() } } });
    const alert = await screen.findByRole('alert', { name: 'Audit writer status' });
    expect(alert).toHaveTextContent('Audit events are not being written');
    expect(alert).toHaveTextContent(/13 of 10,000 events are waiting in this server's memory and are lost if it restarts/);
  });

  it('reports events the database rejected (recorded as audit.write_failed)', async () => {
    await renderRoute('/audit', { fixtures: { 'audit.status': { state: 'ok', reason: null, queueDepth: 0, queueMax: 10_000, dropped: 0, quarantined: 2, failingSince: null } } });
    const alert = await screen.findByRole('alert', { name: 'Audit writer status' });
    expect(alert).toHaveTextContent('Some audit events could not be written');
    expect(alert).toHaveTextContent(/2 rejected by the database \(logged as audit\.write_failed events\)/);
  });
});

describe('F2: deleting a server goes back to the list with a toast', () => {
  it('navigates to /servers, toasts, and never shows "Server not found"', async () => {
    const { user, router, db } = await renderRoute('/servers/srv_acme_orders/settings');
    const slug = db.servers.find((s) => s.seed.id === 'srv_acme_orders')!.seed.slug;
    await user.click(await screen.findByRole('button', { name: 'Delete server' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.type(within(dialog).getByRole('textbox'), slug);
    await user.click(within(dialog).getByRole('button', { name: 'Delete server' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/servers'));
    expect(await screen.findByText(/deleted$/)).toBeInTheDocument();
    expect(screen.queryByText(/Server not found/)).not.toBeInTheDocument();
  });
});

describe('F3: changes that can lock you (or an owner) out ask first', () => {
  it('demoting yourself opens a confirmation stating the consequence; cancel sends nothing and keeps the role', async () => {
    const w = memberWrites();
    const { user } = await renderRoute('/settings/members', { db: dbAs('usr_maya') });
    const { server } = await import('@/test/msw-server');
    server.events.on('request:start', w.onRequest);
    const select = await screen.findByRole('combobox', { name: 'Role of Maya Lindqvist' });
    await user.selectOptions(select, 'viewer');
    const dialog = await screen.findByRole('alertdialog', { name: 'Make yourself viewer?' });
    expect(dialog).toHaveTextContent(/You can no longer manage members, roles, servers and settings in Acme Corp\. Only an owner can give the role back\./);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByRole('combobox', { name: 'Role of Maya Lindqvist' })).toHaveValue('owner');
    expect(w.sent).toEqual([]);
    server.events.removeListener('request:start', w.onRequest);
  });

  it('disabling yourself confirms first, then sends the change', async () => {
    const w = memberWrites();
    const { user } = await renderRoute('/settings/members', { db: dbAs('usr_maya') });
    const { server } = await import('@/test/msw-server');
    server.events.on('request:start', w.onRequest);
    await user.click(await screen.findByRole('button', { name: 'Disable Maya Lindqvist' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Disable your own account?' });
    expect(dialog).toHaveTextContent(/cannot sign back in until another owner enables you/);
    expect(w.sent).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Disable me' }));
    await waitFor(() => expect(w.sent).toEqual(['PATCH /api/members/usr_maya']));
    server.events.removeListener('request:start', w.onRequest);
  });

  it("changing a non-owner's role applies at once (no extra dialog)", async () => {
    const w = memberWrites();
    const { user } = await renderRoute('/settings/members', { db: dbAs('usr_maya') });
    const { server } = await import('@/test/msw-server');
    server.events.on('request:start', w.onRequest);
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Role of Priya Raman' }), 'admin');
    await waitFor(() => expect(w.sent).toEqual(['PATCH /api/members/usr_priya']));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    server.events.removeListener('request:start', w.onRequest);
  });
});

describe('F4: phone-width Members cards keep the Disable and Remove actions', () => {
  const width = window.innerWidth;
  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  });

  it('at 390 px each card has Disable and Remove (owner); a viewer sees none', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    await renderRoute('/settings/members', { db: dbAs('usr_maya') });
    const list = await screen.findByRole('list', { name: 'Members' });
    expect(await within(list).findByRole('button', { name: 'Disable Priya Raman' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Remove Priya Raman' })).toBeInTheDocument();
  });

  it('a viewer gets no actions on the cards', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    await renderRoute('/settings/members', { db: dbAs('usr_priya') });
    const list = await screen.findByRole('list', { name: 'Members' });
    await within(list).findByText('maya.lindqvist@acme.test');
    expect(within(list).queryByRole('button', { name: /^(Disable|Remove) / })).not.toBeInTheDocument();
  });
});

describe('F6: the wizard readiness step labels every spec check', () => {
  it('shows "Examples run", never the raw rule key', async () => {
    const { user } = await renderRoute('/servers/new');
    await user.click(await screen.findByRole('button', { name: /try the sample/i }));
    await user.click(await screen.findByRole('button', { name: 'Next: Tools' }));
    await user.click(await screen.findByRole('button', { name: 'Next: Environment' }));
    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    const checks = await screen.findByRole('list', { name: 'Spec checks' });
    expect(within(checks).getAllByRole('listitem').map((li) => li.firstChild?.textContent)).toEqual(['Descriptions', 'Examples', 'Naming', 'Examples run']);
    expect(checks).not.toHaveTextContent(/[a-z]+_[a-z]+/);
  });
});
