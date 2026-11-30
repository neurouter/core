import { queryOptions } from '@tanstack/react-query';
import { api } from '@/contract';
import { apiFetch, setCsrfToken } from '@/lib/api-client';
import { setTenantSlug } from '@/lib/tenant';

export const authKeys = {
  me: ['me'] as const,
  badges: ['me', 'badges'] as const,
  config: ['auth', 'config'] as const,
  entitlements: ['me', 'entitlements'] as const,
};

/** `/api/me`: staleTime 5 min, refetch on focus; keeps the CSRF token current. */
export function meQueryOptions() {
  return queryOptions({
    queryKey: authKeys.me,
    queryFn: async ({ signal }) => {
      const me = await apiFetch(api.me.get, { signal });
      setCsrfToken(me.csrfToken);
      // the tab keeps the organization the server resolved (header, session or only membership)
      setTenantSlug(me.tenant?.slug ?? null);
      return me;
    },
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: true,
  });
}

/** Sidebar counts (`inboxOpen`, `evalsRunning`), polled every 30 s. */
export function badgesQueryOptions() {
  return queryOptions({
    queryKey: authKeys.badges,
    queryFn: ({ signal }) => apiFetch(api.me.badges, { signal }),
    staleTime: 15_000,
    refetchInterval: 30_000,
  });
}

export function authConfigQueryOptions() {
  return queryOptions({
    queryKey: authKeys.config,
    queryFn: ({ signal }) => apiFetch(api.auth.config, { signal }),
    staleTime: 5 * 60_000,
  });
}

/**
 * What the organization's plan includes (code mode, resource limits with counts, upgrade link). A self-hosted
 * install reports everything available and nothing limited. Refetched on mount: counts change with every create.
 */
export function entitlementsQueryOptions() {
  return queryOptions({
    queryKey: authKeys.entitlements,
    queryFn: ({ signal }) => apiFetch(api.me.entitlements, { signal }),
    staleTime: 0,
  });
}
