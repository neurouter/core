/**
 * "Test connection" without a tool (0.5.1): a HEAD request to the base URL says whether the API is there. It is OK
 * only for answers that a live API base gives (2xx, 3xx, 401/403: there but wants a credential, 405: HEAD not
 * allowed); 404, 400 and other client errors usually mean a wrong base path, and 5xx a failing upstream. The detail
 * always says what was probed.
 */
export function probeVerdict(url: string, status: number): { ok: boolean; detail: string } {
  const ok = (status >= 200 && status < 400) || status === 401 || status === 403 || status === 405;
  const where = `HEAD ${url} answered ${status}`;
  if (ok) return { ok, detail: status === 401 || status === 403 ? `${where}: the API is reachable and asks for a credential.` : `${where}: the API is reachable.` };
  if (status === 404) return { ok, detail: `${where}: nothing at that path. Check the base URL (it usually ends where the API's paths start, e.g. /api/v3).` };
  if (status >= 500) return { ok, detail: `${where}: the API failed.` };
  return { ok, detail: `${where}: check the base URL.` };
}

/**
 * "Test connection" on a GraphQL environment: a POST of `{ __typename }` to the URL tool calls post to (the base URL
 * plus the endpoint path, unless the base URL already ends with it). Same OK rule as {@link probeVerdict}, except
 * 405: a GraphQL endpoint takes POST, so 405 there (like 404) means calls will fail. The probe sends no credential,
 * so 401/403 prove the endpoint exists; they say nothing about the configured credential.
 */
export function graphqlProbeVerdict(callUrl: string, status: number): { ok: boolean; detail: string } {
  const ok = (status >= 200 && status < 400) || status === 401 || status === 403;
  const where = `POST { __typename } to ${callUrl} answered ${status}`;
  if (ok) return { ok, detail: status === 401 || status === 403 ? `${where}: the GraphQL endpoint is reachable and asks for a credential.` : `${where}: the GraphQL endpoint is reachable.` };
  if (status === 404 || status === 405) return { ok, detail: `${where}: no GraphQL endpoint at ${callUrl}. Tool calls post there: set the base URL to the endpoint URL.` };
  if (status >= 500) return { ok, detail: `${where}: the API failed.` };
  return { ok, detail: `${where}: check the base URL.` };
}
