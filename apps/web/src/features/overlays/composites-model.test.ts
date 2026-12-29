import { describe, expect, it } from 'vitest';
import { createDb, overlayYaml } from '@/mocks/db';
import { compositeFromForm, emptyForm, formOf, readDraftComposites, utf8Bytes } from './composites-model';

describe('readDraftComposites', () => {
  it('reads composites (block-scalar scripts, calls) and the lib from overlay YAML', () => {
    const yaml = [
      'overlay: 1',
      'composites:',
      '  order_digest:',
      '    description: Digest of one order.',
      '    calls: [get_order, legacy_export_orders]',
      '    script: |',
      '      o = acme.get_order(order_id=id)',
      '',
      '      return o',
      'lib: |-',
      '  TZ = "Europe/Berlin"',
    ].join('\n');
    const r = readDraftComposites(yaml);
    expect(r.composites).toEqual([
      { name: 'order_digest', value: { description: 'Digest of one order.', inputSchema: { type: 'object', properties: {} }, write: false, script: 'o = acme.get_order(order_id=id)\n\nreturn o\n', calls: ['get_order', 'legacy_export_orders'] } },
    ]);
    expect(r.lib).toBe('TZ = "Europe/Berlin"');
  });

  it('round-trips what the mock writes', () => {
    const db = createDb({ speed: 0 });
    const s = db.servers[0]!;
    const value = { title: 'T', description: 'D: with a colon', inputSchema: { type: 'object', properties: { a: { type: 'string' } } }, write: true, tags: ['x'], pinned: true, script: 'if x:\n    return 1\n', calls: ['get_order'] };
    s.composites = { published: {}, draft: { digest: value } };
    s.lib = { draft: 'def f():\n    return ops.now_in("America/New_York")' };
    const r = readDraftComposites(overlayYaml(s, true));
    expect(r.composites).toEqual([{ name: 'digest', value }]);
    expect(r.lib).toBe('def f():\n    return ops.now_in("America/New_York")');
  });

  it('is empty for an overlay without composites', () => {
    expect(readDraftComposites('overlay: 1\ntools: {}\n')).toEqual({ composites: [], lib: undefined });
    expect(readDraftComposites('')).toEqual({ composites: [], lib: undefined });
  });
});

describe('compositeFromForm', () => {
  const base = { ...emptyForm(), name: 'order_digest', description: 'Digest.', script: 'return 1' };

  it('leaves empty optional fields out', () => {
    expect(compositeFromForm({ ...base, tags: ' , ', calls: [] })).toEqual({ value: { description: 'Digest.', inputSchema: { type: 'object', properties: {} }, write: false, script: 'return 1' }, errors: null });
  });

  it('validates the name, a taken name and the input schema', () => {
    expect(compositeFromForm({ ...base, name: '1abc' }).errors?.name).toMatch(/snake_case/);
    expect(compositeFromForm(base, ['order_digest']).errors?.name).toMatch(/already a composite/);
    expect(compositeFromForm({ ...base, inputSchema: '"x"' }).errors?.inputSchema).toMatch(/JSON object/);
    expect(compositeFromForm({ ...base, inputSchema: '{' }).errors?.inputSchema).toMatch(/^Not valid JSON/);
    expect(compositeFromForm({ ...base, script: '  ' }).errors?.script).toBeTruthy();
  });

  it('formOf then compositeFromForm keeps the composite', () => {
    const c = { title: 'T', description: 'D', inputSchema: { type: 'object' }, write: true, tags: ['a', 'b'], pinned: true, script: 's', calls: ['get_order'] };
    expect(compositeFromForm(formOf('x', c)).value).toEqual(c);
  });
});

describe('utf8Bytes', () => {
  it('counts bytes, not characters', () => {
    expect(utf8Bytes('€')).toBe(3);
  });
});
