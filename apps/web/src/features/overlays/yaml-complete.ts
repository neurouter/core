/**
 * YAML completion for the overlay editor, without a YAML parser: the key path at the cursor comes from indentation
 * (block style, which is what the console and the CLI write), and the overlay JSON Schema says what may go there.
 * Pure functions, unit-tested; the CodeMirror glue lives in yaml-editor.tsx.
 */
import type { OverlaySelector } from '@/contract';

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; additionalProperties?: Schema | boolean; anyOf?: Schema[]; enum?: unknown[]; const?: unknown; items?: Schema; description?: string };

export interface YamlContext {
  /** Keys from the document root to the mapping the cursor is in. */
  path: string[];
  /** The cursor is where a key goes (start of a line's content), not after `key: `. */
  atKey: boolean;
  /** Key whose value the cursor is in (value position only). */
  key: string | null;
  /** Text typed so far (key or value), for filtering and the replace range. */
  prefix: string;
  /** Offset where `prefix` starts. */
  from: number;
}

const unquote = (k: string) => k.replace(/^["']|["']$/g, '');

/** Where the cursor is: the mapping path, key or value position, and the typed prefix. */
export function yamlContextAt(doc: string, pos: number): YamlContext {
  const before = doc.slice(0, pos);
  const lineStart = before.lastIndexOf('\n') + 1;
  const line = before.slice(lineStart);
  const indent = /^ */.exec(line)![0].length;
  const content = line.slice(indent).replace(/^- /, '');
  const kv = /^("[^"]*"|'[^']*'|[^:#]+):\s*(.*)$/.exec(content);
  const atKey = !kv;
  const prefix = atKey ? content : kv[2]!;
  const from = pos - prefix.length;
  const path: string[] = [];
  let want = indent;
  const lines = doc.slice(0, lineStart).split('\n');
  for (let i = lines.length - 1; i >= 0 && want > 0; i--) {
    const l = lines[i]!;
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const ind = /^ */.exec(l)![0].length;
    if (ind >= want) continue;
    const m = /^\s*(?:- )?("[^"]*"|'[^']*'|[^:#]+):\s*$/.exec(l) ?? /^\s*(?:- )?("[^"]*"|'[^']*'|[^:#]+):/.exec(l);
    if (m) path.unshift(unquote(m[1]!.trim()));
    want = ind;
  }
  return { path, atKey, key: kv ? unquote(kv[1]!.trim()) : null, prefix, from };
}

/** The schema node at a key path (`tools.<selector>.risk` → the risk object). */
export function schemaAt(root: Schema, path: readonly string[]): Schema | null {
  let s: Schema | null = root;
  for (const k of path) {
    if (!s) return null;
    s = pickObject(s);
    if (!s) return null;
    s = s.properties?.[k] ?? (typeof s.additionalProperties === 'object' ? s.additionalProperties : null);
  }
  return s ? pickObject(s) ?? s : null;
}

function pickObject(s: Schema): Schema | null {
  if (s.properties || typeof s.additionalProperties === 'object') return s;
  return s.anyOf?.find((x) => x.properties || typeof x.additionalProperties === 'object') ?? null;
}

export interface Completion {
  label: string;
  type: 'property' | 'keyword' | 'constant' | 'variable';
  detail?: string;
  apply?: string;
}

/**
 * Completions at the cursor: schema keys in a mapping, selectors (operationIds, `METHOD /path`, GraphQL fields, tags,
 * `*`) under `tools:`, `true`/`false` and enum values in a value position.
 */
export function yamlCompletions(doc: string, pos: number, schema: Record<string, unknown>, selectors: readonly OverlaySelector[]): { from: number; options: Completion[] } | null {
  const ctx = yamlContextAt(doc, pos);
  const root = schema as Schema;
  if (ctx.atKey) {
    if (ctx.path.length === 1 && ctx.path[0] === 'tools') {
      // an opening quote already typed: the options replace what follows it and close it (the editor filters on the
      // text after `from`, which must not include the quote)
      const q = /^["']/.exec(ctx.prefix)?.[0];
      if (q) return { from: ctx.from + 1, options: selectors.map((s) => ({ label: s.selector, type: 'variable' as const, detail: s.detail, apply: `${s.selector}${q}:` })) };
      return {
        from: ctx.from,
        options: selectors.map((s) => ({ label: s.selector, type: 'variable' as const, detail: s.detail, apply: `${/^[A-Za-z_][\w:.-]*$/.test(s.selector) ? s.selector : JSON.stringify(s.selector)}:` })),
      };
    }
    const node = schemaAt(root, ctx.path);
    if (!node?.properties) return null;
    return { from: ctx.from, options: Object.entries(node.properties).map(([k, v]) => ({ label: k, type: 'property' as const, detail: typeName(v), apply: `${k}: ` })) };
  }
  if (!ctx.key) return null;
  const node = schemaAt(root, ctx.path);
  const v = node?.properties?.[ctx.key] ?? (node && typeof node.additionalProperties === 'object' ? node.additionalProperties : undefined);
  if (!v) return null;
  const values = valueOptions(v);
  return values.length ? { from: ctx.from, options: values.map((x) => ({ label: x, type: 'constant' as const })) } : null;
}

function valueOptions(s: Schema): string[] {
  if (s.enum) return s.enum.map((e) => (typeof e === 'string' ? e : JSON.stringify(e)));
  if (s.const !== undefined) return [JSON.stringify(s.const)];
  const types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  if (types.includes('boolean')) return ['true', 'false'];
  if (s.anyOf) return [...new Set(s.anyOf.flatMap(valueOptions))];
  return [];
}

function typeName(s: Schema): string {
  if (s.anyOf) return s.anyOf.map(typeName).join(' | ');
  return Array.isArray(s.type) ? s.type.join(' | ') : (s.type ?? '');
}
