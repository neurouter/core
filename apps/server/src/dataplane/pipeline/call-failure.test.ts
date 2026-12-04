import { describe, expect, it } from 'vitest';
import type { UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import { clientCredentialsFetcher, TokenEndpointError } from '../http/credentials.js';
import { InvokeError } from '../http/invoker.js';
import { classifyCallFailure } from './call-failure.js';

const live = { mock: false };
const fetchFailed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`read ${code}`), { code }) });
const AUTH = { type: 'oauth_client_credentials', tokenUrl: 'https://auth.test/token', clientId: 'c', clientSecret: 'env:X' } as UpstreamAuthDescriptor;

describe('classifyCallFailure: what an exception outside a successful invoke was', () => {
  it.each(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'])('undici "fetch failed" with cause %s is a transport failure (retry)', (code) => {
    const f = classifyCallFailure(fetchFailed(code), live);
    expect(f.kind).toBe('invoke');
    expect(f.kind === 'invoke' && f.error.kind).toBe('transport');
    expect(f.kind === 'invoke' && f.error.message).toBe(`fetch failed (${code})`);
  });

  it('an abort or a timeout signal is a transport failure', () => {
    for (const e of [new DOMException('This operation was aborted', 'AbortError'), new DOMException('The operation timed out.', 'TimeoutError'), Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]) {
      const f = classifyCallFailure(e, live);
      expect(f).toMatchObject({ kind: 'invoke', error: { kind: 'transport' } });
    }
  });

  it('the outbound policy refusing an address is blocked, as from the invoker', () => {
    expect(classifyCallFailure(Object.assign(new Error('Blocked: 10.0.0.1 is private'), { name: 'SsrfError' }), live)).toMatchObject({ kind: 'invoke', error: { kind: 'blocked' } });
  });

  it('a token endpoint 4xx is a rejected credential; 408, 429 and 5xx are transport (retry)', () => {
    expect(classifyCallFailure(new TokenEndpointError(400, 'invalid_client'), live)).toEqual({ kind: 'credential_rejected', status: 400, message: 'token endpoint answered 400 (invalid_client)' });
    expect(classifyCallFailure(new TokenEndpointError(401, null), live)).toMatchObject({ kind: 'credential_rejected', status: 401 });
    for (const s of [408, 429, 500, 503]) expect(classifyCallFailure(new TokenEndpointError(s, null), live)).toMatchObject({ kind: 'invoke', error: { kind: 'transport' } });
  });

  it('anything else is internal; on the mock path every exception is internal', () => {
    expect(classifyCallFailure(new Error('Cannot read properties of undefined'), live)).toEqual({ kind: 'internal', detail: 'Cannot read properties of undefined' });
    expect(classifyCallFailure('boom', live)).toEqual({ kind: 'internal', detail: 'boom' });
    expect(classifyCallFailure(fetchFailed('ECONNRESET'), { mock: true })).toMatchObject({ kind: 'internal' });
    expect(classifyCallFailure(new Error('The provided schema unexpectedly contains experimental directives'), { mock: true })).toMatchObject({ kind: 'internal' });
    // the invoker's own errors keep their kind
    const ie = new InvokeError('no response within 15000 ms', 'timeout');
    expect(classifyCallFailure(ie, live)).toEqual({ kind: 'invoke', error: ie });
  });
});

describe('clientCredentialsFetcher: token endpoint failures', () => {
  it('a 400 is a TokenEndpointError with the OAuth error; a network failure rejects as the fetch did', async () => {
    const bad = clientCredentialsFetcher(() => async () => new Response(JSON.stringify({ error: 'invalid_client' }), { status: 400, headers: { 'content-type': 'application/json' } }));
    const e400 = await bad(AUTH, 's').catch((e: unknown) => e);
    expect(e400).toBeInstanceOf(TokenEndpointError);
    expect(e400).toMatchObject({ status: 400, oauthError: 'invalid_client' });
    expect(classifyCallFailure(e400, live)).toMatchObject({ kind: 'credential_rejected', status: 400 });

    const reset = clientCredentialsFetcher(() => () => Promise.reject(fetchFailed('ECONNRESET')));
    expect(classifyCallFailure(await reset(AUTH, 's').catch((e: unknown) => e), live)).toMatchObject({ kind: 'invoke', error: { kind: 'transport', message: 'fetch failed (ECONNRESET)' } });

    const aborted = clientCredentialsFetcher(() => () => Promise.reject(new DOMException('This operation was aborted', 'AbortError')));
    expect(classifyCallFailure(await aborted(AUTH, 's').catch((e: unknown) => e), live)).toMatchObject({ kind: 'invoke', error: { kind: 'transport' } });

    const ok = clientCredentialsFetcher(() => async () => new Response(JSON.stringify({ access_token: 't', expires_in: 60 }), { status: 200 }));
    expect(await ok(AUTH, 's')).toEqual({ access_token: 't', expires_in: 60 });
  });
});
