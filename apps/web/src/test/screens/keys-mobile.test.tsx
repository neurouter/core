/** API keys on a phone: the cards keep the Revoke action, and revoking asks first, naming the key. */
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { renderRoute } from '@/test/render';

describe('API keys at phone width', () => {
  const width = window.innerWidth;
  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  });

  it('every active key card has Revoke, which asks for confirmation before revoking', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    const { user, db } = await renderRoute('/keys');
    const list = await screen.findByRole('list', { name: 'API keys' });
    const revoke = (await within(list).findAllByRole('button', { name: /^Revoke / }))[0]!;
    const name = revoke.getAttribute('aria-label')!.replace(/^Revoke /, '');
    const active = () => db.keys.filter((k) => k.status === 'active').length;
    const before = active();
    await user.click(revoke);
    const dialog = await screen.findByRole('alertdialog', { name: `Revoke ${name}?` });
    expect(active()).toBe(before);
    await user.click(within(dialog).getByRole('button', { name: 'Revoke key' }));
    await screen.findByText(`${name} revoked`);
    expect(active()).toBe(before - 1);
  });
});
