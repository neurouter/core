import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type AdminKeyCreate, type AdminMcpPatch } from '@/contract';
import { apiFetch } from '@/lib/api-client';

/** The Admin MCP of the tab's organization (docs/admin-mcp.md): Settings → Agents, and the hand-off pages. */
export const adminMcpKeys = {
  view: ['admin-mcp'] as const,
  secretRequest: (id: string) => ['admin-mcp', 'secret-request', id] as const,
  keyReveal: (id: string) => ['admin-mcp', 'key-reveal', id] as const,
};

export const adminMcpQuery = () => queryOptions({ queryKey: adminMcpKeys.view, queryFn: ({ signal }) => apiFetch(api.adminMcp.get, { signal }) });

function useViewMutation<T>(fn: (v: T) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: adminMcpKeys.view }), qc.invalidateQueries({ queryKey: ['me'], exact: true })]) });
}

export const useUpdateAdminMcp = () => useViewMutation((body: AdminMcpPatch) => apiFetch(api.adminMcp.update, { body }));
export const useEmergencyStop = () => useViewMutation((body: { enabled: boolean; reason?: string }) => apiFetch(api.adminMcp.emergencyStop, { body }));
export const useRevokeAdminKey = () => useViewMutation((id: string) => apiFetch(api.adminMcp.revokeKey, { params: { id } }));
export const useRevokeAdminGrant = () => useViewMutation((id: string) => apiFetch(api.adminMcp.revokeGrant, { params: { id } }));

export function useCreateAdminKey() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (body: AdminKeyCreate) => apiFetch(api.adminMcp.createKey, { body }), onSuccess: () => qc.invalidateQueries({ queryKey: adminMcpKeys.view }) });
}

export const secretRequestQuery = (id: string) => queryOptions({ queryKey: adminMcpKeys.secretRequest(id), queryFn: ({ signal }) => apiFetch(api.secretRequests.get, { params: { id }, signal }), retry: false });

/** Saves the value with the console session (the agent never sees it), through the existing secret endpoint. */
export function useFulfilSecretRequest(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (p: { environmentId: string; name: string; value: string }) => apiFetch(api.environments.setSecret, { params: { id: p.environmentId, name: p.name }, body: { value: p.value } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: adminMcpKeys.secretRequest(id) }),
  });
}

export const keyRevealQuery = (id: string) => queryOptions({ queryKey: adminMcpKeys.keyReveal(id), queryFn: ({ signal }) => apiFetch(api.keyReveals.get, { params: { id }, signal }), retry: false });

export function useRevealKey(id: string) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: () => apiFetch(api.keyReveals.reveal, { params: { id } }), onSuccess: () => qc.invalidateQueries({ queryKey: adminMcpKeys.keyReveal(id) }) });
}
