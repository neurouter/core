import { describe, expect, it } from 'vitest';
import type { ToolDef } from '@neurouter/shared';
import { graphqlCallUrl, graphqlVariables } from './graphql-url.js';

describe('graphqlCallUrl', () => {
  it('appends the endpoint path to an origin or a path prefix', () => {
    expect(graphqlCallUrl('https://api.example.com', '/graphql').href).toBe('https://api.example.com/graphql');
    expect(graphqlCallUrl('https://api.example.com/api/', '/graphql').href).toBe('https://api.example.com/api/graphql');
  });
  it('does not append the path twice when the base URL is the full endpoint', () => {
    expect(graphqlCallUrl('https://app.example.com/api/graphql', '/graphql').href).toBe('https://app.example.com/api/graphql');
    expect(graphqlCallUrl('https://app.example.com/api/graphql/', '/api/graphql').href).toBe('https://app.example.com/api/graphql');
  });
  it('uses the base URL as is without an endpoint path', () => {
    expect(graphqlCallUrl('https://api.example.com/gql', undefined).href).toBe('https://api.example.com/gql');
  });
});

describe('graphqlVariables', () => {
  // a build compiled before the compiler declared variable defaults: `$includeDeleted: Boolean!` is required
  const tool = {
    binding: { type: 'graphql', operationType: 'query', document: 'query profile($id: ID!, $includeDeleted: Boolean!, $first: Int) { profile(id: $id, includeDeleted: $includeDeleted, first: $first) { id } }', variables: [{ arg: 'id', name: 'id' }, { arg: 'includeDeleted', name: 'includeDeleted' }, { arg: 'first', name: 'first' }], resultPath: ['profile'] },
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, withDeleted: { type: 'boolean', default: false }, first: { type: 'integer' } } },
    args: { renamed: { withDeleted: 'includeDeleted' } },
  } as unknown as ToolDef;

  it('sends the schema default of an argument the caller left out (renamed arguments included)', () => {
    expect(graphqlVariables(tool, { id: '1' })).toEqual({ id: '1', includeDeleted: false });
  });
  it("keeps the caller's value, and leaves out optional arguments without a default", () => {
    expect(graphqlVariables(tool, { id: '1', includeDeleted: true, first: 5 })).toEqual({ id: '1', includeDeleted: true, first: 5 });
  });
});
