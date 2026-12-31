import { keepPreviousData, queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type EvalRunCreate } from '@/contract';
import { ApiError, apiFetch } from '@/lib/api-client';

export const evalKeys = {
  runs: (f: object) => ['evals', 'runs', f] as const,
  run: (id: string) => ['evals', 'run', id] as const,
  suggestions: (runId: string) => ['evals', 'run', runId, 'suggestions'] as const,
  search: (f: object) => ['evals', 'suggestions', f] as const,
  compare: (base: string, head: string) => ['evals', 'compare', base, head] as const,
  suites: (serverId: string) => ['evals', 'suites', serverId] as const,
  taskRun: (runId: string, taskRunId: string) => ['evals', 'run', runId, 'task-run', taskRunId] as const,
  suite: (id: string) => ['evals', 'suite', id] as const,
  estimate: (body: EvalRunCreate) => ['evals', 'estimate', body] as const,
};

export const runsQuery = (f: { serverId?: string } = {}) =>
  queryOptions({
    queryKey: evalKeys.runs(f),
    queryFn: ({ signal }) => apiFetch(api.evals.runs, { query: { ...f, limit: 50 }, signal }),
    placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.data?.items.some((r) => r.status === 'running' || r.status === 'queued') ? 2000 : false),
  });

/** Run detail, polled every 2 s while running (spec §8). */
export const runQuery = (id: string) =>
  queryOptions({ queryKey: evalKeys.run(id), queryFn: ({ signal }) => apiFetch(api.evals.run, { params: { id }, signal }), refetchInterval: (q) => (q.state.data && (q.state.data.status === 'running' || q.state.data.status === 'queued') ? 2000 : false) });

export const suggestionsQuery = (runId: string) =>
  queryOptions({ queryKey: evalKeys.suggestions(runId), queryFn: ({ signal }) => apiFetch(api.suggestions.list, { params: { id: runId }, signal }), refetchInterval: (q) => (q.state.data?.items.some((s) => s.status === 'verifying') ? 1000 : false) });

export const suggestionSearchQuery = (f: { serverId?: string; toolName?: string; status?: 'proposed' | 'verifying' | 'verified' | 'applied' | 'dismissed' }) =>
  queryOptions({ queryKey: evalKeys.search(f), queryFn: ({ signal }) => apiFetch(api.suggestions.search, { query: { ...f, limit: 20 }, signal }) });

export const compareQuery = (base: string, head: string) => queryOptions({ queryKey: evalKeys.compare(base, head), queryFn: ({ signal }) => apiFetch(api.evals.compare, { query: { base, head }, signal }) });
export const suitesQuery = (serverId: string) => queryOptions({ queryKey: evalKeys.suites(serverId), queryFn: ({ signal }) => apiFetch(api.evals.suites, { params: { id: serverId }, signal }) });
/** A suite with its tasks (and each task's calibration: why a rejected task is not run). */
export const suiteQuery = (id: string) => queryOptions({ queryKey: evalKeys.suite(id), queryFn: ({ signal }) => apiFetch(api.evals.suite, { params: { id }, signal }) });
/** What a run would cost before it starts (evals spec C4): attempts and tokens; nothing is started. */
export const estimateQuery = (body: EvalRunCreate) =>
  queryOptions({ queryKey: evalKeys.estimate(body), queryFn: ({ signal }) => apiFetch(api.evals.estimateRun, { body, signal }), placeholderData: keepPreviousData, staleTime: 30_000, retry: false });
export const taskRunQuery = (runId: string, taskRunId: string) => queryOptions({ queryKey: evalKeys.taskRun(runId, taskRunId), queryFn: ({ signal }) => apiFetch(api.evals.taskRun, { params: { id: runId, taskRunId }, signal }) });

/**
 * The message the console shows when a run cannot start. A real-API environment without the opt-in (422
 * `live_upstream_opt_in`) gets a sentence about the dialog's checkbox instead of the API's `live` wording.
 */
export function runStartError(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Could not start the run';
  if (err.fieldErrors.some((f) => f.code === 'live_upstream_opt_in'))
    return 'This environment calls the real API. Tick "Run against the real API" to run the agents against it, or pick the mock environment.';
  return err.detail ?? err.title;
}

export function useCreateRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: EvalRunCreate) => apiFetch(api.evals.createRun, { body }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['evals'] });
      void qc.invalidateQueries({ queryKey: ['me', 'badges'] });
    },
  });
}

export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (id: string) => apiFetch(api.evals.cancelRun, { params: { id } }), onSuccess: () => qc.invalidateQueries({ queryKey: ['evals'] }) });
}

export function useVerifySuggestion() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (id: string) => apiFetch(api.suggestions.verify, { params: { id } }), onSuccess: () => qc.invalidateQueries({ queryKey: ['evals'] }) });
}

/** The cost of "Generate 5 test tasks for this tool" (evals spec C5.5), fetched before anything starts. */
export const suggestionTasksEstimateQuery = (id: string) =>
  queryOptions({ queryKey: ['evals', 'suggestion', id, 'tasks-estimate'] as const, queryFn: ({ signal }) => apiFetch(api.suggestions.estimateTasks, { params: { id }, signal }), staleTime: 30_000, retry: false });

/**
 * "Generate 5 test tasks for this tool": starts a job (202) that writes the tasks, runs them on the published build and
 * on the suggestion, and updates its result; polls `jobs.get` until it ends.
 */
export function useGenerateSuggestionTasks(opts: { pollMs?: number } = {}) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const job = await apiFetch(api.suggestions.generateTasks, { params: { id } });
      for (let i = 0; i < 600; i++) {
        const j = await apiFetch(api.jobs.get, { params: { id: job.jobId } });
        if (j.status === 'succeeded') return;
        if (j.status === 'failed') throw new Error(typeof j.problem?.detail === 'string' ? j.problem.detail : (j.error ?? 'Generating test tasks failed'));
        await new Promise((r) => setTimeout(r, opts.pollMs ?? 1000));
      }
      throw new Error('Still running; the suggestion updates when the test tasks have run');
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['evals'] }),
  });
}

/** Apply as overlay: patches the server's overlay draft (mode draft) and invalidates it. */
export function useApplySuggestion(serverId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, mode = 'draft' }: { id: string; mode?: 'draft' | 'publish' }) => apiFetch(api.suggestions.apply, { params: { id }, body: { mode } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['evals'] });
      void qc.invalidateQueries({ queryKey: ['overlay', serverId] });
      void qc.invalidateQueries({ queryKey: ['tools'] });
      void qc.invalidateQueries({ queryKey: ['servers'] });
    },
  });
}

export function useDismissSuggestion() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (id: string) => apiFetch(api.suggestions.dismiss, { params: { id } }), onSuccess: () => qc.invalidateQueries({ queryKey: ['evals'] }) });
}
