import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { buildNav } from '@/app/nav';
import { createDb } from '@/mocks/db';
import { meFixture } from '@/mocks/fixtures';
import { createTenancy } from '@/mocks/tenancy';
import { renderRoute } from '@/test/render';

function dbAs(userId: string) {
  const db = createDb({ speed: 0 });
  db.tenancy = createTenancy('single');
  db.tenancy.sessionUserId = userId;
  return db;
}

describe('Settings → Agents (Admin MCP)', () => {
  it('appears in the nav only where the deployment offers it', () => {
    const ids = (m: ReturnType<typeof meFixture>) => buildNav(m).flatMap((g) => g.items.map((i) => i.id));
    expect(ids(meFixture('owner'))).toContain('agents');
    expect(ids(meFixture('owner', { features: { adminMcp: { mode: 'off', enabled: false } } }))).not.toContain('agents');
    expect(ids(meFixture('owner', { features: { adminMcp: undefined } }))).not.toContain('agents');
  });

  it('owner: switch, URL, ceiling, keys and connected agents; an admin key is shown once', async () => {
    const db = dbAs('usr_maya');
    const { user } = await renderRoute('/settings/agents', { db });
    expect(await screen.findByRole('switch', { name: 'Admin MCP on' })).toBeChecked();
    expect(screen.getByLabelText('MCP URL')).toHaveValue('https://neurouter.acme.test/mcp/_admin');
    expect(screen.getByRole('checkbox', { name: 'Read configuration' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('checkbox', { name: 'Change configuration' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Manage API keys' })).not.toBeChecked();
    expect(within(screen.getByRole('table', { name: 'Admin keys' })).getByText('ci-setup-agent')).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: 'Connected agents' })).getByText('Desktop agent')).toBeInTheDocument();
    expect(screen.getByLabelText('Built-in Admin MCP rules (Cedar)').textContent).toContain('admin-prod');

    await user.click(screen.getByRole('button', { name: /create admin key/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Create an admin key' });
    await user.type(within(dialog).getByLabelText('Name'), 'nightly-agent');
    // beyond the organization's ceiling: not offered
    expect(within(dialog).getByRole('checkbox', { name: 'admin:keys' })).toHaveAttribute('aria-disabled', 'true');
    await user.click(within(dialog).getByRole('checkbox', { name: 'admin:write' }));
    await user.click(within(dialog).getByRole('button', { name: 'Create key' }));
    const done = await screen.findByRole('dialog', { name: /admin key created: nightly-agent/i });
    expect(within(done).getByLabelText('Admin key secret').textContent).toMatch(/^nrk_live_/);
    await user.click(within(done).getByRole('button', { name: 'Done' }));
    expect(await within(screen.getByRole('table', { name: 'Admin keys' })).findByText('nightly-agent')).toBeInTheDocument();
    expect(db.adminMcp.keys[0]!.scopes).toEqual(['admin:read', 'admin:write']);
  });

  it('the emergency stop asks first, then stops agent changes', async () => {
    const db = dbAs('usr_maya');
    const { user } = await renderRoute('/settings/agents', { db });
    await user.click(await screen.findByRole('button', { name: /stop all agent changes/i }));
    const confirm = await screen.findByRole('alertdialog', { name: /stop all agent changes/i }).catch(() => screen.findByRole('dialog', { name: /stop all agent changes/i }));
    await user.click(within(confirm).getByRole('button', { name: 'Stop changes' }));
    expect(await screen.findByRole('button', { name: /allow changes again/i })).toBeInTheDocument();
    expect(db.adminMcp.emergencyStop).toBe(true);
  });

  it('turning it off revokes connected agents', async () => {
    const db = dbAs('usr_maya');
    const { user } = await renderRoute('/settings/agents', { db });
    await user.click(await screen.findByRole('switch', { name: 'Admin MCP on' }));
    await waitFor(() => expect(db.adminMcp.enabled).toBe(false));
    expect(await screen.findByText(/revokes every agent token/i)).toBeInTheDocument();
    expect(db.adminMcp.grants).toEqual([]);
  });

  it('viewer: sees the page read-only', async () => {
    await renderRoute('/settings/agents', { db: dbAs('usr_priya') });
    expect(await screen.findByRole('switch', { name: 'Admin MCP on' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('button', { name: /revoke ci-setup-agent/i })).not.toBeInTheDocument();
  });
});

describe('agent hand-off pages', () => {
  it('secret request: the user enters the value; the agent only gets the reference', async () => {
    const db = dbAs('usr_maya');
    const { user } = await renderRoute('/agent/secret/sreq_billing', { db });
    expect(await screen.findByRole('heading', { name: 'Enter BILLING_API_TOKEN' })).toBeInTheDocument();
    expect(screen.getByText(/Desktop agent needs a secret/)).toBeInTheDocument();
    expect(screen.getByText('https://qa.api.acme.example')).toBeInTheDocument();
    const input = screen.getByLabelText('BILLING_API_TOKEN');
    expect(input).toHaveAttribute('type', 'password');
    await user.type(input, 'super-secret-value');
    await user.click(screen.getByRole('button', { name: 'Save secret' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Saved\. Tell the agent to continue/);
    expect(screen.queryByDisplayValue('super-secret-value')).not.toBeInTheDocument();
    expect(db.secretRequests[0]!.status).toBe('set');
  });

  it('an unknown or foreign request shows an error, not a form', async () => {
    await renderRoute('/agent/secret/sreq_nope', { db: dbAs('usr_maya') });
    expect(await screen.findByText(/not found/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save secret' })).not.toBeInTheDocument();
  });

  it('key reveal: shows the token once; reloading says it was already shown', async () => {
    const db = dbAs('usr_maya');
    const { user, unmount } = await renderRoute('/agent/reveal/krev_new', { db });
    expect(await screen.findByRole('heading', { name: 'New API key: support-bot' })).toBeInTheDocument();
    expect(screen.queryByLabelText('API key secret')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /show the key once/i }));
    expect((await screen.findByLabelText('API key secret')).textContent).toMatch(/^nrk_live_/);
    unmount();
    await renderRoute('/agent/reveal/krev_new', { db });
    expect(await screen.findByText(/already shown once/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /show the key once/i })).not.toBeInTheDocument();
  });
});
