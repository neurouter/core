import { describe, expect, it } from 'vitest';
import type { OverlayChange, ToolDetail } from '@/contract';
import { argRows, changedSelectorsPatch, couplingNote, diagnosticRange, draftBadges, effectiveRisk, firstSentence, hideBlockedReason, inheritedRules, nameProblem, nextRisk, parseDefault, pruneArgs, includesField, pruneResponse, responseDiagnostics, responseFieldsOf, responsePathProblem, riskState, yamlBlock } from './form-model';
import { yamlCompletions, yamlContextAt } from './yaml-complete';

const spec: ToolDetail['risk'] = { readOnly: true, write: false, destructive: false, idempotent: true, openWorld: true };

describe('risk tri-state', () => {
  it('maps the overlay value to spec / on / off', () => {
    expect(riskState(undefined, 'destructive')).toBe('spec');
    expect(riskState({ destructive: true }, 'destructive')).toBe('on');
    expect(riskState({ destructive: false }, 'destructive')).toBe('off');
  });

  it('sets and clears one flag; clearing the last flag unsets risk', () => {
    expect(nextRisk(undefined, 'write', 'on')).toEqual({ write: true });
    expect(nextRisk({ write: true, destructive: true }, 'write', 'spec')).toEqual({ destructive: true });
    expect(nextRisk({ write: true }, 'write', 'spec')).toBeUndefined();
  });

  it('couples read-only and write like the compiler', () => {
    expect(effectiveRisk({ write: true }, spec)).toMatchObject({ write: true, readOnly: false });
    expect(effectiveRisk({ readOnly: false }, spec)).toMatchObject({ readOnly: false, write: true });
    // both set explicitly: no coupling
    expect(effectiveRisk({ readOnly: true, write: true }, spec)).toMatchObject({ readOnly: true, write: true });
    expect(couplingNote({ write: true }, 'write')).toBe('Write on also sets read-only = off');
    expect(couplingNote({ readOnly: true }, 'readOnly')).toBe('Read-only on also sets write = off');
    expect(couplingNote({ readOnly: true, write: false }, 'readOnly')).toBeNull();
    expect(couplingNote({ write: true }, 'readOnly')).toBeNull();
  });
});

describe('arguments table', () => {
  const tool = { inputSchema: { type: 'object', properties: { order_id: { type: 'string' }, amount_cents: { type: 'integer', description: 'Minor units' }, limit: { type: 'integer', default: 20 } }, required: ['order_id', 'amount_cents'] } };

  it('lists arguments by spec name, mapping renamed ones back', () => {
    const rows = argRows({ inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] } }, { rename: { order_id: 'orderId' } });
    expect(rows).toEqual([expect.objectContaining({ name: 'order_id', visible: 'orderId', required: true })]);
  });

  it('keeps hidden arguments as rows', () => {
    const rows = argRows(tool, { hide: ['region'], defaults: { region: 'eu' } });
    expect(rows.find((r) => r.name === 'region')).toMatchObject({ hidden: true, default: 'eu' });
  });

  it('disables hide for a required argument without a default', () => {
    const rows = argRows(tool);
    expect(hideBlockedReason(rows.find((r) => r.name === 'order_id')!)).toMatch(/Required with no default/);
    expect(hideBlockedReason(rows.find((r) => r.name === 'limit')!)).toBeNull();
    const withDefault = argRows(tool, { defaults: { order_id: 'ORD-1' } });
    expect(hideBlockedReason(withDefault.find((r) => r.name === 'order_id')!)).toBeNull();
  });

  it('parses defaults by schema type', () => {
    expect(parseDefault('20', 'integer')).toEqual({ ok: true, value: 20 });
    expect(parseDefault('2.5', 'integer')).toMatchObject({ ok: false });
    expect(parseDefault('eu', 'string')).toEqual({ ok: true, value: 'eu' });
    expect(parseDefault('maybe', 'boolean')).toMatchObject({ ok: false });
    expect(parseDefault('["a"]', 'array')).toEqual({ ok: true, value: ['a'] });
  });

  it('prunes empty maps', () => {
    expect(pruneArgs({ rename: {}, hide: [] })).toBeUndefined();
    expect(pruneArgs({ rename: {}, hide: ['x'] })).toEqual({ hide: ['x'] });
  });
});

describe('name checks', () => {
  it('rejects bad case, reserved and taken names', () => {
    expect(nameProblem('ListPets', [])).toMatch(/snake_case/);
    expect(nameProblem('search_tools', [])).toMatch(/reserved/);
    expect(nameProblem('neurouter_whoami', [])).toMatch(/reserved/);
    expect(nameProblem('list_pets', ['list_pets'])).toMatch(/already used/);
    expect(nameProblem('list_pets', ['get_pet'])).toBeNull();
  });
});

describe('draft badges and inherited rules', () => {
  const changes: OverlayChange[] = [
    { kind: 'tool', target: 'operationId:listPets', field: 'name', change: 'changed', before: 'list_pets', after: 'find_pets' },
    { kind: 'tool', target: 'operationId:listPets', field: 'hidden', change: 'changed', before: false, after: true },
    { kind: 'tool', target: 'operationId:deletePet', field: 'risk', change: 'added', after: { destructive: true } },
  ];
  it('says what the draft does to a tool', () => {
    expect(draftBadges(changes, 'operationId:listPets')).toEqual({ renamed: true, hidden: true, risk: false });
    expect(draftBadges(changes, 'operationId:deletePet')).toEqual({ renamed: false, hidden: null, risk: true });
    expect(draftBadges(changes, 'operationId:getPet')).toBeNull();
  });
  it('lists the non-specific rules that apply', () => {
    expect(inheritedRules({ key: 'operationId:listPets', overlayApplied: ['operationId:listPets', 'tag:pets', '*'] }, 'overlay: 1\ndefaults:\n  hidden: true\n')).toEqual(['defaults.hidden', 'tag:pets', '*']);
  });
});

describe('YAML helpers', () => {
  const yaml = 'overlay: 1\ntools:\n  "operationId:listPets":\n    name: find_pets\n    risk:\n      readOnly: true\n  "operationId:getPet":\n    hidden: true\n';

  it('cuts one selector block, nested keys included', () => {
    expect(yamlBlock(yaml, 'operationId:listPets')).toBe('  "operationId:listPets":\n    name: find_pets\n    risk:\n      readOnly: true');
  });

  it('builds a patch of the changed selectors', () => {
    const patch = changedSelectorsPatch(yaml, [{ kind: 'tool', target: 'operationId:getPet', field: 'hidden', change: 'added', after: true }]);
    expect(patch).toBe('overlay: 1\ntools:\n  "operationId:getPet":\n    hidden: true\n');
  });

  it('maps diagnostics to editor ranges by line and column', () => {
    const doc = 'overlay: 1\ntools:\n  x:\n    hidden: maybe\n';
    const r = diagnosticRange(doc, { line: 4, col: 13 });
    expect(r.line).toBe(4);
    expect(doc.slice(r.from, r.to)).toBe('maybe');
    // no line: the first line; past the end: clamped to the last line
    expect(diagnosticRange(doc, {})).toMatchObject({ from: 0, line: 1 });
    expect(diagnosticRange(doc, { line: 99 }).line).toBe(5);
  });

  it('takes the first sentence of a description', () => {
    expect(firstSentence('List pets in the store. Paged.')).toBe('List pets in the store');
  });
});

describe('YAML completion', () => {
  const schema = { type: 'object', properties: { overlay: { const: 1 }, tools: { type: 'object', additionalProperties: { type: 'object', properties: { name: { type: 'string' }, hidden: { type: 'boolean' }, risk: { type: 'object', properties: { readOnly: { type: 'boolean' } } } } } } } };
  const selectors = [{ selector: 'operationId:listPets', kind: 'operationId' as const, detail: 'GET /pets' }, { selector: 'GET /pets/{id}', kind: 'path' as const, detail: 'get_pet' }];

  it('finds the key path from indentation', () => {
    const doc = 'overlay: 1\ntools:\n  "operationId:listPets":\n    risk:\n      re';
    expect(yamlContextAt(doc, doc.length)).toMatchObject({ path: ['tools', 'operationId:listPets', 'risk'], atKey: true, prefix: 're' });
  });

  it('completes selectors under tools, quoting paths', () => {
    const doc = 'overlay: 1\ntools:\n  ';
    const r = yamlCompletions(doc, doc.length, schema, selectors)!;
    expect(r.options.map((o) => o.apply)).toEqual(['operationId:listPets:', '"GET /pets/{id}":']);
  });

  it('completes a selector whose opening quote is already typed (the replace range starts after it)', () => {
    const doc = 'overlay: 1\ntools:\n  "GE';
    const r = yamlCompletions(doc, doc.length, schema, selectors)!;
    // CodeMirror filters options by the text between `from` and the cursor: "GE", not '"GE'
    expect(doc.slice(r.from)).toBe('GE');
    expect(r.options.map((o) => o.apply)).toEqual(['operationId:listPets":', 'GET /pets/{id}":']);
    const single = "overlay: 1\ntools:\n  'op";
    const s = yamlCompletions(single, single.length, schema, selectors)!;
    expect(single.slice(s.from)).toBe('op');
    expect(s.options[0]!.apply).toBe("operationId:listPets':");
  });

  it('completes entry keys and boolean values from the schema', () => {
    const keys = 'tools:\n  "operationId:listPets":\n    ';
    expect(yamlCompletions(keys, keys.length, schema, selectors)!.options.map((o) => o.label)).toEqual(['name', 'hidden', 'risk']);
    const value = 'tools:\n  "operationId:listPets":\n    hidden: ';
    expect(yamlCompletions(value, value.length, schema, selectors)!.options.map((o) => o.label)).toEqual(['true', 'false']);
  });
});

describe('response helpers', () => {
  it('checks path syntax like the compiler', () => {
    for (const ok of ['id', 'address.city', '[].id', 'items[].id', 'a[].b[].c', 'tags[]']) expect(responsePathProblem(ok), ok).toBeNull();
    for (const bad of ['', 'a..b', '.a', 'a.', 'a[0]', 'a[]b', 'a b']) expect(responsePathProblem(bad), bad).not.toBeNull();
  });

  it('prunes empty lists and maps, and strict without include', () => {
    expect(pruneResponse({ include: [], exclude: ['x'], flatten: {} })).toEqual({ exclude: ['x'] });
    // strict stays without this entry's include (it may come from "*" or a tag rule)
    expect(pruneResponse({ strict: true })).toEqual({ strict: true });
    expect(pruneResponse({ include: ['id'], strict: false })).toEqual({ include: ['id'] });
    expect(pruneResponse({ include: ['id'], strict: true, maxItems: undefined })).toEqual({ include: ['id'], strict: true });
  });

  it('reads per-item fields of a list, also through the MCP wrapper', () => {
    const item = { type: 'object', properties: { id: { type: 'string' }, tags: { type: 'array' } } };
    expect(responseFieldsOf({ outputSchema: { type: 'array', items: item } })).toEqual({ list: true, fields: [{ path: 'id', type: 'string' }, { path: 'tags', type: 'array' }] });
    expect(responseFieldsOf({ outputSchema: { type: 'object', 'x-neurouter-wrapped': 'items', properties: { items: { type: 'array', items: item } } } }).list).toBe(true);
    expect(responseFieldsOf({ outputSchema: item })).toMatchObject({ list: false });
    expect(responseFieldsOf({ outputSchema: null })).toEqual({ list: false, fields: [] });
  });

  it('recognises [].id-style includes on lists', () => {
    expect(includesField(['[].id'], 'id', true)).toBe(true);
    expect(includesField(['id'], 'id', true)).toBe(true);
    expect(includesField(['[].id'], 'id', false)).toBe(false);
    expect(includesField(['name'], 'id', true)).toBe(false);
  });

  it("keeps only this tool's response diagnostics", () => {
    const d = [
      { severity: 'warning' as const, code: 'overlay_response_path', message: 'a', overlayPath: 'tools["operationId:x"].response.exclude' },
      { severity: 'warning' as const, code: 'overlay_response_path', message: 'b', overlayPath: 'tools["operationId:y"].response.exclude' },
      { severity: 'warning' as const, code: 'overlay_orphaned', message: 'c', overlayPath: 'tools["operationId:x"]' },
    ];
    expect(responseDiagnostics(d, 'operationId:x').map((x) => x.message)).toEqual(['a']);
  });
});
