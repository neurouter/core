import { tokenize } from './tokenize.js';

/**
 * The functions of namespace `ns` a script names (`<ns>.<fn>`, outside strings and comments), in order of first use.
 * Composite checks use it: a function the script names but its `calls` does not list, a hidden tool it names.
 */
export function scriptToolRefs(code: string, ns: string): string[] {
  const toks = tokenize(code).tokens.filter((t) => t.type !== 'COMMENT');
  const out: string[] = [];
  for (let i = 0; i + 2 < toks.length; i++) {
    const a = toks[i]!;
    const dot = toks[i + 1]!;
    const fn = toks[i + 2]!;
    if (a.type !== 'NAME' || a.value !== ns || dot.type !== 'OP' || dot.value !== '.' || fn.type !== 'NAME') continue;
    const prev = toks[i - 1];
    if (prev?.type === 'OP' && prev.value === '.') continue;
    if (!out.includes(fn.value)) out.push(fn.value);
  }
  return out;
}

/**
 * What the overlay `lib` would make a composite call: the tools (`<ns>.<fn>`) named by its top-level code (run before
 * every script) and by each top-level function, and the lib functions each function calls.
 */
export interface LibRefs {
  always: string[];
  defs: Map<string, { refs: string[]; calls: string[] }>;
}

export function libToolRefs(lib: string, ns: string): LibRefs {
  const toks = tokenize(lib).tokens.filter((t) => t.type !== 'COMMENT');
  const always: string[] = [];
  const defs = new Map<string, { refs: string[]; calls: string[] }>();
  const names = new Map<string | null, string[]>();
  let level = 0;
  let cur: string | null = null;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.type === 'INDENT') level++;
    else if (t.type === 'DEDENT') {
      level--;
      if (level === 0) cur = null;
    } else if (level === 0 && t.type === 'NAME' && t.value === 'def' && toks[i + 1]?.type === 'NAME') {
      cur = toks[i + 1]!.value;
      if (!defs.has(cur)) defs.set(cur, { refs: [], calls: [] });
      i++;
      continue;
    }
    const prev = toks[i - 1];
    const dot = toks[i + 1];
    const fn = toks[i + 2];
    if (t.type === 'NAME' && t.value === ns && dot?.type === 'OP' && dot.value === '.' && fn?.type === 'NAME' && !(prev?.type === 'OP' && prev.value === '.')) {
      const into = cur ? defs.get(cur)!.refs : always;
      if (!into.includes(fn.value)) into.push(fn.value);
      i += 2;
      continue;
    }
    if (t.type === 'NAME' && dot?.type === 'OP' && dot.value === '(' && !(prev?.type === 'OP' && prev.value === '.')) names.set(cur, [...(names.get(cur) ?? []), t.value]);
  }
  for (const [d, v] of defs) v.calls = [...new Set((names.get(d) ?? []).filter((n) => defs.has(n) && n !== d))];
  // top-level code that calls lib functions runs them for every composite
  for (const n of reachableDefs(names.get(null) ?? [], defs)) for (const r of defs.get(n)!.refs) if (!always.includes(r)) always.push(r);
  return { always, defs };
}

/** The lib functions reachable from the names a script calls (transitively through the lib's own calls). */
export function reachableDefs(called: readonly string[], defs: LibRefs['defs']): string[] {
  const seen = new Set<string>();
  const queue = called.filter((n) => defs.has(n));
  while (queue.length) {
    const n = queue.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    queue.push(...defs.get(n)!.calls);
  }
  return [...seen];
}

/** The names a script calls as plain functions (`name(`), for the lib functions it uses. */
export function calledNames(code: string): string[] {
  const toks = tokenize(code).tokens.filter((t) => t.type !== 'COMMENT');
  const out = new Set<string>();
  for (let i = 0; i + 1 < toks.length; i++) {
    const t = toks[i]!;
    const prev = toks[i - 1];
    if (t.type === 'NAME' && toks[i + 1]!.type === 'OP' && toks[i + 1]!.value === '(' && !(prev?.type === 'OP' && prev.value === '.')) out.add(t.value);
  }
  return [...out];
}

/**
 * What makes a `lib` unusable before a script, beyond the script rules: a top-level `return` (it would end every
 * composite there) or a last line that ends in a line continuation (it would join the script's first line).
 */
export function libProblem(lib: string): { line: number; message: string } | null {
  let level = 0;
  for (const t of tokenize(lib).tokens) {
    if (t.type === 'INDENT') level++;
    else if (t.type === 'DEDENT') level--;
    else if (level === 0 && t.type === 'NAME' && t.value === 'return' && !t.inFString) return { line: t.line, message: 'return outside a function. The lib holds helper functions and constants; return from the composite script.' };
  }
  const lines = lib.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');
  if (/\\$/.test(lines[lines.length - 1] ?? '')) return { line: lines.length, message: 'the last line ends in a line continuation (\\), which would join it to the script. End the lib with a complete line.' };
  return null;
}
