import { describe, expect, it } from 'vitest';
import { withToken } from './client-snippet';

describe('withToken', () => {
  it('fills both placeholder spellings the backend writes', () => {
    const cli = 'claude mcp add --transport http s https://x/mcp/s/dev --header "Authorization: Bearer <NEUROUTER_API_KEY>"';
    const json = '{"headers":{"Authorization":"Bearer ${NEUROUTER_API_KEY}"}}';
    expect(withToken(cli, 'nr_abc')).toContain('Bearer nr_abc"');
    expect(withToken(json, 'nr_abc')).toBe('{"headers":{"Authorization":"Bearer nr_abc"}}');
  });
  it('fills the env, shell and VS Code input spellings', () => {
    expect(withToken('Bearer ${env:NEUROUTER_API_KEY}', 't')).toBe('Bearer t');
    expect(withToken('--header "Authorization: Bearer $NEUROUTER_API_KEY"', 't')).toBe('--header "Authorization: Bearer t"');
    expect(withToken('Bearer ${input:neurouter-key}', 't')).toBe('Bearer t');
    expect(withToken('Bearer $NEUROUTER_API_KEY_OLD', 't')).toBe('Bearer $NEUROUTER_API_KEY_OLD');
  });
  it('leaves a snippet without placeholders unchanged', () => {
    expect(withToken('curl https://x', 'nr_abc')).toBe('curl https://x');
  });
});
