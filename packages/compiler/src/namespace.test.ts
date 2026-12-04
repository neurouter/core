import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compile, withNamespace } from './compile.js';
import { COUNTRIES, GITHUB_OVERLAY, GITHUB_SUBSET, NOTES_SPEC, PETSTORE, enc, read } from './test/fixtures.js';

const COMPOSITE_OVERLAY = `overlay: 1
composites:
  close_all:
    description: Close every open note in a project.
    inputSchema: { type: object, properties: { project: { type: string } }, required: [project] }
    write: true
    script: |
      notes = preview.list_notes(project=project, state="open")
      return len(notes)
tools:
  "operationId:getNote": { hidden: true }
profiles:
  readers: { tools: [list_notes, get_note] }
`;

const cases: Array<{ name: string; bytes: Uint8Array; overlay?: string }> = [
  { name: 'OpenAPI, composites and a hidden tool', bytes: enc(NOTES_SPEC), overlay: COMPOSITE_OVERLAY },
  { name: 'Petstore', bytes: read(PETSTORE) },
  { name: 'GraphQL SDL', bytes: read(COUNTRIES) },
  { name: 'GitHub subset with its curated overlay', bytes: read(GITHUB_SUBSET), overlay: readFileSync(GITHUB_OVERLAY, 'utf8') },
];

describe('withNamespace: a result renamed for another slug equals compiling under that slug (P1-22)', () => {
  for (const c of cases) {
    it(c.name, async () => {
      const input = (namespace: string) => ({ spec: { bytes: c.bytes }, namespace, ...(c.overlay ? { overlay: c.overlay } : {}) });
      const preview = await compile(input('preview'));
      const direct = await compile(input('my_api'));
      expect(preview.ok).toBe(true);
      // the namespace is really in the output (else this test would prove nothing)
      expect(preview.tools[0]!.pyName.startsWith('preview.')).toBe(true);
      expect(preview).not.toEqual(direct);
      expect(withNamespace(preview, 'my_api')).toEqual(direct);
      // the input result is not changed
      expect(preview.tools[0]!.pyName.startsWith('preview.')).toBe(true);
    }, 60_000);
  }

  it('the same namespace returns the result as is', async () => {
    const r = await compile({ spec: { bytes: enc(NOTES_SPEC) }, namespace: 'notes' });
    expect(withNamespace(r, 'notes')).toBe(r);
  });
});
