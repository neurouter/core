import { keepPreviousData, queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api, type OverlayDraft, type OverlayPatchOp, type OverlayPublish } from '@/contract';
import { ApiError, apiFetch } from '@/lib/api-client';
import { serverKeys } from '@/features/servers/queries';

export type ToolFilters = { q?: string; visibility?: 'visible' | 'hidden' | 'all'; kind?: 'read' | 'write'; pinned?: boolean; modified?: boolean };

export const toolKeys = {
  list: (serverId: string, f: ToolFilters) => ['tools', serverId, 'list', f] as const,
  detail: (toolId: string) => ['tools', 'detail', toolId] as const,
  usage: (toolId: string) => ['tools', 'detail', toolId, 'usage'] as const,
  search: (serverId: string, q: string, env?: string) => ['tools', serverId, 'search', q, env ?? null] as const,
  searchAll: (q: string) => ['tools', 'search-all', q] as const,
  draft: (serverId: string) => ['overlay', serverId, 'draft'] as const,
  versions: (serverId: string) => ['overlay', serverId, 'versions'] as const,
  version: (id: string) => ['overlay', 'version', id] as const,
  diff: (serverId: string, from: string, to: string) => ['overlay', serverId, 'diff', from, to] as const,
  preview: (serverId: string, tool: string, ops: unknown) => ['overlay', serverId, 'preview', tool, ops] as const,
  byKey: (serverId: string, key: string, environmentId?: string) => ['tools', serverId, 'by-key', key, environmentId ?? null] as const,
  impact: (serverId: string, ops: unknown, pinTo: unknown) => ['overlay', serverId, 'impact', ops, pinTo] as const,
  searchPreview: (serverId: string, queries: string[], toolKey: string | undefined, ops: unknown) => ['overlay', serverId, 'search-preview', queries, toolKey ?? null, ops] as const,
  selectors: (serverId: string) => ['overlay', serverId, 'selectors'] as const,
  validate: (serverId: string, yaml: string) => ['overlay', serverId, 'validate', yaml] as const,
};

/**
 * What this tab did to the draft, per QueryClient (one per tab; tests get a fresh one): ETags it saved itself, and a
 * marker after a discard, publish or revert (those do not return the new ETag). A refetch that lands on another ETag
 * means someone else edited the draft.
 */
interface OwnDraftState {
  etags: Set<string>;
  pending: Map<string, number>;
}
const ownState = new WeakMap<QueryClient, OwnDraftState>();
const own = (qc: QueryClient): OwnDraftState => {
  let st = ownState.get(qc);
  if (!st) ownState.set(qc, (st = { etags: new Set(), pending: new Map() }));
  return st;
};
export const rememberOwnEtag = (qc: QueryClient, etag: string) => {
  own(qc).etags.add(etag);
};
export const isOwnEtag = (qc: QueryClient, etag: string) => own(qc).etags.has(etag);
export const expectOwnDraftChange = (qc: QueryClient, serverId: string) => {
  own(qc).pending.set(serverId, Date.now() + 10_000);
};
/** True once, within 10 s of an own discard, publish or revert: the next ETag change is this tab's. */
export const consumeOwnDraftChange = (qc: QueryClient, serverId: string) => {
  const until = own(qc).pending.get(serverId);
  own(qc).pending.delete(serverId);
  return until !== undefined && until > Date.now();
};

export const toolsQuery = (serverId: string, f: ToolFilters = {}) =>
  queryOptions({ queryKey: toolKeys.list(serverId, f), queryFn: ({ signal }) => apiFetch(api.tools.list, { params: { id: serverId }, query: { ...f, limit: 200 }, signal }), placeholderData: keepPreviousData });

export const toolQuery = (toolId: string) => queryOptions({ queryKey: toolKeys.detail(toolId), queryFn: ({ signal }) => apiFetch(api.tools.get, { params: { id: toolId }, signal }) });
export const toolUsageQuery = (toolId: string) => queryOptions({ queryKey: toolKeys.usage(toolId), queryFn: ({ signal }) => apiFetch(api.metrics.toolUsage, { params: { id: toolId }, signal }) });

export const toolSearchQuery = (serverId: string, q: string, environmentId?: string) =>
  queryOptions({ queryKey: toolKeys.search(serverId, q, environmentId), queryFn: ({ signal }) => apiFetch(api.tools.search, { params: { id: serverId }, query: { q, environmentId }, signal }), enabled: q.trim().length > 1 });

export const toolSearchAllQuery = (q: string) => queryOptions({ queryKey: toolKeys.searchAll(q), queryFn: ({ signal }) => apiFetch(api.tools.searchAll, { query: { q, limit: 8 }, signal }), enabled: q.trim().length > 1 });

export const draftQuery = (serverId: string) => queryOptions({ queryKey: toolKeys.draft(serverId), queryFn: ({ signal }) => apiFetch(api.overlays.getDraft, { params: { id: serverId }, signal }) });
/** The draft, refetched every 15 s while a page that edits it is open (the "edited by someone else" banner). */
export const watchedDraftQuery = (serverId: string) => queryOptions({ ...draftQuery(serverId), refetchInterval: 15_000 });

/** A tool by its stable key (the server's latest build unless an environment is given): survives publishes (L1). */
export const toolByKeyQuery = (serverId: string, key: string, environmentId?: string) =>
  queryOptions({ queryKey: toolKeys.byKey(serverId, key, environmentId), queryFn: ({ signal }) => apiFetch(api.tools.byKey, { params: { id: serverId }, query: { key, ...(environmentId ? { environmentId } : {}) }, signal }) });

export const overlayImpactQuery = (serverId: string, ops: OverlayPatchOp[] = [], pinTo?: string[]) =>
  queryOptions({ queryKey: toolKeys.impact(serverId, ops, pinTo ?? null), queryFn: ({ signal }) => apiFetch(api.overlays.impact, { params: { id: serverId }, body: { ops, ...(pinTo ? { pinTo } : {}) }, signal }), placeholderData: keepPreviousData });

export const searchPreviewQuery = (serverId: string, queries: string[], toolKey?: string, ops: OverlayPatchOp[] = []) =>
  queryOptions({
    queryKey: toolKeys.searchPreview(serverId, queries, toolKey, ops),
    queryFn: ({ signal }) => apiFetch(api.overlays.searchPreview, { params: { id: serverId }, body: { queries, ops, ...(toolKey ? { toolKey } : {}) }, signal }),
    enabled: queries.length > 0,
    placeholderData: keepPreviousData,
  });

export const selectorsQuery = (serverId: string) => queryOptions({ queryKey: toolKeys.selectors(serverId), queryFn: ({ signal }) => apiFetch(api.overlays.selectors, { params: { id: serverId }, signal }), staleTime: 60_000 });

export const validateYamlQuery = (serverId: string, yaml: string) =>
  queryOptions({ queryKey: toolKeys.validate(serverId, yaml), queryFn: ({ signal }) => apiFetch(api.overlays.validate, { body: { serverId, yaml }, signal }), placeholderData: keepPreviousData });
export const versionsQuery = (serverId: string) => queryOptions({ queryKey: toolKeys.versions(serverId), queryFn: ({ signal }) => apiFetch(api.overlays.versions, { params: { id: serverId }, query: { limit: 50 }, signal }) });
export const versionQuery = (id: string) => queryOptions({ queryKey: toolKeys.version(id), queryFn: ({ signal }) => apiFetch(api.overlays.getVersion, { params: { id }, signal }) });
export const overlayDiffQuery = (serverId: string, from: string, to: string) =>
  queryOptions({ queryKey: toolKeys.diff(serverId, from, to), queryFn: ({ signal }) => apiFetch(api.overlays.diff, { params: { id: serverId }, query: { from, to }, signal }) });

export const overlayPreviewQuery = (serverId: string, toolName: string, ops: OverlayPatchOp[] = []) =>
  queryOptions({
    queryKey: toolKeys.preview(serverId, toolName, ops),
    queryFn: ({ signal }) => apiFetch(api.overlays.preview, { params: { id: serverId }, body: { toolName, ops }, signal }),
    placeholderData: keepPreviousData,
  });

function invalidateOverlay(qc: ReturnType<typeof useQueryClient>, serverId: string) {
  void qc.invalidateQueries({ queryKey: ['overlay', serverId] });
  void qc.invalidateQueries({ queryKey: ['tools'] });
  void qc.invalidateQueries({ queryKey: serverKeys.detail(serverId) });
}

/**
 * Patches the overlay draft with `If-Match`. On 409 `draft_conflict` it refetches the draft and
 * re-applies the pending ops once (frontend spec §17.2), then gives up with the error.
 */
/**
 * Patch ops, or a function that builds them: called with `fresh: false` first, and again with `fresh: true` after a
 * draft conflict (someone else saved), so ops that carry a whole field (`set response`) are rebuilt from the current
 * draft instead of resending a stale value.
 */
export type PatchInput = OverlayPatchOp[] | ((fresh: boolean) => OverlayPatchOp[] | Promise<OverlayPatchOp[]>);

export function usePatchDraft(serverId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: PatchInput) => {
      const opsFor = async (fresh: boolean) => (typeof input === 'function' ? input(fresh) : input);
      const send = (ops: OverlayPatchOp[], etag?: string) => apiFetch(api.overlays.updateDraft, { params: { id: serverId }, body: { ops }, headers: etag ? { 'if-match': etag } : {} });
      const cached = qc.getQueryData<OverlayDraft>(toolKeys.draft(serverId));
      try {
        return await send(await opsFor(false), cached?.etag);
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'draft_conflict')) throw err;
        const fresh = await qc.fetchQuery({ ...draftQuery(serverId), staleTime: 0 });
        return send(await opsFor(true), fresh.etag);
      }
    },
    onSuccess: (draft) => {
      rememberOwnEtag(qc, draft.etag);
      qc.setQueryData(toolKeys.draft(serverId), draft);
      invalidateOverlay(qc, serverId);
    },
  });
}

/**
 * Replaces the draft YAML (the Edit YAML tab) with `If-Match: etag`. No automatic retry on 409: the caller shows the
 * three-way conflict view. 422 (YAML that does not parse) leaves the draft as it was.
 */
export function useSaveDraftYaml(serverId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ yaml, etag }: { yaml: string; etag: string }) => apiFetch(api.overlays.updateDraft, { params: { id: serverId }, body: { yaml }, headers: { 'if-match': etag } }),
    onSuccess: (draft) => {
      rememberOwnEtag(qc, draft.etag);
      qc.setQueryData(toolKeys.draft(serverId), draft);
      invalidateOverlay(qc, serverId);
    },
  });
}

export function useDiscardDraft(serverId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch(api.overlays.discardDraft, { params: { id: serverId } }),
    onSuccess: () => {
      expectOwnDraftChange(qc, serverId);
      invalidateOverlay(qc, serverId);
    },
  });
}

export function usePublish(serverId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: OverlayPublish) => {
      const draft = qc.getQueryData<OverlayDraft>(toolKeys.draft(serverId));
      const etag = draft?.etag;
      const expectedRev = body.expectedRev !== undefined ? body.expectedRev : draft ? (draft.basedOnRev ?? 0) : undefined;
      return apiFetch(api.overlays.publish, { params: { id: serverId }, body: { ...body, ...(expectedRev !== undefined ? { expectedRev } : {}) }, headers: etag ? { 'if-match': etag } : {} });
    },
    onSuccess: () => {
      expectOwnDraftChange(qc, serverId);
      invalidateOverlay(qc, serverId);
      void qc.invalidateQueries({ queryKey: ['environments', serverId] });
    },
  });
}

/** Publishes an older revision again. The draft is kept and rebased by default; `expectedRev` guards against a publish in between. */
export function useRevert(serverId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: number | { toRev: number; expectedRev?: number | null; message?: string; keepDraft?: boolean }) => {
      const b = typeof v === 'number' ? { toRev: v } : v;
      return apiFetch(api.overlays.revert, { params: { id: serverId }, body: { message: `Revert to v${b.toRev}`, ...b } });
    },
    onSuccess: () => {
      expectOwnDraftChange(qc, serverId);
      invalidateOverlay(qc, serverId);
      void qc.invalidateQueries({ queryKey: ['environments', serverId] });
    },
  });
}
