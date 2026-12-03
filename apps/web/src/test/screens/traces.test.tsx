import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TaskRunDetail } from '@/contract';
import { contractFixtures } from '@/mocks/fixtures';
import { createDb, taskDetail } from '@/mocks/db';
import { renderRoute } from '@/test/render';

describe('traces (renamed from tasks)', () => {
  it('redirects old /tasks links to /traces', async () => {
    const { router } = await renderRoute('/tasks/task_flag_unpaid');
    await waitFor(() => expect(router.state.location.pathname).toBe('/traces/task_flag_unpaid'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Flag unpaid orders older than 30 days' })).toBeInTheDocument();
  });

  it('lists traces under Traces in the nav', async () => {
    await renderRoute('/traces');
    expect(await screen.findByRole('heading', { level: 1, name: 'Traces' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /^Traces/ }).length).toBeGreaterThan(0);
  });

  it('shows a timing waterfall whose calls open the call details', async () => {
    const { user } = await renderRoute('/traces/task_flag_unpaid');
    const fall = await screen.findByRole('list', { name: 'Timing waterfall' });
    expect(within(fall).getAllByText('run_script')).toHaveLength(2);
    // inner script calls are nested under their script
    expect(within(fall).getAllByText('add_order_note').length).toBeGreaterThan(0);
    await user.click(within(fall).getByRole('button', { name: /Open call neurouter_begin_task/ }));
    expect(await screen.findAllByText('Call details')).not.toHaveLength(0);
  });

  it('merges the model turns of an eval attempt with the gateway calls', async () => {
    const db = createDb({ speed: 0 });
    const base = taskDetail(db, 'task_flag_unpaid')!;
    const attemptId = 'trun.run_14.flag.claude.code';
    const evalTask = { ...base, origin: 'eval' as const, evalRunId: 'run_14', evalTaskRunId: attemptId };
    const fx = contractFixtures(db, {});
    const run = (fx['evals.taskRun'] as (ctx: unknown) => TaskRunDetail)({ params: { id: 'run_14', taskRunId: attemptId } });
    const attempt: TaskRunDetail = {
      ...run,
      passed: false,
      transcript: [
        { type: 'user', text: 'Flag the unpaid orders' },
        { type: 'assistant', text: 'I will check with a dry run first.' },
        { type: 'tool_call', id: 'c1', tool: 'run_script', arguments: { code: 'return 1' } },
        { type: 'tool_result', id: 'c1', tool: 'run_script', isError: false, content: '{"flagged":7}' },
        { type: 'tool_call', id: 'c2', tool: 'delete_everything', arguments: {} },
        { type: 'assistant', text: 'All flagged.' },
      ],
    };
    const { user, router } = await renderRoute('/traces/task_flag_unpaid', { db, fixtures: { 'tasks.get': () => evalTask, 'evals.taskRun': () => attempt } });
    expect(await screen.findByRole('heading', { name: 'Eval attempt' })).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Trace timeline' });
    expect(await within(list).findByText('Flag the unpaid orders')).toBeInTheDocument();
    expect(within(list).getByText('I will check with a dry run first.')).toBeInTheDocument();
    expect(within(list).getAllByText('What the agent sent and got back')).toHaveLength(2);
    expect(within(list).getByText('{"flagged":7}', { exact: false })).toBeInTheDocument();
    expect(within(list).getByText(/no gateway record/)).toBeInTheDocument();
    // the prompt comes before the first gateway item
    const text = list.textContent!;
    expect(text.indexOf('Flag the unpaid orders')).toBeLessThan(text.indexOf('neurouter_begin_task'));
    await user.click(screen.getByRole('radio', { name: 'Gateway calls only' }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Trace timeline' })).queryByText('Flag the unpaid orders')).not.toBeInTheDocument());
    expect((router.state.location.search as { view?: string }).view).toBe('gateway');
  });

  it('links audit rows to the call inside its trace', async () => {
    await renderRoute('/audit');
    const links = await screen.findAllByRole('link', { name: /Open the trace of this/ });
    const call = links.map((l) => l.getAttribute('href')!).find((h) => h.includes('?call='));
    expect(call).toMatch(/^\/traces\/[^?]+\?call=aud_/);
  });
});
