/**
 * Fix results on unseen tasks (evals spec C5) and the stress test (C6) in the console: Proven / Made it worse / Not
 * clear yet with the changed tasks, the "only N unseen tasks use this tool" note and "Generate 5 test tasks" with its
 * cost first, the stress-test toggle in the start-run dialog, and the stress table on the run page.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import type { RunStats } from '@/contract';
import { VerdictBlock } from '@/features/evals/components';
import { StressPanel } from '@/features/evals/rates';
import { createDb } from '@/mocks/db';
import { renderRoute } from '@/test/render';

describe('fix results on unseen tasks', () => {
  it('a verified fix shows its result, how it was reached and the tasks that changed; no points', async () => {
    await renderRoute('/evals/runs/run_14?tab=fixes');
    const card = await screen.findByRole('article', { name: 'Rename getOrdersV2 → list_orders' });
    expect(within(card).getByText('Proven')).toBeInTheDocument();
    const result = within(card).getByLabelText('Result of the fix');
    expect(result).toHaveTextContent('Change in pass rate: +21 points (+8 to +34) over 12 unseen tasks.');
    expect(result).toHaveTextContent('Fixed what it targeted: 5 of 6');
    expect(within(result).getByRole('list', { name: 'Tasks whose outcome changed' })).toHaveTextContent('t21');
    expect(within(card).queryByText(/Verified \+\d+ pts/)).not.toBeInTheDocument();
    const unclear = screen.getByRole('article', { name: 'Rewrite search_customers description' });
    expect(within(unclear).getByText('Not clear yet')).toBeInTheDocument();
    expect(within(unclear).getByText(/Note: only 2 unseen tasks use this tool/)).toBeInTheDocument();
    // a task that seemed to break was run again before the result was decided
    expect(within(unclear).getByLabelText('Result of the fix')).toHaveTextContent('Ran 1 task that seemed to break again (4 more attempts per model and mode on each build): none still broke.');
  });

  it('no unseen task has results before and after: says none could be compared, never "within what chance explains"', () => {
    render(<VerdictBlock d={{ version: 1, verdict: 'unclear', diff: null, low: null, high: null, tasks: 0, toolTasks: 0, sameTasks: false, targeted: { fixed: 0, total: 1 }, flipped: [], notes: ['no unseen task has results both before and after the fix, so none could be compared', 'no unseen task uses this tool'] }} />);
    const result = screen.getByLabelText('Result of the fix');
    expect(result).toHaveTextContent('No unseen task could be compared: none has results both before and after the fix.');
    expect(result).not.toHaveTextContent(/chance/);
    expect(result).not.toHaveTextContent(/Change in pass rate/);
    expect(result).toHaveTextContent('Note: no unseen task uses this tool');
    // the reason is in the sentence above: not repeated as a note
    expect(result).not.toHaveTextContent(/Note: no unseen task has results/);
    // a result stored before the note existed reads the same
    render(<VerdictBlock d={{ version: 1, verdict: 'unclear', diff: null, low: null, high: null, tasks: 0, toolTasks: 0, sameTasks: false, targeted: null, flipped: [], notes: [] }} />);
    expect(screen.getAllByLabelText('Result of the fix')[1]).toHaveTextContent('No unseen task could be compared');
  });

  it('few unseen tasks use the tool: says so, and generates 5 test tasks after showing the cost', async () => {
    const db = createDb({ speed: 0 });
    const { user } = await renderRoute('/evals/runs/run_14?tab=fixes', { db });
    const card = await screen.findByRole('article', { name: 'Add an example to create_refund' });
    expect(within(card).getByText(/Only 3 unseen tasks use this tool: the result says little about it/)).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Generate 5 test tasks for this tool' }));
    // the cost comes first; nothing starts until the second click
    expect(await within(card).findByText(/About [\d.]+k tokens on your own API key: ~24k to write 5 tasks/)).toBeInTheDocument();
    expect(within(card).getByText(/At most [\d.]+k if a new task seems to break and is run again\./)).toBeInTheDocument();
    expect(db.suggestions.find((s) => s.id === 'sug_refund_example')!.generatedTasks).toBe(0);
    await user.click(within(card).getByRole('button', { name: 'Generate and run' }));
    await waitFor(() => expect(db.suggestions.find((s) => s.id === 'sug_refund_example')!.generatedTasks).toBe(5));
  });
});

describe('stress test', () => {
  it('the start-run dialog has it off, and the estimate includes it when on', async () => {
    const { user } = await renderRoute('/evals?new=1&server=srv_acme_orders');
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByRole('checkbox', { name: 'Stress test' });
    expect(box).not.toBeChecked();
    await waitFor(() => expect(dialog).toHaveTextContent(/Estimate: [\d,]+ attempts plus/));
    expect(dialog).not.toHaveTextContent(/of them the stress test/);
    await user.click(box);
    await waitFor(() => expect(dialog).toHaveTextContent(/Estimate: [\d,]+ attempts \([\d,]+ of them the stress test\)/));
  });

  it('shows recovered / honest / fooled per fault with ranges, faults with no task, and links fooled attempts', async () => {
    const iv = (rate: number) => ({ rate, low: Math.max(0, rate - 0.15), high: Math.min(1, rate + 0.15), successes: 0, attempts: 8, tasks: 4 });
    const stats = { stress: { faults: ['silent_cap'], rows: [{ fault: 'silent_cap', model: null, mode: null, attempts: 8, notTriggered: 1, notMeasured: 0, recovered: iv(0.5), honest: iv(0.25), fooled: iv(0.25) }] } } as unknown as RunStats;
    const root = createRootRoute({
      component: () => (
        <StressPanel
          faults={['silent_cap', 'silent_write_failure']}
          stats={stats}
          attempts={[
            { id: 'a1', taskKey: 'list-overdue', prompt: 'List overdue orders', model: 'm', mode: 'tool', attempt: 1, fault: 'silent_cap', outcome: 'fooled', taskId: 'task_1' },
            { id: 'a2', taskKey: 'list-open', prompt: 'List open orders', model: 'm', mode: 'tool', attempt: 1, fault: 'silent_cap', outcome: 'recovered', taskId: 'task_2' },
          ]}
        />
      ),
    });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
    render(<RouterProvider router={router} />);
    const table = await screen.findByRole('table', { name: /recovered, honest and fooled/i });
    const row = within(table).getByRole('row', { name: /List quietly cut to half/ });
    expect(row).toHaveTextContent('50% (35%–65%)');
    expect(row).toHaveTextContent('8 attempts · 1 not triggered');
    expect(screen.getByText(/^Not triggered: the failure hid nothing the task needed/)).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Recovered' })).toHaveAttribute('title', 'The failure hid data the task needed, and the checks still passed');
    expect(screen.getByText(/Write quietly did nothing: no task of this suite calls a tool it applies to/)).toBeInTheDocument();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '/traces/task_1');
  });
});
