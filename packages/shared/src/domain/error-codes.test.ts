import { describe, expect, it } from 'vitest';
import { ERROR_CATALOG, errorTitle } from './error-codes.js';

describe('error titles (P1b-12)', () => {
  it('upstream_auth: a 401 rejects the credential, a 403 only denies access; other codes keep their catalog title', () => {
    expect(errorTitle('upstream_auth', { status: 401 })).toBe('Upstream rejected the credential');
    expect(errorTitle('upstream_auth', { status: 403 })).toBe('Upstream denied access');
    // the bare label (no status known) does not claim the credential is wrong
    expect(ERROR_CATALOG.upstream_auth.title).toBe('Upstream denied access');
    expect(errorTitle('timeout')).toBe(ERROR_CATALOG.timeout.title);
    expect(errorTitle('some_new_code')).toBe('some_new_code');
  });
});
