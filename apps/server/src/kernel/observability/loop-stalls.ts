/**
 * Logs event-loop stalls of the request thread (R-04): a timer that should fire every `intervalMs` but fires
 * `thresholdMs` or more late means nothing on this thread ran in that time (no request answered, no log line,
 * /readyz unanswered), whatever held it: synchronous work here, or a CPU quota that other threads used up.
 * Logged once the loop runs again, with how long it was held, so a gap in the logs gets a line that names it.
 * Returns a stop function.
 */
export function watchLoopStalls(log: { warn: (o: object, m: string) => void }, opts: { thresholdMs?: number; intervalMs?: number; now?: () => number } = {}): () => void {
  const threshold = opts.thresholdMs ?? 1000;
  const interval = opts.intervalMs ?? 250;
  const now = opts.now ?? (() => performance.now());
  let last = now();
  const timer = setInterval(() => {
    const t = now();
    const late = t - last - interval;
    last = t;
    if (late >= threshold) log.warn({ stallMs: Math.round(late) }, 'event loop stalled: this replica answered nothing for this long');
  }, interval);
  timer.unref();
  return () => clearInterval(timer);
}
