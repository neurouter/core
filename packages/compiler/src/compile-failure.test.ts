import { describe, expect, it, vi } from 'vitest';
import type * as CompileGraphql from './graphql/compile-graphql.js';
import { compileText } from './test/fixtures.js';

// a compiler bug on unusual spec content, as the stack overflow on recursive GraphQL filters was
vi.mock('./graphql/compile-graphql.js', async (importOriginal) => {
  const real = await importOriginal<typeof CompileGraphql>();
  return {
    ...real,
    compileGraphql: () => {
      throw new RangeError('Maximum call stack size exceeded');
    },
  };
});

describe('compile() never throws on spec content', () => {
  it('an unexpected exception becomes a compile_failed error diagnostic', async () => {
    const r = await compileText('type Query { "Get one." one(id: ID!): Int }');
    expect(r.ok).toBe(false);
    expect(r.format).toBe('graphql-sdl');
    expect(r.tools).toEqual([]);
    expect(r.diagnostics).toEqual([{ severity: 'error', code: 'compile_failed', message: 'The compiler failed on this spec: Maximum call stack size exceeded. Please report it with the spec.', pointer: '' }]);
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
