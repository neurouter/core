import { Ajv2020 } from 'ajv/dist/2020.js';
import { buildSchema, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { GraphqlBinding, ToolDef } from '@neurouter/shared';
import { checkExamples } from './describe.js';
import { compileGraphql, GRAPHQL_INPUT_LIMITS, GRAPHQL_SELECTION_LIMIT, recursiveInputTypes } from './graphql/compile-graphql.js';
import { OMITTED_KEY } from './openapi/schema.js';
import { compileText } from './test/fixtures.js';

const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
/** Subschemas as the gateway's argument validator counts them (every object and array). */
const nodes = (v: unknown): number => (!v || typeof v !== 'object' ? 0 : 1 + (Array.isArray(v) ? v : Object.values(v)).reduce<number>((a, x) => a + nodes(x), 0));

/** Every `#/$defs/X` reference names an entry of the root's `$defs`. */
function danglingRefs(root: Record<string, unknown>): string[] {
  const defs = (root.$defs ?? {}) as Record<string, unknown>;
  const out: string[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (typeof o.$ref === 'string' && !(o.$ref.replace('#/$defs/', '') in defs)) out.push(o.$ref);
    Object.values(o).forEach(visit);
  };
  visit(root);
  return out;
}

/**
 * A filter API shaped like generated GraphQL backends (Hot Chocolate, Hasura, Prisma): every entity has a
 * `<E>Where` input with scalar filters, links to other entities' filters, collection filters and
 * `and`/`or`/`not` of itself, plus `<E>OrderBy` inputs that link to each other. Inlining these to depth 6
 * produced megabytes per tool and overflowed the stack.
 */
function filterSdl(entities = 20, links = 4): string {
  const parts: string[] = [
    'input StringWhere { equals: String, contains: String, in: [String!], not: StringWhere }',
    'input IntWhere { equals: Int, lt: Int, gt: Int, in: [Int!] }',
    'input BooleanWhere { equals: Boolean }',
    'enum SortDirection { ASC DESC }',
  ];
  const query: string[] = [];
  for (let i = 0; i < entities; i++) {
    const linked = Array.from({ length: links }, (_, k) => (i * 7 + k * 3 + 1) % entities);
    parts.push(`type E${i} { id: Int!, name: String, active: Boolean${linked.map((j) => `, e${j}: E${j}`).join('')} }`);
    parts.push(
      `input E${i}Where { id: IntWhere, name: StringWhere, active: BooleanWhere${linked.map((j) => `, e${j}: E${j}Where, e${j}s: E${j}CollectionWhere`).join('')}, and: [E${i}Where!], or: [E${i}Where!], not: E${i}Where }`,
    );
    parts.push(`input E${i}CollectionWhere { contains: E${i}Where, every: E${i}Where }`);
    parts.push(`input E${i}OrderBy { id: SortDirection, name: SortDirection${linked.map((j) => `, e${j}: E${j}OrderBy`).join('')} }`);
    query.push(`  "List E${i}."\n  e${i}s(where: E${i}Where, orderBy: [E${i}OrderBy!], take: Int = 10): [E${i}!]!`);
  }
  // mutual recursion without a self-reference: A → B → A
  parts.push('input A { name: String, b: B }', 'input B { size: Int, a: A, as: [A!] }');
  query.push('  "Mutual recursion."\n  mutual(filter: A!): Int');
  return `${parts.join('\n')}\ntype Query {\n${query.join('\n')}\n}\n`;
}

describe('recursive GraphQL input types', () => {
  it('finds self- and mutually recursive input types, and nothing else', () => {
    const rec = recursiveInputTypes(buildSchema(filterSdl(3, 1)));
    expect(rec.has('StringWhere')).toBe(true); // not: StringWhere
    expect(rec.has('E0Where')).toBe(true);
    expect(rec.has('A')).toBe(true);
    expect(rec.has('B')).toBe(true);
    expect(rec.has('IntWhere')).toBe(false);
    expect(rec.has('BooleanWhere')).toBe(false);
  });

  it('keeps input types used once inline, as before (no $defs)', async () => {
    const r = await compileText('input Page { size: Int!, sort: Sort } input Sort { field: String!, desc: Boolean = false }\ntype Query { "List." items(page: Page): [Int!]! }');
    const t = r.tools[0]!;
    expect(t.inputSchema.$defs).toBeUndefined();
    expect(t.inputSchema.properties).toEqual({
      page: { type: 'object', title: 'Page', properties: { size: { type: 'integer' }, sort: { type: 'object', title: 'Sort', properties: { field: { type: 'string' }, desc: { type: 'boolean' } }, required: ['field'], additionalProperties: false } }, required: ['size'], additionalProperties: false },
    });
  });

  it('compiles wide self-referencing filters, with bounded schemas that still validate deep filters', async () => {
    const r = await compileText(filterSdl(8, 3));
    expect(r.ok).toBe(true);
    expect(r.tools).toHaveLength(9);
    for (const t of r.tools) {
      expect(size(t.inputSchema)).toBeLessThanOrEqual(GRAPHQL_INPUT_LIMITS.maxBytes);
      expect(nodes(t.inputSchema)).toBeLessThanOrEqual(GRAPHQL_INPUT_LIMITS.maxNodes);
      expect(danglingRefs(t.inputSchema)).toEqual([]);
    }
    const e0 = r.tools.find((t) => t.name === 'e0s')!;
    // the argument's own type stays inline (agents and argument summaries read the top level)
    expect(e0.inputSchema.properties).toMatchObject({ where: { type: 'object', title: 'E0Where', properties: { and: { type: 'array', items: { $ref: '#/$defs/E0Where' } } } }, take: { type: 'integer', default: 10 } });
    // a recursive or shared type is defined once in $defs and referenced
    expect((e0.inputSchema.$defs as Record<string, unknown>).E0Where).toMatchObject({ type: 'object', title: 'E0Where', additionalProperties: false });
    expect((e0.inputSchema.properties as Record<string, { properties: Record<string, unknown> }>).where!.properties.active).toEqual({ $ref: '#/$defs/BooleanWhere' });

    // deeper than the old depth-6 cut-off, every level is still checked
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    const check = ajv.compile(e0.inputSchema);
    let deep: Record<string, unknown> = { name: { contains: 'x' } };
    for (let i = 0; i < 12; i++) deep = { and: [deep], not: { id: { equals: i } } };
    expect(check({ where: deep, take: 5 })).toBe(true);
    let bad: Record<string, unknown> = { id: { equals: 'not a number' } };
    for (let i = 0; i < 12; i++) bad = { or: [bad] };
    expect(check({ where: bad })).toBe(false);
    expect(check.errors?.[0]?.instancePath).toMatch(/\/id\/equals$/);
    expect(check({ where: { unknown: 1 } })).toBe(false);

    const mutual = r.tools.find((t) => t.name === 'mutual')!;
    expect(mutual.inputSchema.required).toEqual(['filter']);
    expect(ajv.compile(mutual.inputSchema)({ filter: { b: { a: { b: { as: [{ name: 'x', b: { size: 1 } }] } } } } })).toBe(true);
    expect(r.pythonStubs.test).toContain('def e0s(');
  });

  it('a large schema of linked input types compiles quickly, trimmed to the budget with open stubs, and says so', () => {
    const schema = buildSchema(filterSdl(80, 6));
    const started = Date.now();
    const out = compileGraphql(schema, { selectionDepth: 2, endpointPath: '/graphql', maxTools: 2000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out.tools).toHaveLength(81);
    let stubbed = 0;
    for (const t of out.tools) {
      expect(size(t.inputSchema)).toBeLessThanOrEqual(GRAPHQL_INPUT_LIMITS.maxBytes);
      expect(nodes(t.inputSchema)).toBeLessThanOrEqual(GRAPHQL_INPUT_LIMITS.maxNodes);
      expect(danglingRefs(t.inputSchema)).toEqual([]);
      if (JSON.stringify(t.inputSchema).includes(OMITTED_KEY)) stubbed++;
    }
    expect(stubbed).toBeGreaterThan(0);
    const d = out.diagnostics.find((x) => x.code === 'input_schema_trimmed')!;
    expect(d.severity).toBe('info');
    expect(d.message).toMatch(/^\d+ tool input schema\(s\) leave nested input types open \(any object, the API checks them\): types more than 2 links below an argument's type, or past 4 KB per tool \(16 KB without descriptions for a wide filter\) or 1500 subschemas: Query\.e/);
    // a stub accepts any object and names the type it stands for
    const e0 = out.tools.find((t) => t.name === 'e0s')!;
    const stubs: Array<Record<string, unknown>> = [];
    const find = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(find);
      if (!v || typeof v !== 'object') return;
      if (OMITTED_KEY in v) stubs.push(v as Record<string, unknown>);
      Object.values(v).forEach(find);
    };
    find(e0.inputSchema);
    expect(stubs.length).toBeGreaterThan(0);
    const name = stubs[0]![OMITTED_KEY] as string;
    expect(stubs[0]).toMatchObject({ type: 'object', title: name });
    // a stub in a brief schema (P3: a filter too wide for the budget) has no description
    if (stubs[0]!.description !== undefined) expect(stubs[0]!.description).toMatch(new RegExp(`^A ${name} object \\(schema omitted: (too large to include|nested too deep to include; the API checks it)\\)$`));
    const ajv = new Ajv2020({ strict: false });
    expect(ajv.compile(e0.inputSchema)({ where: { and: [{ name: { equals: 'x' } }] } })).toBe(true);
  }, 20_000);

  it('P3: the tool set of a filter API stays small, and common filters stay checked', () => {
    // 16 entities like a rail API's (each `where` links to 4 others' filters): 197 KB of tools/list on 0.6.10
    const out = compileGraphql(buildSchema(filterSdl(16, 4)), { selectionDepth: 2, endpointPath: '/graphql', maxTools: 2000 });
    const lists = out.tools.filter((t) => /^e\d+s$/.test(t.name));
    expect(lists).toHaveLength(16);
    for (const t of lists) expect(size(t.inputSchema)).toBeLessThanOrEqual(GRAPHQL_INPUT_LIMITS.maxBytes);
    expect(lists.reduce((a, t) => a + size(t.inputSchema), 0)).toBeLessThanOrEqual(16 * 4096);
    const ajv = new Ajv2020({ strict: false });
    for (const t of lists) {
      const check = ajv.compile(t.inputSchema);
      // the argument's own fields and their operators are checked; linked filters accept any object
      expect(check({ where: { name: { equals: 'x' }, id: { gt: 3 }, active: { equals: true } }, take: 5 }), t.name).toBe(true);
      expect(check({ where: { name: { equals: 5 } } }), t.name).toBe(false);
      expect(check({ where: { id: { gt: 'three' } } }), t.name).toBe(false);
      expect(check({ where: { nope: 1 } }), t.name).toBe(false);
      expect(check({ where: { or: [{ name: { contains: 'a' } }], and: [{ active: { equals: false } }] } }), t.name).toBe(true);
    }
  });

  it('P3: a filter too wide for the budget keeps every field and its operators, without descriptions', () => {
    // Linear's IssueFilter: 71 fields, each with its own comparator or relation filter
    const cmp = Array.from({ length: 30 }, (_, i) => `input Cmp${i} { "Equal to." eq: String, "Not equal to." neq: String, "In." in: [String!], "Contains." contains: String }`);
    const rel = Array.from({ length: 40 }, (_, i) => `input Rel${i}Filter { "Id." id: Cmp0, "And." and: [Rel${i}Filter!] }`);
    const fields = [...cmp.map((_, i) => `"The f${i} field of the issue, compared with Cmp${i}." f${i}: Cmp${i}`), ...rel.map((_, i) => `"Issues whose r${i} matches." r${i}: Rel${i}Filter`), '"Compound." and: [IssueFilter!]'];
    const sdl = [...cmp, ...rel, `input IssueFilter { ${fields.join(', ')} }`, 'type Issue { id: ID! }', 'type Query { "Issues." issues(filter: IssueFilter, first: Int): [Issue!]! }'].join('\n');
    const t = compileGraphql(buildSchema(sdl), { selectionDepth: 2, endpointPath: '/graphql', maxTools: 10 }).tools.find((x) => x.name === 'issues')!;
    expect(size(t.inputSchema)).toBeLessThanOrEqual(GRAPHQL_INPUT_LIMITS.hardMaxBytes);
    const filter = (t.inputSchema.properties as Record<string, Record<string, unknown>>).filter!;
    expect(filter[OMITTED_KEY]).toBeUndefined();
    expect(Object.keys(filter.properties as object)).toHaveLength(71);
    const check = new Ajv2020({ strict: false }).compile(t.inputSchema);
    expect(check({ filter: { f3: { eq: 'x' }, r5: { id: { eq: 'y' } } } })).toBe(true);
    expect(check({ filter: { f3: { eq: 3 } } })).toBe(false);
    expect(check({ filter: { f99: { eq: 'x' } } })).toBe(false);
  });

  it('caps generated selection sets on wide, deep output types and keeps the document valid', () => {
    const fields = Array.from({ length: 12 }, (_, i) => `f${i}: String, o${i}: Node`).join(', ');
    const schema = buildSchema(`type Node { id: ID!, ${fields} }\ntype Query { "Root." node: Node }`);
    const out = compileGraphql(schema, { selectionDepth: 5, endpointPath: '/graphql', maxTools: 10 });
    const doc = (out.tools[0]!.binding as GraphqlBinding).document;
    const selected = doc.split('\n').length;
    expect(selected).toBeLessThanOrEqual(GRAPHQL_SELECTION_LIMIT + 40);
    expect(validate(schema, parse(doc))).toEqual([]);
    expect(out.diagnostics.find((d) => d.code === 'selection_trimmed')?.message).toContain('Query.node');
  });
});

describe('compile() never throws on spec content', () => {
  it('a field that fails to compile becomes an error diagnostic; the other fields still compile', () => {
    const schema = buildSchema('type Query { "Fine." ok: Int, "Broken." broken(x: Int): Int }');
    Object.defineProperty(schema.getQueryType()!.getFields().broken!, 'args', {
      get() {
        throw new RangeError('Maximum call stack size exceeded');
      },
    });
    const out = compileGraphql(schema, { selectionDepth: 2, endpointPath: '/graphql', maxTools: 10 });
    expect(out.tools.map((t) => t.name)).toEqual(['ok']);
    expect(out.diagnostics).toContainEqual({ severity: 'error', code: 'tool_compile_failed', message: 'Query.broken could not be compiled: Maximum call stack size exceeded', pointer: '/Query/broken' });
  });

  it('an example check that throws is reported on the tool', async () => {
    const r = await compileText('type Query { "Get one." one(id: ID!): Int }');
    const t = structuredClone(r.tools[0]!) as ToolDef;
    Object.defineProperty(t, 'examples', {
      get() {
        throw new RangeError('Maximum call stack size exceeded');
      },
    });
    const ex = await checkExamples([t], null);
    expect(ex.get('one')).toMatchObject({ runs: false, problem: 'the example could not be checked: Maximum call stack size exceeded' });
  });
});
