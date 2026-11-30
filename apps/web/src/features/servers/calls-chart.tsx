import type { Timeseries } from '@/contract';
import { formatDate, formatNumber } from '@/lib/format';

const DAY = 86_400_000;

export interface CallsDay {
  t: string;
  tool: number;
  code: number;
}

/**
 * One entry per UTC day from `from` to `to` (days without calls are zeros), summing each mode's points by day.
 * A series may be missing (no script calls) or have gaps; the chart still shows every day of the range.
 */
export function callsByDay(data: Timeseries, range: { from: string; to: string }): CallsDay[] {
  const start = Math.floor(Date.parse(range.from) / DAY) * DAY;
  const end = Date.parse(range.to);
  const days: CallsDay[] = [];
  const index = new Map<number, CallsDay>();
  for (let t = start; t < end; t += DAY) {
    const d = { t: new Date(t).toISOString(), tool: 0, code: 0 };
    days.push(d);
    index.set(t, d);
  }
  for (const s of data.series) {
    const mode = s.key === 'code' ? 'code' : 'tool';
    for (const p of s.points) {
      const d = index.get(Math.floor(Date.parse(p.t) / DAY) * DAY);
      if (d) d[mode] += p.v ?? 0;
    }
  }
  return days;
}

const shortDate = (t: string) => formatDate(t).replace(/, \d{4}$/, '');

/** First, middle and last day labels, without repeats (two days used to read "Nov 29 · Nov 30 · Nov 30"). */
export function axisLabels(days: Pick<CallsDay, 't'>[]): string[] {
  const picks = [days[0], days[Math.floor((days.length - 1) / 2)], days[days.length - 1]].filter((d): d is CallsDay => !!d);
  return [...new Set(picks.map((d) => shortDate(d.t)))];
}

/**
 * Calls per day split by mode (prototype Main): stacked bars, tool mode blue below, inside-script
 * calls teal above. A visually hidden table carries the same numbers (spec §11).
 */
export function CallsChart({ days }: { days: CallsDay[] }) {
  const max = Math.max(1, ...days.map((d) => d.tool + d.code));
  const total = days.reduce((a, d) => a + d.tool + d.code, 0);
  const labels = axisLabels(days);
  return (
    <div className="flex flex-col gap-2">
      <div aria-hidden="true" className="flex h-[150px] items-end gap-1 border-b pb-0.5 sm:gap-2">
        {days.map((d) => (
          <div key={d.t} className="flex h-full min-w-0 flex-1 flex-col justify-end gap-0.5" title={`${formatDate(d.t)}: ${formatNumber(d.tool)} direct, ${formatNumber(d.code)} in scripts`}>
            {d.code ? <span className="block rounded-[3px] bg-mode-code" style={{ height: `${(d.code / max) * 140}px` }} /> : null}
            {d.tool ? <span className="block rounded-[3px] bg-mode-tool" style={{ height: `${(d.tool / max) * 140}px` }} /> : null}
          </div>
        ))}
      </div>
      <div aria-hidden="true" className="flex justify-between text-xs text-muted-foreground">
        {labels.map((l) => (
          <span key={l}>{l}</span>
        ))}
      </div>
      <table className="sr-only">
        <caption>Calls per day, {formatNumber(total)} in total</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Direct tool calls</th>
            <th scope="col">Inside scripts</th>
          </tr>
        </thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.t}>
              <th scope="row">{formatDate(d.t)}</th>
              <td>{d.tool}</td>
              <td>{d.code}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ChartLegend() {
  return (
    <>
      <span className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
        <span aria-hidden="true" className="size-2.5 rounded-[3px] bg-mode-tool" />
        Direct tool calls
      </span>
      <span className="inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
        <span aria-hidden="true" className="size-2.5 rounded-[3px] bg-mode-code" />
        Inside scripts
      </span>
    </>
  );
}
