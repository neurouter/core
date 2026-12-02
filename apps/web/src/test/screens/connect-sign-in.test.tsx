import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderRoute } from '@/test/render';

describe('Connect a client: browser sign-in by default, the setup page to share', () => {
  it('shows a snippet without any key, the setup page link, and no key banner', async () => {
    await renderRoute('/connect');
    const pre = await screen.findByLabelText('Claude Code configuration');
    expect(pre.textContent).toMatch(/^claude mcp add --transport http \S+ \S+$/);
    expect(pre.textContent).not.toMatch(/NEUROUTER_API_KEY|Authorization/);
    expect(screen.getByText(/a browser window opens to sign in/)).toBeTruthy();
    const share = screen.getByText(/^Share with your (team|customers)$/).closest('div')!.parentElement!;
    const link = within(share).getByRole('link', { name: /Open the setup page/ });
    expect(link.getAttribute('href')).toMatch(/\/mcp\//);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.queryByText('No API key for this environment yet.')).toBeNull();
    // plain HTTP needs a key: not offered for browser sign-in
    expect(screen.queryByRole('radio', { name: 'HTTP (curl)' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Generic HTTP' })).toBeNull();
  });

  it('Claude and ChatGPT custom connectors: the URL and where to paste it, only with browser sign-in', async () => {
    await renderRoute('/connect');
    await screen.findByLabelText('Claude Code configuration');
    await userEvent.click(screen.getByRole('radio', { name: 'Claude' }));
    expect((await screen.findByLabelText('Claude configuration')).textContent).toMatch(/^https:\/\/\S+\/mcp\/\S+$/);
    expect(screen.getByText(/Add custom connector/)).toBeTruthy();
    await userEvent.click(screen.getByRole('radio', { name: 'ChatGPT' }));
    expect(screen.getByText(/Add custom MCP server/)).toBeTruthy();
    await userEvent.click(screen.getByRole('radio', { name: 'API key' }));
    expect(screen.queryByRole('radio', { name: 'Claude' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'ChatGPT' })).toBeNull();
  });

  it('API key mode brings back the key snippets', async () => {
    await renderRoute('/connect?auth=api-key');
    const pre = await screen.findByLabelText('Claude Code configuration');
    expect(pre.textContent).toContain('NEUROUTER_API_KEY');
    expect(screen.getByRole('radio', { name: 'Generic HTTP' })).toBeTruthy();
    await userEvent.click(screen.getByRole('radio', { name: 'Sign in with a browser' }));
    expect((await screen.findByLabelText('Claude Code configuration')).textContent).not.toContain('NEUROUTER_API_KEY');
  });
});
