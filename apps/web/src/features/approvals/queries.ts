import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/contract';
import { apiFetch } from '@/lib/api-client';

export const approvalKeys = { one: (id: string) => ['approvals', id] as const };

export const approvalQuery = (id: string) => queryOptions({ queryKey: approvalKeys.one(id), queryFn: ({ signal }) => apiFetch(api.approvals.get, { params: { id }, signal }) });

export function useDecideApproval(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { decision: 'approve' | 'decline'; planHash: string }) => apiFetch(api.approvals.decide, { params: { id }, body }),
    onSuccess: (data) => qc.setQueryData(approvalKeys.one(id), data),
  });
}
