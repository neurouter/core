import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/contract';
import { apiFetch } from '@/lib/api-client';

/** A policy layer: the organization's, or one environment's (Cedar design §12). */
export type PolicyLayer = { scope: 'org' } | { scope: 'environment'; environmentId: string };

const layerKey = (l: PolicyLayer) => (l.scope === 'org' ? 'org' : l.environmentId);

export const policyKeys = {
  all: ['policies'] as const,
  set: (l: PolicyLayer) => ['policies', layerKey(l), 'set'] as const,
  revisions: (l: PolicyLayer) => ['policies', layerKey(l), 'revisions'] as const,
};

export const policySetQuery = (l: PolicyLayer) =>
  queryOptions({
    queryKey: policyKeys.set(l),
    queryFn: ({ signal }) => (l.scope === 'org' ? apiFetch(api.policies.getOrg, { signal }) : apiFetch(api.policies.getEnv, { params: { id: l.environmentId }, signal })),
  });

export const policyRevisionsQuery = (l: PolicyLayer) =>
  queryOptions({
    queryKey: policyKeys.revisions(l),
    queryFn: ({ signal }) => (l.scope === 'org' ? apiFetch(api.policies.orgRevisions, { query: { limit: 50 }, signal }) : apiFetch(api.policies.envRevisions, { params: { id: l.environmentId }, query: { limit: 50 }, signal })),
  });

/** Revert: publishes a copy of an older revision (validated again against today's builds). */
export function usePolicyRevert(l: PolicyLayer) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (rev: number) => {
      const body = { rev, message: `Revert to v${rev}` };
      return l.scope === 'org' ? apiFetch(api.policies.revertOrg, { body }) : apiFetch(api.policies.revertEnv, { params: { id: l.environmentId }, body });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: policyKeys.all }),
  });
}
