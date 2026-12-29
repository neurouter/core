/**
 * CodeMirror 6 editor for composite scripts and the shared `lib` (Python). Loaded lazily, like the YAML editor, so only
 * the Composites tab pulls it in. No Python grammar ships with the console: plain text, 4-space indentation, Tab
 * indents (Escape then Tab leaves the editor, CodeMirror's default).
 */
import { useEffect, useRef } from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, indentOnInput, indentUnit } from '@codemirror/language';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder as cmPlaceholder } from '@codemirror/view';

const theme = EditorView.theme({
  '&': { fontSize: '12.5px', border: '1px solid var(--border)', borderRadius: '0.75rem', backgroundColor: 'var(--card)' },
  '&.cm-focused': { outline: '2px solid var(--ring)' },
  '.cm-content': { fontFamily: 'var(--font-mono, ui-monospace, monospace)' },
  '.cm-gutters': { backgroundColor: 'transparent', borderRight: '1px solid var(--border)', borderTopLeftRadius: '0.75rem', borderBottomLeftRadius: '0.75rem' },
  '.cm-scroller': { minHeight: '180px', maxHeight: '50vh' },
});

export interface PythonEditorProps {
  value: string;
  onChange: (v: string) => void;
  /** Accessible name of the editor's text area. */
  label: string;
  readOnly?: boolean;
  placeholder?: string;
  /** id of an element that describes the editor (hint or error text). */
  describedBy?: string;
  invalid?: boolean;
}

export default function PythonEditor({ value, onChange, label, readOnly = false, placeholder, describedBy, invalid }: PythonEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const ro = useRef(new Compartment());
  const attrs = useRef(new Compartment());
  useEffect(() => {
    onChangeRef.current = onChange;
  });
  const contentAttrs = () => EditorView.contentAttributes.of({ 'aria-label': label, ...(describedBy ? { 'aria-describedby': describedBy } : {}), ...(invalid ? { 'aria-invalid': 'true' } : {}) });
  useEffect(() => {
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
          indentUnit.of('    '),
          EditorState.tabSize.of(4),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          ro.current.of(EditorState.readOnly.of(readOnly)),
          attrs.current.of(contentAttrs()),
          ...(placeholder ? [cmPlaceholder(placeholder)] : []),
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
    // created once; value, readOnly and the attributes are pushed in by the effects below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);
  useEffect(() => {
    view.current?.dispatch({ effects: ro.current.reconfigure(EditorState.readOnly.of(readOnly)) });
  }, [readOnly]);
  useEffect(() => {
    view.current?.dispatch({ effects: attrs.current.reconfigure(contentAttrs()) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [label, describedBy, invalid]);
  return <div ref={host} />;
}
