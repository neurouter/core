import { describe, expect, it } from 'vitest';
import { graphqlCallUrl } from './graphql-url.js';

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
