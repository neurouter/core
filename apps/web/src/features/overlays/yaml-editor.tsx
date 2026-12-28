/**
 * CodeMirror 6 YAML editor for the overlay draft. Loaded lazily (its own chunk) so the console's initial bundle stays
 * inside the budget: only the Edit YAML tab pulls it in.
 */
import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { autocompletion, completionKeymap, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { yaml } from '@codemirror/lang-yaml';
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { lintGutter, setDiagnostics, type Diagnostic as CmDiagnostic } from '@codemirror/lint';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from '@codemirror/view';
import { overlayJsonSchema, type Diagnostic, type OverlaySelector } from '@/contract';
import { diagnosticRange } from './form-model';
import { yamlCompletions } from './yaml-complete';

export interface YamlEditorHandle {
  /** Moves the cursor to a 1-based line and scrolls it into view. */
  jumpTo: (line: number) => void;
}

const theme = EditorView.theme({
  '&': { fontSize: '12.5px', border: '1px solid var(--border)', borderRadius: '0.75rem', backgroundColor: 'var(--card)' },
  '&.cm-focused': { outline: '2px solid var(--ring)' },
  '.cm-content': { fontFamily: 'var(--font-mono, ui-monospace, monospace)' },
  '.cm-gutters': { backgroundColor: 'transparent', borderRight: '1px solid var(--border)', borderTopLeftRadius: '0.75rem', borderBottomLeftRadius: '0.75rem' },
  '.cm-scroller': { minHeight: '320px', maxHeight: '62vh' },
});

export default function YamlEditor({ value, onChange, diagnostics, selectors, readOnly, label, handle }: { value: string; onChange: (v: string) => void; diagnostics: readonly Diagnostic[]; selectors: readonly OverlaySelector[]; readOnly: boolean; label: string; handle?: Ref<YamlEditorHandle> }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const selectorsRef = useRef(selectors);
  const ro = useRef(new Compartment());
  useEffect(() => {
    onChangeRef.current = onChange;
    selectorsRef.current = selectors;
  });
  useEffect(() => {
    const schema = overlayJsonSchema();
    const complete = (ctx: CompletionContext): CompletionResult | null => {
      const r = yamlCompletions(ctx.state.doc.toString(), ctx.pos, schema, selectorsRef.current);
      return r ? { from: r.from, options: r.options, validFor: /^[\w"' ./{}:*-]*$/ } : null;
    };
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          indentOnInput(),
          bracketMatching(),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          yaml(),
          autocompletion({ override: [complete] }),
          lintGutter(),
          keymap.of([...defaultKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
          ro.current.of(EditorState.readOnly.of(readOnly)),
          EditorView.contentAttributes.of({ 'aria-label': label }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) onChangeRef.current(u.state.doc.toString());
          }),
          theme,
        ],
      }),
    });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
    // created once; value, diagnostics and readOnly are pushed in by the effects below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // a value from outside (take theirs, a reload) replaces the document; typing round-trips unchanged
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);
  useEffect(() => {
    view.current?.dispatch({ effects: ro.current.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);
  useEffect(() => {
    const v = view.current;
    if (!v) return;
    const doc = v.state.doc.toString();
    const marks: CmDiagnostic[] = diagnostics.map((d) => {
      const r = diagnosticRange(doc, d);
      return { from: r.from, to: r.to, severity: d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info', message: d.message, source: d.code };
    });
    v.dispatch(setDiagnostics(v.state, marks));
  }, [diagnostics]);
  useImperativeHandle(handle, () => ({
    jumpTo: (line: number) => {
      const v = view.current;
      if (!v) return;
      const l = v.state.doc.line(Math.min(Math.max(1, line), v.state.doc.lines));
      v.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: 'center' }) });
      v.focus();
    },
  }));
  return <div ref={host} />;
}
