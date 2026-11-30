/** 0.5.2: Test connection shows a warning (reachable, the base path itself answers 404) apart from OK and failed. */
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { testOutcome } from '@/features/environments/test-result';
import { renderRoute } from '@/test/render';

describe('Test connection outcome', () => {
  it('uses the outcome when the server sends one, else ok (servers before 0.5.2)', () => {
    expect(testOutcome({ ok: true, outcome: 'warning' })).toBe('warning');
    expect(testOutcome({ ok: true })).toBe('ok');
    expect(testOutcome({ ok: false })).toBe('fail');
  });

  it('environment editor: a warning is amber with its detail, not green or red', async () => {
    const { user } = await renderRoute('/servers/srv_acme_orders/environments?env=dev');
    const sheet = await screen.findByRole('dialog');
    const url = within(sheet).getByLabelText('Base URL');
    await user.clear(url);
    await user.type(url, 'https://api.example.test/base-404');
    await user.click(within(sheet).getByRole('button', { name: 'Test connection' }));
    const status = await within(sheet).findByText(/Reachable in .*, with a warning/);
    expect(status).toHaveAttribute('data-outcome', 'warning');
    expect(status).toHaveClass('text-warning');
    expect(status).not.toHaveClass('text-success');
    expect(status).not.toHaveClass('text-destructive');
    expect(status).toHaveTextContent('HEAD https://api.example.test/base-404 answered 404: reachable; the base path itself answers 404');

    // an OK probe is still green and says which operation it called
    await user.clear(url);
    await user.type(url, 'https://api.example.test/v2');
    await user.click(within(sheet).getByRole('button', { name: 'Test connection' }));
    const ok = await within(sheet).findByText(/^OK in/);
    expect(ok).toHaveAttribute('data-outcome', 'ok');
    expect(ok).toHaveClass('text-success');
    expect(ok).toHaveTextContent('GET https://api.example.test/v2/orders (list_orders) answered 200');
  });
});
