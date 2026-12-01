import type { UpstreamAuthDescriptor } from './runtime-config.js';

/** True when anyone who can sign in to the API may connect (no Neurouter account), see `EnvAccess`. */
export function isCustomerAccess(auth: Pick<UpstreamAuthDescriptor, 'type' | 'access'> | null | undefined): boolean {
  return auth?.type === 'login_exchange' && auth.access === 'customers';
}

/**
 * Where a user (re)connects their own account for an environment with per-user upstream sign-in: customers on
 * the customer sign-in page (no Neurouter session), members on the console's Connect page.
 */
export function upstreamConnectUrl(publicUrl: string, environmentId: string, auth: Pick<UpstreamAuthDescriptor, 'type' | 'access'> | null | undefined): string {
  return isCustomerAccess(auth) ? `${publicUrl}/oauth/customer/${environmentId}/connect` : `${publicUrl}/oauth/upstream/${environmentId}/connect`;
}

/**
 * The sign-in link for one user (URL elicitation, MCP 2025-11-25): the page checks that whoever signs in is that
 * user (spec: bind the elicitation to the user who started it). The user id is an internal id, not a secret.
 */
export function signInLinkFor(connectUrl: string, userId: string): string {
  const u = new URL(connectUrl);
  u.searchParams.set('for', userId);
  return u.toString();
}
