import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { HttpBinding } from '@neurouter/shared';
import { detectSpec, specFormatOf } from './compile.js';
import { cleanDescription } from './openapi/compile-openapi.js';
import { compileFile, compileText, GITHUB_FULL, GITHUB_OVERLAY, GITHUB_SUBSET, NOTES_SPEC, PETSTORE, spec31 } from './test/fixtures.js';

describe('OpenAPI pipeline', () => {
  it('compiles the Petstore 3.0 spec to 19 tools', async () => {
    const r = await compileFile(PETSTORE, undefined, 'petstore');
    expect(r.format).toBe('openapi-3.0');
    expect(r.ok).toBe(true);
    expect(r.operationCount).toBe(19);
    expect(r.tools).toHaveLength(19);
    expect(r.title).toBe('Swagger Petstore - OpenAPI 3.0');
    const get = r.tools.find((t) => t.name === 'get_pet_by_id')!;
    expect(get.pyName).toBe('petstore.get_pet_by_id');
    expect(get.risk).toMatchObject({ readOnly: true, write: false, destructive: false });
    expect((get.binding as HttpBinding).params).toEqual([{ arg: 'pet_id', in: 'path', name: 'petId', required: true }]);
    expect(get.key).toBe('operationId:getPetById');
    const del = r.tools.find((t) => t.name === 'delete_pet')!;
    expect(del.risk).toMatchObject({ destructive: true, write: true, idempotent: true });
    expect(r.pythonStubs.petstore).toContain('def get_pet_by_id(*, pet_id: int) -> Pet:');
    expect(r.lint.score).toBeGreaterThan(50);
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('converts Swagger 2.0 to OpenAPI 3.1 before compiling (info spec_converted)', async () => {
    const swagger = [
      'swagger: "2.0"',
      'info: {title: Old Notes, version: "1.0"}',
      'host: api.example.test',
      'basePath: /v1',
      'schemes: [https]',
      'paths:',
      '  /notes/{id}:',
      '    get:',
      '      operationId: getNote',
      '      summary: Get a note',
      '      produces: [application/json]',
      '      parameters:',
      '        - {name: id, in: path, required: true, type: string}',
      '        - {name: fields, in: query, type: array, items: {type: string}, collectionFormat: csv}',
      '      responses:',
      "        '200': {description: ok, schema: {$ref: '#/definitions/Note'}}",
      '  /notes:',
      '    post:',
      '      operationId: createNote',
      '      summary: Create a note',
      '      consumes: [application/x-www-form-urlencoded]',
      '      parameters:',
      '        - {name: title, in: formData, required: true, type: string}',
      '      responses:',
      "        '201': {description: created, schema: {$ref: '#/definitions/Note'}}",
      'definitions:',
      '  Note: {type: object, properties: {id: {type: string}, title: {type: string}}}',
    ].join('\n');
    const r = await compileText(swagger);
    expect(r.ok).toBe(true);
    expect(r.format).toBe('openapi-3.0');
    expect(r.serverUrl).toBe('https://api.example.test/v1');
    expect(r.diagnostics.find((d) => d.code === 'spec_converted')).toMatchObject({ severity: 'info', message: 'Swagger 2.0 was converted to OpenAPI 3.1.1 before compiling' });
    expect(r.tools.map((t) => t.name)).toEqual(['get_note', 'create_note']);
    const get = r.tools[0]!;
    expect((get.binding as HttpBinding).params.map((p) => [p.arg, p.in])).toEqual([['id', 'path'], ['fields', 'query']]);
    expect(get.outputSchema).toMatchObject({ type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } });
    const create = r.tools[1]!;
    expect((create.binding as HttpBinding).body).toMatchObject({ contentType: 'application/x-www-form-urlencoded', spread: true, properties: ['title'] });
    expect(create.inputSchema.required).toEqual(['title']);
    expect(detectSpec(new TextEncoder().encode(swagger)).format).toBe('swagger-2.0');
    expect(specFormatOf({ format: 'swagger-2.0' })).toBe('openapi-3.0');
  });

  it('rejects Swagger 1.x with spec_unsupported', async () => {
    const r = await compileText(JSON.stringify({ swagger: '1.2', info: { title: 'x', version: '1' }, paths: {} }));
    expect(r.ok).toBe(false);
    expect(r.tools).toEqual([]);
    expect(r.diagnostics[0]).toMatchObject({ severity: 'error', code: 'spec_unsupported', message: 'Swagger 1.2 is not supported; use Swagger 2.0 or OpenAPI 3.x' });
  });

  it('reports garbage as spec_invalid without throwing', async () => {
    const r = await compileText('::: not a spec :::');
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'spec_invalid')).toBe(true);
  });

  it('handles an OpenAPI 3.1 spec (type arrays, examples)', async () => {
    const r = await compileText(NOTES_SPEC);
    expect(r.format).toBe('openapi-3.1');
    expect(r.tools.map((t) => t.name)).toEqual(['list_notes', 'create_note', 'get_note', 'delete_note', 'update_note']);
    const list = r.tools[0]!;
    expect(list.outputSchema).toMatchObject({ type: 'object', 'x-neurouter-wrapped': 'items', properties: { items: { type: 'array' } } });
    expect((list.binding as HttpBinding).pagination).toEqual({ style: 'page', param: 'page' });
  });

  it('keeps a form body encoding (style/explode only); JSON bodies and form bodies without one have none', async () => {
    const form = (encoding?: unknown) => ({ schema: { type: 'object', properties: { meta: { type: 'object' }, ids: { type: 'array', items: { type: 'string' } }, name: { type: 'string' } } }, ...(encoding ? { encoding } : {}) });
    const ok = { '200': { description: 'ok' } };
    const r = await compileText(
      spec31({
        '/a': { post: { operationId: 'a', requestBody: { content: { 'application/x-www-form-urlencoded': form({ meta: { style: 'deepObject', explode: true }, ids: { style: 'form', explode: false }, name: { contentType: 'text/plain' } }) } }, responses: ok } },
        '/b': { post: { operationId: 'b', requestBody: { content: { 'application/x-www-form-urlencoded': form() } }, responses: ok } },
        '/c': { post: { operationId: 'c', requestBody: { content: { 'application/json': form({ meta: { style: 'deepObject' } }) } }, responses: ok } },
      }),
    );
    const body = (name: string) => (r.tools.find((t) => t.name === name)!.binding as HttpBinding).body;
    expect(body('a')?.encoding).toEqual({ meta: { style: 'deepObject', explode: true }, ids: { style: 'form', explode: false } });
    expect(body('b')).not.toHaveProperty('encoding');
    expect(body('c')).not.toHaveProperty('encoding');
  });

  it('derives names from method + path when operationId is missing', async () => {
    const r = await compileText(spec31({ '/repos/{owner}/issues': { get: { summary: 'List issues', responses: { '200': { description: 'ok' } } } } }));
    expect(r.tools[0]!.name).toBe('get_repos_by_owner_issues');
    expect(r.tools[0]!.key).toBe('GET /repos/{owner}/issues');
  });

  it('cleans descriptions: HTML stripped, fallback to METHOD path with a diagnostic', async () => {
    const r = await compileText(
      spec31({
        '/a': { get: { operationId: 'a', summary: 'Get <b>things</b>', description: 'Line\n\n\n\nmore', responses: { '200': { description: 'ok' } } } },
        '/b': { get: { operationId: 'b', responses: { '200': { description: 'ok' } } } },
      }),
    );
    expect(r.tools[0]!.description).toBe('Get things\n\nLine\n\nmore');
    expect(r.tools[1]!.description).toBe('GET /b');
    expect(r.diagnostics.some((d) => d.code === 'description_missing')).toBe(true);
  });

  it('honours x-neurouter-risk', async () => {
    const r = await compileText(spec31({ '/search': { post: { operationId: 'search', 'x-neurouter-risk': { readOnly: true }, responses: { '200': { description: 'ok' } } } } }));
    expect(r.tools[0]!.risk).toMatchObject({ readOnly: true, write: false });
  });

  it('keeps x-neurouter-list: false on the output schema (the answer is one object)', async () => {
    const res = { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { yaml: { type: 'string' }, changes: { type: 'array', items: { type: 'object' } } } } } } } };
    const r = await compileText(spec31({ '/draft': { patch: { operationId: 'edit', 'x-neurouter-list': false, responses: res } }, '/other': { patch: { operationId: 'other', responses: res } } }));
    expect(r.tools.find((t) => t.name === 'edit')!.outputSchema).toMatchObject({ 'x-neurouter-list': false });
    expect(r.tools.find((t) => t.name === 'other')!.outputSchema).not.toHaveProperty('x-neurouter-list');
  });

  it('compiles the GitHub subset (48 ops) and the curated overlay raises the lint score', async () => {
    const raw = await compileFile(GITHUB_SUBSET, undefined, 'github');
    expect(raw.ok).toBe(true);
    expect(raw.tools).toHaveLength(48);
    const curated = await compileFile(GITHUB_SUBSET, fs.readFileSync(GITHUB_OVERLAY, 'utf8'), 'github');
    expect(curated.ok).toBe(true);
    expect(curated.orphanedOverlayKeys).toEqual([]);
    expect(curated.tools.filter((t) => !t.hidden)).toHaveLength(41);
    expect(curated.lint.score).toBeGreaterThan(raw.lint.score + 20);
    expect(curated.profiles.triage).toContain('triage_stale_issues');
  });

  it.skipIf(!fs.existsSync(GITHUB_FULL))('compiles the full GitHub spec in < 20 s with 0 errors', async () => {
    const t0 = Date.now();
    const r = await compileFile(GITHUB_FULL, undefined, 'github');
    const ms = Date.now() - t0;
    expect(ms).toBeLessThan(20_000);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.tools.length).toBeGreaterThan(800);
    expect(r.lint.score).toBeGreaterThan(0);
  }, 30_000);
});

describe('cleanDescription: Markdown links in purposes', () => {
  it('keeps the link text and drops the URL and images', () => {
    expect(cleanDescription('[List repository issues](https://docs.example.com/rest/issues#list-repository-issues)', undefined, 'x').text).toBe('List repository issues');
    expect(cleanDescription(undefined, 'The API returns a [`301 Moved Permanently` status](https://docs.example.com/x_(y)) if the issue was transferred.', 'x').text).toBe(
      'The API returns a `301 Moved Permanently` status if the issue was transferred.',
    );
    expect(cleanDescription(undefined, 'See [the guide](https://e.com/g "Guide") ![logo](https://e.com/l.png)and more.', 'x').text).toBe('See the guide and more.');
    // GitHub admonitions and bracketed text without a target stay as written
    expect(cleanDescription(undefined, '> [!NOTE]\n> Read [docs] first.', 'x').text).toBe('> [!NOTE]\n> Read [docs] first.');
  });
});
