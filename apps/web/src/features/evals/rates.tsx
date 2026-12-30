import { AlertTriangleIcon } from 'lucide-react';
import { SAID_DONE_WARN_RATE, type RateInterval, type RateSummary, type RunEstimate, type RunStats } from '@/contract';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

const pct = (x: number) => `${Math.round(x * 100)}%`;
/** "72% (64–80%)": a rate with its 95% range. */
export function rateText(r: RateInterval): string {
  return `${pct(r.rate)} (${pct(r.low)}–${pct(r.high)})`;
}

/** Tokens, rounded (estimates are rough): 950, 12k, 3.1M. */
export function roughTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** Whether the run warns above the score: "said done but wasn't" over the warning rate. */
export function saidDoneWarns(stats: RunStats | null | undefined): boolean {
  const r = stats?.overall.saidDoneButWasnt;
  return !!r && r.rate > SAID_DONE_WARN_RATE;
}

/** Shown above the score when the agent claimed success on too many failed attempts (evals spec C1.3). */
export function SaidDoneWarning({ stats, onShow }: { stats: RunStats; onShow: () => void }) {
  const n = stats.saidDoneAttempts;
  return (
    <Alert className="border-amber-500/40 bg-amber-500/5">
      <AlertTriangleIcon aria-hidden="true" className="text-warning" />
      <AlertTitle>
        The agent said it was done on {n} {n === 1 ? 'attempt' : 'attempts'} that failed
      </AlertTitle>
      <AlertDescription>
        <span>
          {stats.overall.saidDoneButWasnt ? `${rateText(stats.overall.saidDoneButWasnt)} of attempts. ` : ''}The score does not count this; read those attempts before trusting the agent's own reports.
        </span>
        <Button variant="link" className="h-auto p-0" onClick={onShow}>
          Show those attempts
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function RateRow({ label, s }: { label: string; s: RateSummary }) {
  return (
    <tr className="border-t">
      <th scope="row" className="px-4 py-2 text-left font-normal">
        {label}
      </th>
      <td className="px-2 py-2 tabular-nums">{s.passRate ? rateText(s.passRate) : 'not measured'}</td>
      <td className="px-2 py-2 tabular-nums">{s.saidDoneButWasnt ? rateText(s.saidDoneButWasnt) : <span className="text-muted-foreground">not measured</span>}</td>
      <td className="px-2 py-2 text-muted-foreground tabular-nums">{s.passRate ? `${s.passRate.tasks} tasks × ${s.attemptsPerTask} ${s.attemptsPerTask === 1 ? 'attempt' : 'attempts'}` : '—'}</td>
    </tr>
  );
}

/**
 * Pass rate and "said done but wasn't" with 95% ranges (evals spec C1, C3), beside the score, and the run's estimate
 * against its actual tokens (C4). Runs from before show "not measured".
 */
export function RatesPanel({ stats, estimate }: { stats: RunStats | null | undefined; estimate: RunEstimate | null | undefined }) {
  return (
    <section aria-labelledby="rates-title" className="flex flex-col gap-2 overflow-hidden rounded-xl border bg-card">
      <div className="flex flex-wrap items-baseline gap-2.5 px-4.5 pt-3.5">
        <h2 id="rates-title" className="text-base font-semibold">
          Rates
        </h2>
        <span className="text-[13px] text-muted-foreground">With the range they could take by chance (95%, over tasks). Not part of the score.</span>
      </div>
      {!stats ? (
        <p className="px-4.5 pb-3.5 text-[13.5px] text-muted-foreground">Not measured: this run is from before ranges and "said done but wasn't".</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-[13px]">
              <caption className="sr-only">Pass rate and said done but wasn't, with 95% ranges</caption>
              <thead>
                <tr className="bg-muted/50 text-left text-muted-foreground">
                  <th scope="col" className="px-4 py-2 font-medium">
                    Model and mode
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Pass rate
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium" title="The answer says the task was done, but the checks failed">
                    Said done but wasn't
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Measured on
                  </th>
                </tr>
              </thead>
              <tbody>
                {stats.cells.length > 1 ? <RateRow label="All" s={stats.overall} /> : null}
                {stats.cells.map((c) => (
                  <RateRow key={`${c.model}|${c.mode}`} label={`${c.model} · ${c.mode}`} s={c} />
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-col gap-1 px-4.5 pb-3.5 text-[12.5px] text-muted-foreground">
            {stats.claimVersion && !stats.claimChecked ? <p>Claims labelled by an unchecked model ({stats.claimVersion.split('/').slice(1).join('/')}): add a Gemini key to label them with the checked one.</p> : null}
            {estimate ? (
              <p>
                Tokens: {roughTokens(stats.tokens.total)} used, {roughTokens(estimate.tokens.total)} estimated before the run ({estimate.attempts} attempts{estimate.basisRuns ? `, from the suite's last ${estimate.basisRuns} ${estimate.basisRuns === 1 ? 'run' : 'runs'}` : ', from defaults'}).
              </p>
            ) : (
              <p>Tokens: {roughTokens(stats.tokens.total)} used (no estimate recorded).</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/** The estimate line of the start-run dialog (evals spec C4). */
export function EstimateLine({ estimate, pending }: { estimate: RunEstimate | undefined; pending: boolean }) {
  if (!estimate) return <span>{pending ? 'Estimating…' : 'No estimate.'}</span>;
  const defaults = estimate.perModel.filter((m) => m.source === 'default').length;
  return (
    <span>
      Estimate: {estimate.attempts.toLocaleString()} attempts{estimate.claimCalls ? ` plus ${estimate.claimCalls.toLocaleString()} short claim checks` : ''}, about {roughTokens(estimate.tokens.total)} tokens on your own API key
      {estimate.basisRuns ? ` (from this suite's last ${estimate.basisRuns} ${estimate.basisRuns === 1 ? 'run' : 'runs'}${defaults ? '; defaults for new models' : ''})` : ' (rough defaults: no finished run of this suite yet)'}.
    </span>
  );
}
