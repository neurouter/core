import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Timeseries } from '@/contract';
import { dayRange } from '@/features/overview/queries';
import { callsByDay } from '@/features/servers/calls-chart';
import { renderRoute } from '@/test/render';

describe('Calls per day: failed calls', () => {
  const range = dayRange(14, Date.parse('2026-12-02T15:00:00Z'));
  const day = '2026-12-02T00:00:00.000Z';
  const calls: Timeseries = { metric: 'calls', bucket: 'day', series: [{ key: 'tool', points: [{ t: day, v: 26 }] }, { key: 'code', points: [{ t: day, v: 4 }] }] };
  it('counts failed calls per day and mode, never more than the calls', () => {
    const errors: Timeseries = { metric: 'errors', bucket: 'day', series: [{ key: 'tool', points: [{ t: day, v: 13 }] }, { key: 'code', points: [{ t: day, v: 9 }] }] };
    expect(callsByDay(calls, range, errors).at(-1)).toMatchObject({ tool: 26, code: 4, toolErrors: 13, codeErrors: 4, errors: 17 });
  });
  it('without the errors series the days have no failed calls', () => {
    expect(callsByDay(calls, range).at(-1)).toMatchObject({ errors: 0, toolErrors: 0, codeErrors: 0 });
  });
});

describe('server Overview', () => {
  it('shows failed calls in the chart, links to the audit log (the server, and each top tool), and a short Agent-requested tools card', async () => {
    const { container } = await renderRoute('/servers/srv_acme_orders');
    const calls = (await screen.findByRole('heading', { name: 'Calls per day' })).closest('section')!;
    await within(calls).findByText('Failed');
    // the hidden table carries the failed calls per day; the bars draw them
    expect(within(calls).getByRole('columnheader', { name: 'Failed' })).toBeInTheDocument();
    expect(container.querySelectorAll('[data-errors]').length).toBeGreaterThan(0);
    const audit = within(calls).getByRole('link', { name: 'Audit log' });
    expect(audit.getAttribute('href')).toBe('/audit?server=srv_acme_orders');
    const header = screen.getAllByRole('link', { name: /Audit log/ }).map((a) => a.getAttribute('href'));
    expect(header.filter((h) => h === '/audit?server=srv_acme_orders').length).toBeGreaterThanOrEqual(2);
    const top = (await screen.findByRole('heading', { name: 'Top tools' })).closest('section')!;
    const firstTool = (await within(top).findAllByRole('link'))[0]!;
    expect(firstTool.getAttribute('href')).toMatch(/^\/audit\?server=srv_acme_orders&tool=[a-z_]+$/);
    expect(screen.getByRole('heading', { name: 'Agent-requested tools' })).toBeInTheDocument();
    expect(screen.queryByText('What agents wish they could do')).toBeNull();
  });

  it('the audit log filters by one tool from the link, and the filter can be removed', async () => {
    await renderRoute('/audit?server=srv_acme_orders&tool=create_refund');
    const chip = await screen.findByRole('button', { name: 'Remove the filter tool create_refund' });
    expect(chip).toBeInTheDocument();
    const cells = await screen.findAllByText(/^(create_refund|[a-z_]+)$/, { selector: 'span.font-mono' });
    expect(cells.length).toBeGreaterThan(0);
    for (const c of cells) expect(c.textContent).toBe('create_refund');
  });

  it('the audit log shows only failed calls with status=errors', async () => {
    const { container } = await renderRoute('/audit?server=srv_acme_orders&status=errors');
    await screen.findByRole('radio', { name: 'Errors', checked: true });
    await screen.findAllByText(/error|timeout|blocked|invalid args|cancelled|limit exceeded/, { selector: 'tbody span' });
    const statuses = [...container.querySelectorAll('tbody span.inline-flex')].map((e) => e.textContent?.trim());
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses).not.toContain('ok');
  });

  it('server Overview: the Error rate and a failing tool\'s Errors open the failed calls', async () => {
    await renderRoute('/servers/srv_acme_orders');
    const links = (await screen.findAllByTitle(/^Failed .*calls in the audit log$/)).map((a) => a.getAttribute('href'));
    expect(links).toContain('/audit?server=srv_acme_orders&status=errors');
    expect(links.some((h) => /^\/audit\?server=srv_acme_orders&tool=[a-z_]+&status=errors$/.test(h ?? ''))).toBe(true);
  });
});
