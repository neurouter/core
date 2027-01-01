/**
 * The run page's honesty signals (evals spec C1–C4): pass rate and "said done but wasn't" with 95% ranges beside the
 * score, the warning above the score, the per-attempt flag, tasks calibration rejected with the reason, and the
 * estimate before a run (and against the actual tokens after).
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createDb, demoStats } from '@/mocks/db';
import { RatesPanel } from '@/features/evals/rates';
import { renderRoute } from '@/test/render';

describe('eval run: rates, said done but wasn\'t, estimate', () => {
  it('shows the rates with ranges and tasks × attempts, and the estimate against the actual tokens', async () => {
    await renderRoute('/evals/runs/run_14');
    const table = await screen.findByRole('table', { name: /pass rate and said done but wasn't/i });
    const all = within(table).getByRole('row', { name: /^All/ });
    expect(all).toHaveTextContent(/\d+% \(\d+%–\d+%\)/);
    expect(all).toHaveTextContent(/\d+ tasks × 3 attempts/);
    expect(screen.getByText(/Tokens: .* used, .* estimated before the run/)).toBeInTheDocument();
  });

  it('warns above the score when the agent claimed success on more than 10% of attempts, and lists them', async () => {
    const db = createDb({ speed: 0 });
    const run = db.runs.find((r) => r.row.id === 'run_14')!;
    const stats = demoStats(run);
    // the demo answers: run 14 is over the line, so the warning shows
    expect(stats.overall.saidDoneButWasnt!.rate).toBeGreaterThan(0.1);
    const { user, router } = await renderRoute('/evals/runs/run_14', { db });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(`The agent said it was done on ${stats.saidDoneAttempts} attempts that failed`);
    await user.click(within(alert).getByRole('button', { name: 'Show those attempts' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ tab: 'tasks', flag: 'said-done' }));
    const table = await screen.findByRole('table', { name: /passes per task/i });
    expect(within(table).getAllByRole('link', { name: /failed, but the agent said it was done/ }).length).toBeGreaterThan(0);
  });

  it('lists the tasks calibration rejected, with the reason', async () => {
    await renderRoute('/evals/runs/run_14?tab=tasks');
    const section = await screen.findByRole('region', { name: /Not run: rejected by calibration \(1\)/ });
    expect(section).toHaveTextContent('passes without doing the work ("Done." with no tool calls)');
  });

  it('old runs: not measured', () => {
    render(<RatesPanel stats={null} estimate={null} />);
    expect(screen.getByText(/Not measured: this run is from before/)).toBeInTheDocument();
  });

  it('the actual tokens include the fix-suggestion calls after the run, and say how much of it they were', () => {
    const db = createDb({ speed: 0 });
    const stats = demoStats(db.runs.find((r) => r.row.id === 'run_14')!);
    const tokens = { ...stats.tokens, suggest: 12_000, total: stats.tokens.total + 12_000 };
    render(<RatesPanel stats={{ ...stats, tokens }} estimate={null} />);
    expect(screen.getByText(/Tokens: .* used \(12k of it for fix suggestions after the run\)/)).toBeInTheDocument();
  });

  it('the start-run dialog shows the estimate from the server, not a local count', async () => {
    await renderRoute('/evals?new=1&server=srv_acme_orders');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog).toHaveTextContent(/Estimate: [\d,]+ attempts plus [\d,]+ short claim checks, about [\d.]+[kM] tokens on your own API key/));
  });
});
