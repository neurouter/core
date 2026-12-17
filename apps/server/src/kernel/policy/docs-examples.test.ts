import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tool } from '../../test/fakes/policy.js';
import { validateLayer, type BuildTarget } from './validate.js';
import { policyWasm } from './wasm.js';

/**
 * Every ```cedar block in docs/ validates strictly (the publish check, `validateLayer`) against a sample build, so the
 * documentation's examples can't drift from the schema the gateway generates. The sample build has one tool per action
 * the examples name, each with arguments of every JSON Schema type (`amount` is a `number`: Cedar `decimal`).
 */

const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const DOCS = join(ROOT, 'docs');

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? markdownFiles(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : []));
}

/** The ```cedar blocks of a markdown text, with the line each starts on. */
export function cedarBlocks(md: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = [];
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*```cedar\s*$/.test(lines[i]!)) continue;
    const start = i + 1;
    let j = start;
    while (j < lines.length && !/^\s*```\s*$/.test(lines[j]!)) j++;
    out.push({ line: start + 1, text: lines.slice(start, j).join('\n') });
    i = j;
  }
  return out;
}

const ARGS = {
  type: 'object',
  properties: {
    amount: { type: 'number' },
    count: { type: 'integer' },
    note: { type: 'string' },
    urgent: { type: 'boolean' },
    labels: { type: 'array', items: { type: 'string' } },
  },
};

/** A sample build with a tool for each action the text names (besides the built-in actions). */
function sampleTarget(texts: readonly string[]): BuildTarget {
  const names = new Set<string>(['create_refund']);
  for (const t of texts) for (const m of t.matchAll(/Action::"([^"]+)"/g)) if (m[1] !== 'tools/call' && m[1] !== 'scripts/run') names.add(m[1]!);
  const tools = [...names].sort().map((n) => tool(n, { write: true, inputSchema: ARGS }));
  return { serverId: 's1', serverSlug: 'sample', buildId: 'docs', buildHash: 'docs', environments: ['dev'], tools };
}

const cedar = policyWasm();
const errorsOf = (text: string, target: BuildTarget) => {
  const v = validateLayer({ scope: 'env', defaultEffect: 'allow', shorthand: [], cedar: text }, [target], { cedar });
  return [...v.issues.filter((i) => i.severity === 'error'), ...v.builds.flatMap((b) => b.errors)].map((e) => `${e.policyId ?? ''} ${e.code}: ${e.message}`);
};

describe('Cedar examples in docs/', () => {
  const blocks = markdownFiles(DOCS).flatMap((f) => cedarBlocks(readFileSync(f, 'utf8')).map((b) => ({ ...b, file: relative(ROOT, f) })));

  it('finds the examples', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(4);
  });

  it.each(blocks.map((b) => [`${b.file}:${b.line}`, b] as const))('%s validates against the sample schema', (_label, b) => {
    expect(errorsOf(b.text, sampleTarget([b.text]))).toEqual([]);
  });

  it('the check catches the drift it is for: `>` on a number argument', () => {
    const bad = '@id("x") forbid (principal, action == Action::"create_refund", resource) when { context.args has amount && context.args.amount > 500 };';
    expect(errorsOf(bad, sampleTarget([bad])).join('\n')).toMatch(/decimal/);
    // an integer argument compares with `>`
    const ok = '@id("x") forbid (principal, action == Action::"create_refund", resource) when { context.args has count && context.args.count > 500 };';
    expect(errorsOf(ok, sampleTarget([ok]))).toEqual([]);
  });
});
