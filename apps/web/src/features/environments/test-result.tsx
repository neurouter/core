import type { ReactNode } from 'react';
import { TriangleAlertIcon } from 'lucide-react';
import type { EnvTestResult } from '@/contract';
import { formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';

/** A Test connection result's outcome; a server before 0.5.2 sends only `ok`. */
export function testOutcome(r: Pick<EnvTestResult, 'ok' | 'outcome'>): 'ok' | 'warning' | 'fail' {
  return r.outcome ?? (r.ok ? 'ok' : 'fail');
}

const TONE = { ok: 'text-success', warning: 'text-warning', fail: 'text-destructive' } as const;

/**
 * One Test connection result line (environment editor and import wizard): green when the API answered as expected,
 * amber for a warning (reachable, but the probe could not show that calls will work), red for a failure. The
 * detail says what was probed.
 */
export function TestResultStatus({ result, okLabel, failLabel, className, children }: { result: EnvTestResult; okLabel: string; failLabel: string; className?: string; children?: ReactNode }) {
  const outcome = testOutcome(result);
  const label = outcome === 'ok' ? `${okLabel} in ${formatDuration(result.latencyMs)}` : outcome === 'warning' ? `Reachable in ${formatDuration(result.latencyMs)}, with a warning` : failLabel;
  return (
    <span role="status" data-outcome={outcome} className={cn(TONE[outcome], className)}>
      {outcome === 'warning' ? <TriangleAlertIcon aria-hidden="true" className="mr-1 inline size-3.5 align-[-2px]" /> : null}
      {label}
      {result.detail ? ` · ${result.detail}` : ''}
      {children}
    </span>
  );
}
