import { queryOptions } from '@tanstack/react-query';
import { api } from '@/contract';
import { apiFetch } from '@/lib/api-client';

export const metricsKeys = {
  overview: (f: object) => ['metrics', 'overview', f] as const,
  timeseries: (f: object) => ['metrics', 'timeseries', f] as const,
};

const DAY = 86_400_000;

/**
 * The last `days` calendar days (UTC, today included): from the start of the day `days - 1` days ago to now.
 * The server buckets days from `from` floored to UTC midnight, so this range gives exactly `days` buckets.
 */
export function dayRange(days: number, now: number): { from: string; to: string } {
  const start = Math.floor(now / DAY) * DAY - (days - 1) * DAY;
  return { from: new Date(start).toISOString(), to: new Date(now).toISOString() };
}

export const overviewQuery = (f: { serverId?: string; from?: string; to?: string }) => queryOptions({ queryKey: metricsKeys.overview(f), queryFn: ({ signal }) => apiFetch(api.metrics.overview, { query: f, signal }) });

/**
 * Calls per day split by mode (tool vs script) over `range`. Without a range the server answers its default
 * window (one day), which drew two points under a "Last 14 days" title and totals that did not match the
 * 14-day KPI next to it (0.5.0 staging).
 */
/** Failed calls per day and mode (status other than ok): the same calls the overview's error rate counts. */
export const errorsByModeQuery = (serverId: string | undefined, range: { from: string; to: string }) =>
  queryOptions({
    queryKey: metricsKeys.timeseries({ serverId, metric: 'errors', ...range }),
    queryFn: ({ signal }) => apiFetch(api.metrics.timeseries, { query: { serverId, metric: 'errors', bucket: 'day', groupBy: 'mode', ...range }, signal }),
  });

export const callsByModeQuery = (serverId: string | undefined, range: { from: string; to: string }) =>
  queryOptions({
    queryKey: metricsKeys.timeseries({ serverId, metric: 'calls', ...range }),
    queryFn: ({ signal }) => apiFetch(api.metrics.timeseries, { query: { serverId, metric: 'calls', bucket: 'day', groupBy: 'mode', ...range }, signal }),
  });
