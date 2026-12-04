/** A Test connection verdict: `ok` stays true for a warning (the API is reachable), so older clients show it as OK. */
export interface ProbeVerdict {
  ok: boolean;
  outcome: 'ok' | 'warning' | 'fail';
  detail: string;
}

const pass = (detail: string): ProbeVerdict => ({ ok: true, outcome: 'ok', detail });
const fail = (detail: string): ProbeVerdict => ({ ok: false, outcome: 'fail', detail });
const CREDENTIAL = 'asks for a credential (the probe sends none, so this says nothing about the configured one)';

/**
 * "Test connection" on a REST environment (0.5.2): a GET of a real read operation from the build (see
 * `probeOperation` in the data plane), at the URL a call to it uses. Reachable (OK): 2xx, 3xx, 401/403 (there,
 * wants a credential) and other 4xx (the operation answered; the probe sends no arguments). A 404 fails: the
 * operation is in the spec, so a 404 means the base URL does not point where the spec's paths start. 5xx fails.
 */
export function operationProbeVerdict(url: string, status: number, operation: string, call?: { baseUrl: string; pathTemplate: string }): ProbeVerdict {
  const where = `GET ${url} (${operation}) answered ${status}`;
  if (status >= 200 && status < 400) return pass(`${where}: the API is reachable.`);
  if (status === 401 || status === 403) return pass(`${where}: the API is reachable and ${CREDENTIAL}.`);
  if (status === 404) {
    // the official Stripe spec's paths start with /v1, so a base URL ending in /v1 calls /v1/v1/...
    const first = call?.pathTemplate.split('/').filter(Boolean)[0];
    const base = call?.baseUrl.replace(/\/+$/, '');
    if (first && !first.includes('{') && base?.endsWith(`/${first}`)) return fail(`${where}: the spec's paths already start with /${first}, so the base URL should not end with it. Try ${base.slice(0, -first.length - 1)}.`);
    return fail(`${where}: ${operation} is in the spec but not at that URL. Check the base URL (it usually ends where the spec's paths start, e.g. /api/v3).`);
  }
  if (status >= 500) return fail(`${where}: the API failed.`);
  return pass(`${where}: the API is reachable (the probe sends no arguments).`);
}

/**
 * "Test connection" when the operation answered 2xx with an error in its body (Slack: 200 `{"ok": false, "error":
 * "not_authed"}`). The API is reachable; an auth error is expected (the probe sends no credential), any other error is
 * a warning that names it.
 */
export function probeBodyErrorVerdict(url: string, status: number, operation: string, err: { code: string | null; status: number }): ProbeVerdict {
  const where = `GET ${url} (${operation}) answered ${status} with the error ${err.code ?? '(no code)'}`;
  if (err.status === 401 || err.status === 403) return pass(`${where}: the API is reachable and ${CREDENTIAL}.`);
  return { ok: true, outcome: 'warning', detail: `${where}: the API is reachable, but the probe's call failed (it sends no arguments). Check that tool calls work.` };
}

/**
 * "Test connection" on a REST environment whose build has no read operation the probe can call: a HEAD request to
 * the base URL. OK for 2xx, 3xx, 401/403 and 405 (HEAD not allowed). A 404 is a warning, not a failure: many APIs
 * have nothing at the base path itself (`https://petstore3.swagger.io/api/v3`), so it proves the host answers, not that
 * calls will. 5xx and other client errors fail. The detail always says what was probed.
 */
export function probeVerdict(url: string, status: number): ProbeVerdict {
  const where = `HEAD ${url} answered ${status}`;
  if ((status >= 200 && status < 400) || status === 405) return pass(`${where}: the API is reachable.`);
  if (status === 401 || status === 403) return pass(`${where}: the API is reachable and ${CREDENTIAL}.`);
  if (status === 404) return { ok: true, outcome: 'warning', detail: `${where}: reachable; the base path itself answers 404. The spec has no GET operation without required parameters to try, so check that tool calls work.` };
  if (status >= 500) return fail(`${where}: the API failed.`);
  return fail(`${where}: check the base URL.`);
}

/**
 * "Test connection" on a GraphQL environment: a POST of `{ __typename }` to the URL tool calls post to (the base URL
 * plus the endpoint path, unless the base URL already ends with it). OK for 2xx, 3xx and 401/403; 404 or 405 (a
 * GraphQL endpoint takes POST) mean calls will fail. The probe sends no credential, so 401/403 prove the endpoint
 * exists; they say nothing about the configured credential.
 */
export function graphqlProbeVerdict(callUrl: string, status: number): ProbeVerdict {
  const where = `POST { __typename } to ${callUrl} answered ${status}`;
  if (status >= 200 && status < 400) return pass(`${where}: the GraphQL endpoint is reachable.`);
  if (status === 401 || status === 403) return pass(`${where}: the GraphQL endpoint is reachable and asks for a credential.`);
  if (status === 404 || status === 405) return fail(`${where}: no GraphQL endpoint at ${callUrl}. Tool calls post there: set the base URL to the endpoint URL.`);
  if (status >= 500) return fail(`${where}: the API failed.`);
  return fail(`${where}: check the base URL.`);
}
