import { describe, expect, it } from 'vitest';
import { graphqlAuthError } from './pipeline.js';

describe('GraphQL auth errors (APIs answer them with HTTP 200)', () => {
  it('reads extensions.code and unmistakable messages', () => {
    expect(graphqlAuthError([{ message: 'Authentication required', extensions: { code: 'UNAUTHENTICATED' } }])).toBe('unauthenticated');
    expect(graphqlAuthError([{ message: 'nope', extensions: { code: 'FORBIDDEN' } }])).toBe('forbidden');
    expect(graphqlAuthError([{ message: 'JWT expired' }])).toBe('unauthenticated');
    expect(graphqlAuthError([{ message: 'Field "x" is not defined', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }])).toBeNull();
  });
});
