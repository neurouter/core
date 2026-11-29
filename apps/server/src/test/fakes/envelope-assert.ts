import { expect } from 'vitest';
import { envelopeErrors } from '../../dataplane/envelope/schema.js';
import { BUDGET } from '../../dataplane/envelope/types.js';

const KEYS = ['ok', 'data', 'page', 'truncated', 'error', 'state'];

/**
 * Contract-2 conformance of one `tools/call` result (contract-v2 §2, §7): exactly one text item that is the
 * compact JSON of `structuredContent`, fixed key order, `isError === !ok`, the envelope schema, and the state
 * (≤ 50 tok), error (≤ 150 tok) and hint (≤ 200 chars) budgets. Returns the envelope.
 *
 * The one documented exception to "text = compact structuredContent": each `search_tools` hit's `similarity` is in
 * `structuredContent` only. The text item, which is what most clients give the model, leaves it out on purpose:
 * showing match scores to agents has not been tested. `withoutHitSimilarity` is the text item's view.
 */
export function assertEnvelope(result: unknown, label = 'result'): Record<string, any> {
  const r = result as { content?: Array<{ type: string; text: string }>; structuredContent?: Record<string, any>; isError?: boolean };
  expect(r, `${label}: a tools/call result (not a JSON-RPC error)`).toBeTruthy();
  expect(r.content?.length, `${label}: one content item`).toBe(1);
  expect(r.content![0]!.type).toBe('text');
  const env = r.structuredContent!;
  // the one exception: search_tools hits keep `similarity` in structuredContent only (not shown to the model)
  expect(r.content![0]!.text, `${label}: text = compact structuredContent (minus search hit similarity)`).toBe(JSON.stringify(withoutHitSimilarity(env)));
  const keys = Object.keys(env);
  expect(keys.slice(0, 6), `${label}: key order`).toEqual(KEYS);
  // optional tail: hint, then logs (run_script)
  expect(['hint', 'logs'].filter((k) => keys.includes(k)), `${label}: only hint and logs may follow`).toEqual(keys.slice(6));
  expect(Boolean(r.isError), `${label}: isError = !ok`).toBe(!env.ok);
  expect(envelopeErrors(env), `${label}: envelope schema`).toEqual([]);
  expect(JSON.stringify(env.state).length, `${label}: state ≤ 50 tokens`).toBeLessThanOrEqual(BUDGET.stateChars);
  if (env.error) {
    expect(JSON.stringify(env.error).length, `${label}: error ≤ 150 tokens`).toBeLessThanOrEqual(BUDGET.errorChars);
    expect(JSON.stringify(env.error), `${label}: no stack traces or explain_error steering`).not.toMatch(/Traceback|__neurouter_main__|neurouter_explain_error| at [\w.]+ \(/);
  }
  if (env.hint !== undefined) expect(env.hint.length).toBeLessThanOrEqual(BUDGET.hintChars);
  if (env.logs !== undefined) expect(env.logs.length).toBeLessThanOrEqual(BUDGET.logsChars);
  return env;
}

/** The envelope without `similarity` on search hits (`data.tools[]`, `data.results[].tools[]`): the text item's view. */
export function withoutHitSimilarity(env: Record<string, any>): Record<string, any> {
  const strip = (g: any) => (g && Array.isArray(g.tools) ? { ...g, tools: g.tools.map((t: any) => (t && typeof t === 'object' && 'similarity' in t ? Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'similarity')) : t)) } : g);
  const d = env.data;
  if (!d || typeof d !== 'object') return env;
  const data = Array.isArray(d.results) ? { ...d, results: d.results.map(strip) } : strip(d);
  return { ...env, data };
}
