import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { Overlay, OverlayPatchOp, type CompositeBinding } from '@neurouter/shared';
import { applyOverlayPatch, diffOverlays } from './overlay/patch.js';
import { scriptToolRefs } from './script/composite.js';
import { generateOpsStub } from './stubs.js';
import { generateOpsStubV2, scriptCommonTypeStubs, scriptPrelude } from './script-api.js';
import { compileText, NOTES_SPEC } from './test/fixtures.js';

/** An overlay that hides get_note and lists it in a composite's `calls`. */
function overlay(composite: string, extra = ''): string {
  return `overlay: 1
tools:
  "operationId:getNote": { hidden: true }
  "operationId:deleteNote": { hidden: true }
composites:
${composite}${extra}`;
}

const NOTE_SUMMARY = `  note_summary:
    description: Summarize one note.
    inputSchema: { type: object, properties: { project: { type: string }, note_id: { type: string } }, required: [project, note_id] }
    calls: [get_note]
    script: |
      n = test.get_note(project=project, note_id=note_id)
      return {"title": n["title"]}
`;

const codes = (r: Awaited<ReturnType<typeof compileText>>, severity?: 'error' | 'warning') => r.diagnostics.filter((d) => (severity ? d.severity === severity : true) && (d.code.startsWith('overlay_composite') || d.code.startsWith('overlay_lib'))).map((d) => d.code);

describe('composites: calls', () => {
  it('a composite may list a hidden tool; the binding carries calls (and lib); the tool stays hidden', async () => {
    const r = await compileText(NOTES_SPEC, overlay(NOTE_SUMMARY, 'lib: |\n  def title_of(n):\n      return n["title"]\n'));
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    const c = r.tools.find((t) => t.name === 'note_summary')!;
    expect(c.binding).toMatchObject({ type: 'composite', calls: ['get_note'], lib: 'def title_of(n):\n    return n["title"]\n' } satisfies Partial<CompositeBinding>);
    expect(r.tools.find((t) => t.name === 'get_note')!.hidden).toBe(true);
    expect(codes(r)).toEqual([]);
  });

  it('unknown names, composites, itself and a write tool on a read composite are errors', async () => {
    const bad = `  bad:
    description: Bad calls.
    calls: [nope, bad, other, delete_note]
    script: return 1
  other:
    description: Another composite.
    script: return 2
`;
    const r = await compileText(NOTES_SPEC, overlay(bad));
    expect(r.ok).toBe(false);
    const msgs = r.diagnostics.filter((d) => d.code === 'overlay_composite_calls').map((d) => d.message);
    expect(msgs).toEqual([
      'composites.bad: calls lists unknown tool "nope"',
      'composites.bad: calls lists the composite itself',
      'composites.bad: calls lists the composite "other" (a composite script calls API tools only)',
      'composites.bad: calls lists the write tool "delete_note", but the composite is not a write (set write: true)',
    ]);
    expect(r.diagnostics.find((d) => d.code === 'overlay_composite_calls')!.overlayPath).toBe('composites.bad.calls');
  });

  it('a write composite may list a hidden write tool', async () => {
    const r = await compileText(NOTES_SPEC, overlay(`  purge:\n    description: Delete a note.\n    write: true\n    calls: [delete_note]\n    script: return test.delete_note(project=project, note_id=note_id)\n`));
    expect(codes(r, 'error')).toEqual([]);
  });

  it('warns about a call the list leaves out, a hidden tool called without calls, and an unknown function', async () => {
    const r = await compileText(
      NOTES_SPEC,
      overlay(`  listed:
    description: Lists one, calls two.
    calls: [get_note]
    script: |
      a = test.get_note(project="p", note_id="1")
      b = test.list_notes(project="p")  # test.update_note in a comment is not a call
      return "test.create_note in a string is not a call"
  unlisted:
    description: No calls, but a hidden tool.
    script: return test.get_note(project="p", note_id="1")
  typo:
    description: A function the server does not have.
    script: return test.get_notes(project="p")
`),
    );
    expect(r.ok).toBe(true);
    const warn = r.diagnostics.filter((d) => d.code.startsWith('overlay_composite_')).map((d) => d.message);
    expect(warn).toEqual([
      'composites.listed: the script calls test.list_notes, but calls does not list "list_notes"',
      'composites.unlisted: the script calls test.get_note, a hidden tool; list "get_note" in calls or the call will fail',
      'composites.typo: the script calls test.get_notes, which is not a tool of this server',
    ]);
  });

  it('script rule violations in a composite script are warnings', async () => {
    const r = await compileText(NOTES_SPEC, overlay(`  imports:\n    description: Imports a module.\n    script: |\n      import os\n      return 1\n`));
    expect(r.ok).toBe(true);
    expect(r.diagnostics.find((d) => d.code === 'overlay_composite_script')).toMatchObject({ severity: 'warning', message: expect.stringContaining('composites.imports: script line 1: Imports are not allowed') });
  });

  it('the function names the checks use are the built tools\' Python names', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:getNote": { name: read_note }\ncomposites:\n  c:\n    description: Reads a note.\n    script: return test.read_note(project="p", note_id="1")\n`);
    expect(r.tools.find((t) => t.name === 'read_note')!.pyName).toBe('test.read_note');
    expect(codes(r)).toEqual([]);
  });

  it('uses the final tool names (a renamed tool is listed by its new name)', async () => {
    const r = await compileText(NOTES_SPEC, `overlay: 1\ntools:\n  "operationId:getNote": { name: read_note, hidden: true }\ncomposites:\n  c:\n    description: Reads a note.\n    calls: [read_note]\n    script: return test.read_note(project="p", note_id="1")\n`);
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    expect(codes(r)).toEqual([]);
  });
});

describe('composites: lib', () => {
  it('a lib that breaks the script rules is an error naming the lib line', async () => {
    const r = await compileText(NOTES_SPEC, overlay(NOTE_SUMMARY, 'lib: |\n  def ok():\n      return 1\n  import json\n'));
    expect(r.ok).toBe(false);
    expect(r.diagnostics.find((d) => d.code === 'overlay_lib_invalid')).toMatchObject({ severity: 'error', overlayPath: 'lib', message: expect.stringMatching(/^lib line 3: Imports are not allowed/) });
  });

  it('a top-level return in the lib is an error (it would end every composite)', async () => {
    const r = await compileText(NOTES_SPEC, overlay(NOTE_SUMMARY, 'lib: |\n  X = 1\n  return X\n'));
    expect(r.diagnostics.find((d) => d.code === 'overlay_lib_invalid')?.message).toMatch(/^lib line 2: return outside a function/);
  });

  it('a lib is checked with the contract-1 rules (getattr is refused: composites may run under either contract)', async () => {
    const r = await compileText(NOTES_SPEC, overlay(NOTE_SUMMARY, 'lib: |\n  def f(x):\n      return getattr(x, "a")\n'));
    expect(r.diagnostics.find((d) => d.code === 'overlay_lib_invalid')?.message).toMatch(/^lib line 2: 'getattr' is not available/);
  });

  it('a lib that ends in a line continuation is an error (it would join the script)', async () => {
    const r = await compileText(NOTES_SPEC, overlay(NOTE_SUMMARY, 'lib: |\n  X = 1 + \\\n'));
    expect(r.diagnostics.find((d) => d.code === 'overlay_lib_invalid')?.message).toMatch(/^lib line 1: the last line ends in a line continuation/);
  });

  it('lib calls are checked against each composite that reaches them', async () => {
    const lib = 'lib: |\n  def note_title(p, n):\n      return test.get_note(project=p, note_id=n)["title"]\n  def unused():\n      return test.delete_note(project="p", note_id="1")\n  def outer(p, n):\n      return note_title(p, n)\n';
    const r = await compileText(
      NOTES_SPEC,
      overlay(`  listed:\n    description: Lists get_note and uses the lib.\n    calls: [get_note]\n    script: return outer(project, note_id)\n  unlisted:\n    description: Uses the lib without listing get_note.\n    script: return outer(project, note_id)\n  plain:\n    description: Does not use the lib.\n    script: return 1\n`, lib),
    );
    const warn = r.diagnostics.filter((d) => d.code === 'overlay_composite_unlisted_call').map((d) => d.message);
    expect(warn).toEqual(['composites.unlisted: the lib calls test.get_note, a hidden tool; list "get_note" in calls or the call will fail']);
  });

  it('a lib without composites is a warning', async () => {
    const r = await compileText(NOTES_SPEC, 'overlay: 1\nlib: |\n  X = 1\n');
    expect(r.ok).toBe(true);
    expect(codes(r, 'warning')).toEqual(['overlay_lib_unused']);
  });

  it('the schema caps the lib at 16 KiB', () => {
    expect(Overlay.safeParse({ overlay: 1, lib: 'x'.repeat(16384) }).success).toBe(true);
    expect(Overlay.safeParse({ overlay: 1, lib: 'x'.repeat(16385) }).success).toBe(false);
    expect(Overlay.safeParse({ overlay: 1, composites: { c: { description: 'd', script: 'return 1', calls: ['Bad-Name'] } } }).success).toBe(false);
  });
});

describe('composites: patch ops and diffs', () => {
  it('set_lib / unset_lib edit the lib as a block, with lib change records; diffs report it', () => {
    const lib = 'def fmt(x):\n    return str(x)\n';
    const set = applyOverlayPatch('overlay: 1\n# keep me\n', [{ op: 'set_lib', value: lib }]);
    expect(set.yaml).toContain('# keep me');
    expect(set.yaml).toContain('lib: |\n  def fmt(x):\n      return str(x)\n');
    expect(set.changes).toEqual([{ kind: 'lib', target: 'lib', field: null, change: 'added', before: undefined, after: lib }]);
    expect(applyOverlayPatch(set.yaml, [{ op: 'set_lib', value: 'X = 1' }]).changes[0]).toMatchObject({ kind: 'lib', change: 'changed', before: lib });
    const unset = applyOverlayPatch(set.yaml, [{ op: 'unset_lib' }]);
    expect(unset.yaml).not.toContain('lib');
    expect(unset.changes).toEqual([{ kind: 'lib', target: 'lib', field: null, change: 'removed', before: lib }]);
    expect(applyOverlayPatch('overlay: 1\n', [{ op: 'unset_lib' }]).changes).toEqual([]);
    expect(diffOverlays('overlay: 1\n', set.yaml)).toEqual([{ kind: 'lib', target: 'lib', field: null, change: 'added', before: undefined, after: lib }]);
    expect(diffOverlays(set.yaml, unset.yaml)).toMatchObject([{ kind: 'lib', change: 'removed' }]);
  });

  it('set_composite keeps calls and writes a multi-line script as a block', () => {
    const r = applyOverlayPatch('overlay: 1\n', [{ op: 'set_composite', name: 'summary', value: { description: 'Sum.', script: 'a = 1\nreturn a', calls: ['get_note'] } }]);
    expect(r.yaml).toContain('calls:\n      - get_note');
    expect(r.yaml).toContain('script: |-\n      a = 1\n      return a');
    expect(Overlay.parse(parse(r.yaml)).composites!.summary!.calls).toEqual(['get_note']);
  });

  it('the patch op schema takes set_lib and unset_lib only in their shape', () => {
    expect(OverlayPatchOp.safeParse({ op: 'set_lib', value: 'X = 1' }).success).toBe(true);
    expect(OverlayPatchOp.safeParse({ op: 'set_lib', value: '' }).success).toBe(false);
    expect(OverlayPatchOp.safeParse({ op: 'unset_lib' }).success).toBe(true);
  });
});

describe('scriptToolRefs', () => {
  it('finds <ns>.<fn> outside strings and comments, once each, in order', () => {
    expect(scriptToolRefs('a = test.get_note(x=1)\n# test.nope()\ns = "test.nah"\nb = test.list_notes.pages()\nc = test.get_note(x=2)\nd = other.test.x', 'test')).toEqual(['get_note', 'list_notes']);
  });
});

describe('time helpers in the script API', () => {
  it('every stub, type declaration and the contract-2 prelude offer to_local, from_local and now_in', () => {
    for (const text of [generateOpsStub([]), generateOpsStubV2([], false), scriptCommonTypeStubs([], false)]) {
      expect(text).toMatch(/def to_local\((self, )?iso: str \| list\[str\], tz: str\) -> Any/);
      expect(text).toMatch(/def from_local\((self, )?local: str \| list\[str\], tz: str\) -> Any/);
      expect(text).toMatch(/def now_in\((self, )?tz: str = "UTC"\) -> Any/);
    }
    const prelude = scriptPrelude([{ ns: 'test', functions: [] }], [], false);
    expect(prelude).toContain('    def to_local(self, iso, tz):\n        return _nr_m_ops.to_local(iso=iso, tz=tz)');
    expect(prelude).toContain('    def now_in(self, tz="UTC"):\n        return _nr_m_ops.now_in(tz=tz)');
  });
});
