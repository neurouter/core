import { describe, expect, it } from 'vitest';
import type { CompositeBinding, HttpBinding } from '@neurouter/shared';
import { parseOverlay } from './overlay/parse.js';
import { compileText, NOTES_SPEC, spec31 } from './test/fixtures.js';

const tool = (r: Awaited<ReturnType<typeof compileText>>, name: string) => {
  const t = r.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}: ${r.tools.map((x) => x.name).join(',')}`);
  return t;
};

describe('overlay application', () => {
  it('applies name/title/description/hidden/pinned/deprecated/risk/tags/examples/response', async () => {
    const r = await compileText(
      NOTES_SPEC,
      `overlay: 1
tools:
  "operationId:listNotes":
    name: list_project_notes
    title: List notes
    description: List notes in a project. <b>Newest</b> first.
    pinned: true
    deprecated: true
    tags: [read-sensitive]
    examples:
      - title: Open notes
        arguments: { project: demo, state: open }
    response: { include: ["[].id", "[].title"], maxItems: 10 }
  "DELETE /projects/{project}/notes/{note_id}":
    hidden: true
    risk: { destructive: false }
`,
    );
    expect(r.ok).toBe(true);
    const t = tool(r, 'list_project_notes');
    expect(t).toMatchObject({ title: 'List notes', description: 'List notes in a project. Newest first.', pinned: true, deprecated: true, overlayApplied: ['operationId:listNotes'] });
    expect(t.tags).toEqual(['notes', 'read-sensitive']);
    expect(t.examples).toEqual([{ title: 'Open notes', arguments: { project: 'demo', state: 'open' }, source: 'overlay' }]);
    expect(t.shaping).toEqual({ include: ['[].id', '[].title'], maxItems: 10 });
    expect(t.pyName).toBe('test.list_project_notes');
    expect(Object.keys((t.outputSchema as any).properties.items.items.properties)).toEqual(['id', 'title']);
    const del = tool(r, 'delete_note');
    expect(del.hidden).toBe(true);
    expect(del.risk).toMatchObject({ destructive: false, write: true });
    expect(r.pythonStubs.test).not.toContain('def delete_note');
  });

  it('resolves defaults → "*" → tag → specific in that order', async () => {
    const r = await compileText(
      NOTES_SPEC,
      `overlay: 1
defaults: { hidden: true }
tools:
  "operationId:getNote": { hidden: false, title: Specific }
  "tag:notes": { hidden: false, title: From tag }
  "*": { tags: [all] }
`,
    );
    expect(tool(r, 'get_note').title).toBe('Specific');
    expect(tool(r, 'list_notes').title).toBe('From tag');
    expect(tool(r, 'delete_note').hidden).toBe(true);
    expect(r.tools.every((t) => t.tags.includes('all'))).toBe(true);
    expect(tool(r, 'get_note').overlayApplied).toEqual(['*', 'tag:notes', 'operationId:getNote']);
  });

  it('args: rename, hide (with default), defaults, describe, enum, required', async () => {
    const r = await compileText(
      NOTES_SPEC,
      `overlay: 1
tools:
  "operationId:listNotes":
    args:
      rename: { per_page: limit }
      hide: [page]
      defaults: { per_page: 50, page: 1, state: open }
      describe: { state: "open or closed" }
      enum: { state: [open] }
  "operationId:createNote":
    args:
      required: [body]
`,
    );
    const t = tool(r, 'list_notes');
    const props = t.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(props)).toEqual(['project', 'state', 'limit']);
    expect(props.limit).toMatchObject({ default: 50 });
    expect(props.state).toMatchObject({ description: 'open or closed', enum: ['open'], default: 'open' });
    expect(t.args).toEqual({ renamed: { limit: 'per_page' }, hidden: { page: 1 }, defaults: { limit: 50, state: 'open' } });
    expect(t.pySignature).toContain('limit: int = 50');
    expect(tool(r, 'create_note').inputSchema.required).toEqual(['project', 'title', 'body']);
  });

  it('refuses to hide a required arg without a default', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:getNote":\n    args: { hide: [note_id] }\n`);
    expect(r.ok).toBe(false);
    const d = r.diagnostics.find((x) => x.code === 'overlay_hides_required_arg')!;
    expect(d.line).toBe(3);
    expect(Object.keys(tool(r, 'get_note').inputSchema.properties as object)).toContain('note_id');
  });

  it('reports orphaned keys and unknown args, never failing the build for them', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:gone": { hidden: true }\n  "tag:nothing": { hidden: true }\n  "operationId:getNote": { args: { describe: { nope: x } } }\n`);
    expect(r.ok).toBe(true);
    expect(r.orphanedOverlayKeys).toEqual(['tag:nothing', 'operationId:gone']);
    expect(r.diagnostics.some((d) => d.code === 'overlay_unknown_arg')).toBe(true);
  });

  it('adds composites and profiles', async () => {
    const r = await compileText(
      NOTES_SPEC,
      `overlay: 1
composites:
  close_all:
    description: Close every open note in a project.
    inputSchema: { type: object, properties: { project: { type: string } }, required: [project] }
    write: true
    script: |
      notes = test.list_notes(project=project, state="open")
      return len(notes)
profiles:
  readers: { tools: [list_notes, get_note, missing_tool] }
`,
    );
    const c = tool(r, 'close_all');
    expect(c.kind).toBe('composite');
    expect((c.binding as CompositeBinding).namespace).toBe('test');
    expect(c.risk.write).toBe(true);
    expect(c.inputSchema.additionalProperties).toBe(false);
    expect(c.key).toBe('composite:close_all');
    expect(r.profiles).toEqual({ readers: ['list_notes', 'get_note', 'missing_tool'] });
    expect(r.diagnostics.some((d) => d.code === 'profile_unknown_tool')).toBe(true);
  });

  it('a rename onto another tool\'s name is an error (overlay_name_collision), with the selector\'s line', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:getNote": { name: list_notes }\n`);
    const d = r.diagnostics.find((x) => x.code === 'overlay_name_collision');
    expect(d).toMatchObject({ severity: 'error', line: 3, overlayPath: 'tools["operationId:getNote"].name' });
    expect(d!.message).toContain('list_notes');
    expect(r.diagnostics.some((x) => x.code === 'name_collision')).toBe(true);
  });

  it('a reserved name (meta-tool or neurouter_*) is an error (overlay_name_reserved)', async () => {
    for (const name of ['search_tools', 'run_script', 'neurouter_whoami']) {
      const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:getNote": { name: ${name} }\n`);
      expect(r.diagnostics.find((x) => x.code === 'overlay_name_reserved'), name).toMatchObject({ severity: 'error', line: 3 });
    }
    const ok = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:getNote": { name: fetch_note }\n`);
    expect(ok.diagnostics.filter((x) => x.severity === 'error')).toEqual([]);
  });

  it('sets the idempotency header on HTTP tools', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:createNote": { idempotencyHeader: Idempotency-Key }\n`);
    expect((tool(r, 'create_note').binding as HttpBinding).idempotencyHeader).toBe('Idempotency-Key');
  });

  it('replaces a GraphQL selection', async () => {
    const r = await compileText('type Query { "Get a user." user(id: ID!): User }\ntype User { id: ID! name: String! email: String }', `overlay: 1\ntools:\n  "graphql:Query.user": { graphql: { selection: "{ id name }" } }\n`);
    expect((r.tools[0]!.binding as { document: string }).document).toBe('query user($id: ID!) {\n  user(id: $id) { id name }\n}');
  });
});

describe('response path lint (warnings at validate/publish)', () => {
  const lints = (r: Awaited<ReturnType<typeof compileText>>) => r.diagnostics.filter((d) => d.code === 'overlay_response_path' || d.code === 'overlay_response_strict');

  it('warns for a path that matches nothing in the response, with a suggestion; never fails the build', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:listNotes":\n    response: { include: ["[].id", "titel"], exclude: ["body"], redact: ["[].state.x"], flatten: { "nope.x": "y" } }\n  "operationId:getNote":\n    response: { exclude: ["[].body"] }\n`);
    expect(r.ok).toBe(true);
    const d = lints(r);
    expect(d.every((x) => x.severity === 'warning')).toBe(true);
    expect(d.map((x) => x.message)).toEqual([
      'operationId:listNotes: response.include "titel" is not in the response schema of list_notes; fields there: id, title, body, state, updated_at',
      'operationId:listNotes: response.redact "[].state.x" is not in the response schema of list_notes; the response has no such field',
      'operationId:listNotes: response.flatten "nope.x" is not in the response schema of list_notes; the response has no such field',
      'operationId:getNote: response.exclude "[].body" is not in the response schema of get_note; did you mean "body"?',
    ]);
    expect(d[0]).toMatchObject({ overlayPath: 'tools["operationId:listNotes"].response.include', line: 3 });
  });

  it('a plain key on a list tool matches per item; a wrapper list is suggested; no schema, no warning', async () => {
    const wrapped = spec31({ '/people': { get: { operationId: 'listPeople', responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { data: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, personalId: { type: 'string' } } } }, total: { type: 'integer' } } } } } } } } }, '/free': { get: { operationId: 'getFree', responses: { '200': { description: 'ok' } } } } });
    const r = await compileText(wrapped, `overlay: 1\ntools:\n  "operationId:listPeople":\n    response: { exclude: ["personalId", "data.personalId", "data[].personalId"] }\n  "operationId:getFree":\n    response: { exclude: ["anything"] }\n`);
    expect(lints(r).map((x) => x.message)).toEqual(['operationId:listPeople: response.exclude "personalId" is not in the response schema of list_people; did you mean "data[].personalId"?']);
    // flatten has no per-item rule: a plain key on a list warns and suggests the [] form
    const fl = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:listNotes":\n    response: { flatten: { "title": "name", "[].body": "text" } }\n`);
    expect(lints(fl).map((x) => x.message)).toEqual(['operationId:listNotes: response.flatten "title" is not in the response schema of list_notes; did you mean "[].title"?']);
    const flat = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:listNotes":\n    response: { exclude: ["body"], include: ["id", "title", "[].state"] }\n`);
    expect(lints(flat)).toEqual([]);
    expect(tool(flat, 'list_notes').outputSchema).toMatchObject({ properties: { items: { items: { properties: { id: {}, title: {}, state: {} } } } } });
    expect(Object.keys((tool(flat, 'list_notes').outputSchema as any).properties.items.items.properties).sort()).toEqual(['id', 'state', 'title']);
  });

  it('a broad selector warns only when a path matches none of its tools', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "tag:notes":\n    response: { exclude: ["body", "bogus"] }\n`);
    expect(lints(r).map((x) => x.message)).toEqual([expect.stringMatching(/^tag:notes: response.exclude "bogus" is not in the response schemas of the \d+ tools it selects; fields there: id, title/)]);
  });

  it('strict: reaches the tool shaping; without include it warns (and limits nothing)', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:listNotes":\n    response: { include: [id, title], strict: true }\n  "operationId:getNote":\n    response: { strict: true }\n`);
    expect(tool(r, 'list_notes').shaping).toEqual({ include: ['id', 'title'], strict: true });
    expect(lints(r).map((x) => x.message)).toEqual(['operationId:getNote: response.strict has no effect without response.include (strict makes include the most a call can return)']);
    // include from another selector counts
    const both = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "*":\n    response: { strict: true }\n  "operationId:getNote":\n    response: { include: [id] }\n`);
    expect(lints(both)).toEqual([]);
  });

  it('redact may name a field flatten creates; exclude and redact add up across selectors', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "*":\n    response: { exclude: [body], redact: [secret_x] }\n  "operationId:listNotes":\n    response: { flatten: { "[].title": heading }, redact: ["[].heading"], exclude: ["[].state"] }\n`);
    expect(lints(r).filter((d) => d.message.includes('heading'))).toEqual([]);
    // a more specific selector's exclude does not bring back what "*" excluded
    expect(tool(r, 'list_notes').shaping).toMatchObject({ exclude: ['body', '[].state'], redact: ['secret_x', '[].heading'], flatten: { '[].title': 'heading' } });
    expect(tool(r, 'get_note').shaping).toMatchObject({ exclude: ['body'] });
    const props = Object.keys((tool(r, 'list_notes').outputSchema as any).properties.items.items.properties);
    expect(props).not.toContain('body');
    expect(props).not.toContain('state');
  });

  it('GraphQL tools: paths are read against the API schema (fields reach past the default selection)', async () => {
    const sdl = 'type Query { "List users." users: [User!]! }\ntype User { id: ID! name: String! friends: [Friend!]! }\ntype Friend { id: ID! secret: String }';
    const r = await compileText(sdl, `overlay: 1\ntools:\n  "graphql:Query.users":\n    response: { exclude: ["friends.secret", "[].friends[].id", "nmae"] }\n`);
    expect((r.tools[0]!.binding as { document: string }).document).not.toContain('friends');
    expect(lints(r).map((d) => d.message)).toEqual(['graphql:Query.users: response.exclude "nmae" is not in the response schema of users; fields there: id, name, friends']);
  });

  it('`graphql` is a patch-op field (the selection of a GraphQL tool)', async () => {
    const { applyOverlayPatch, diffOverlays } = await import('./overlay/patch.js');
    const y = applyOverlayPatch('overlay: 1\n', [{ op: 'set', selector: 'graphql:Query.user', field: 'graphql', value: { selection: '{ id name }' } }]);
    expect(y.changes).toEqual([expect.objectContaining({ field: 'graphql', change: 'added' })]);
    expect(diffOverlays('overlay: 1\n', y.yaml)).toEqual([expect.objectContaining({ target: 'graphql:Query.user', field: 'graphql', change: 'added' })]);
    const r = await compileText('type Query { "Get a user." user(id: ID!): User }\ntype User { id: ID! name: String! email: String }', y.yaml);
    expect((r.tools[0]!.binding as { document: string }).document).toContain('user(id: $id) { id name }');
    const back = applyOverlayPatch(y.yaml, [{ op: 'unset', selector: 'graphql:Query.user', field: 'graphql' }]);
    expect(back.yaml).not.toContain('selection');
  });
});

describe('parseOverlay', () => {
  it('accepts an empty overlay', () => {
    expect(parseOverlay('').overlay).toEqual({ overlay: 1 });
  });
  it('reports YAML errors and schema errors with line numbers', () => {
    expect(parseOverlay('overlay: 1\ntools: [').diagnostics[0]).toMatchObject({ code: 'overlay_yaml' });
    const bad = parseOverlay('overlay: 1\ntools:\n  "operationId:x":\n    hidden: yes-please\n    bogus: 1\n');
    expect(bad.overlay).toBeNull();
    const codes = bad.diagnostics.map((d) => [d.code, d.line]);
    expect(codes).toContainEqual(['overlay_invalid', 4]);
    expect(bad.diagnostics.some((d) => d.message.includes('bogus'))).toBe(true);
    expect(parseOverlay('overlay: 2').diagnostics[0]!.code).toBe('overlay_invalid');
  });
  it('validates response paths', () => {
    const r = parseOverlay('overlay: 1\ntools:\n  "*":\n    response: { include: ["a..b"] }\n');
    expect(r.diagnostics[0]).toMatchObject({ code: 'overlay_path', line: 4 });
  });
  it('rejects invalid tool names', () => {
    expect(parseOverlay('overlay: 1\ntools:\n  "*": { name: Bad-Name }\n').overlay).toBeNull();
  });
});

describe('overlay editor support', () => {
  it('lists selectors of a compiled tool set for completion: *, operationId:, METHOD path, tag:', async () => {
    const { overlaySelectors } = await import('./overlay/selectors.js');
    const r = await compileText(NOTES_SPEC);
    const s = overlaySelectors(r.tools);
    expect(s[0]).toEqual({ selector: '*', kind: 'all', detail: 'every tool' });
    expect(s.find((x) => x.selector === 'operationId:getNote')).toMatchObject({ kind: 'operationId', detail: 'get_note' });
    expect(s.some((x) => x.kind === 'path' && /^GET \//.test(x.selector))).toBe(true);
    expect(new Set(s.map((x) => x.selector)).size).toBe(s.length);
  });

  it('`deprecated` is a patch-op field and reaches the compiled tool', async () => {
    const { applyOverlayPatch } = await import('./overlay/patch.js');
    const y = applyOverlayPatch('overlay: 1\n', [{ op: 'set', selector: 'operationId:getNote', field: 'deprecated', value: true }]).yaml;
    expect(y).toContain('deprecated: true');
    const r = await compileText(NOTES_SPEC, y);
    expect(tool(r, 'get_note').deprecated).toBe(true);
  });
});
