import { TokenEndpointError } from '../http/credentials.js';
import { InvokeError } from '../http/invoker.js';

/**
 * What a failed upstream step was, for an exception that escaped routing, credential resolution or the invoke:
 * - `invoke`: the network (the HTTP invoker's own failures, and network-shaped errors from outside it, e.g. a token
 *   endpoint that resets the connection) — reported as before, upstream/transport with a retry hint;
 * - `credential_rejected`: the token endpoint answered 4xx to the environment's client credentials;
 * - `internal`: anything else, and every exception on the mock path (no network is involved there).
 */
export type CallFailure = { kind: 'invoke'; error: InvokeError } | { kind: 'credential_rejected'; status: number; message: string } | { kind: 'internal'; detail: string };

/** Node/undici network error codes (`err.code` or `err.cause.code`). */
const NETWORK_CODE = /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|UND_ERR_\w+)$/;

const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 300);

/** `blocked` (outbound policy), `transport` (the network), or null; walks `cause` a few levels. */
function networkKind(err: unknown): 'blocked' | 'transport' | null {
  let e: unknown = err;
  for (let i = 0; i < 4 && e && typeof e === 'object'; i++) {
    const o = e as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (o.name === 'SsrfError' || o.code === 'EBLOCKED') return 'blocked';
    if (o.name === 'AbortError' || o.name === 'TimeoutError') return 'transport';
    if (typeof o.code === 'string' && NETWORK_CODE.test(o.code)) return 'transport';
    if (o.name === 'TypeError' && o.message === 'fetch failed') return 'transport';
    e = o.cause;
  }
  return null;
}

export function classifyCallFailure(err: unknown, opts: { mock: boolean }): CallFailure {
  if (err instanceof InvokeError) return { kind: 'invoke', error: err };
  if (opts.mock) return { kind: 'internal', detail: firstLine(err) };
  if (err instanceof TokenEndpointError) {
    // 408/429 and 5xx: the endpoint is overloaded or down, worth a retry
    if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) return { kind: 'credential_rejected', status: err.status, message: err.message };
    return { kind: 'invoke', error: new InvokeError(err.message, 'transport') };
  }
  const net = networkKind(err);
  if (net) {
    const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
    return { kind: 'invoke', error: new InvokeError(`${firstLine(err)}${typeof cause === 'string' ? ` (${cause})` : ''}`, net) };
  }
  return { kind: 'internal', detail: firstLine(err) };
}
