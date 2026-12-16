import { tokenize, type Token } from '../code/tokenize.js';

/**
 * The static pre-check of batch approvals (docs/approvals.md), part 1: in an environment with approval policies, every function a
 * script calls must be named literally, so the approval flow knows before any call which writes the script may make.
 * Monty's restricted Python has no imports, `eval`/`exec`, `globals()` or `setattr`; the ways left to pick a function
 * by a computed name are `getattr(ns, name)`, `ops.parallel([(name, …)])`, `ops.pages(name, …)`, `ops.call(name, …)`
 * and `_nr.call(fn=name, …)`. Each of those must get a string literal (not an f-string, not a concatenation).
 * Aliasing (`f = ns.create_refund`) is fine: the name is in the text.
 */
export interface DynamicName {
  line: number;
  col: number;
  /** The call that names a function by a computed value. */
  call: string;
}

export interface LiteralNames {
  /** Function names given as string literals (`"ns.fn"` or `"fn"`), as written. */
  literals: string[];
  dynamic: DynamicName[];
}

const SKIP = new Set(['COMMENT', 'NEWLINE', 'INDENT', 'DEDENT']);

/** The text of a plain string literal token (no f-string), or null. */
function literalOf(t: Token | undefined): string | null {
  if (!t || t.type !== 'STRING' || t.inFString) return null;
  const m = /^([rRbBuU]{0,2})('''|"""|'|")([\s\S]*)\2$/.exec(t.value);
  if (!m) return null;
  return m[3]!;
}

const isOp = (t: Token | undefined, v: string) => t?.type === 'OP' && t.value === v;

export function literalNames(code: string): LiteralNames {
  const toks = tokenize(code).tokens.filter((t) => !SKIP.has(t.type));
  const literals: string[] = [];
  const dynamic: DynamicName[] = [];
  /** Index of the token closing the bracket opened at `i`. */
  const closing = (i: number): number => {
    const open = toks[i]!;
    for (let j = i + 1; j < toks.length; j++) if (toks[j]!.type === 'OP' && /^[)\]}]$/.test(toks[j]!.value) && toks[j]!.depth === open.depth) return j;
    return toks.length - 1;
  };
  /** Argument `n` (0-based, positional) of the call whose `(` is at `i`: [start, end) token indexes, or null. */
  const arg = (i: number, n: number): [number, number] | null => {
    const end = closing(i);
    const inner = toks[i]!.depth + 1;
    let start = i + 1;
    let k = 0;
    for (let j = i + 1; j <= end; j++) {
      const t = toks[j]!;
      if (j === end || (isOp(t, ',') && t.depth === inner)) {
        if (k === n) return start < j ? [start, j] : null;
        k++;
        start = j + 1;
      }
    }
    return null;
  };
  /** The keyword argument `name=` of the call at `i`: [start, end), or null. */
  const kwarg = (i: number, name: string): [number, number] | null => {
    const end = closing(i);
    const inner = toks[i]!.depth + 1;
    for (let j = i + 1; j < end; j++) {
      const t = toks[j]!;
      if (t.type === 'NAME' && t.value === name && isOp(toks[j + 1], '=') && t.depth === inner && (isOp(toks[j - 1], '(') || isOp(toks[j - 1], ','))) {
        let e = j + 2;
        while (e < end && !(isOp(toks[e], ',') && toks[e]!.depth === inner)) e++;
        return [j + 2, e];
      }
    }
    return null;
  };
  /** A single string literal spanning [s, e). */
  const single = (r: [number, number] | null): string | null => (r && r[1] - r[0] === 1 ? literalOf(toks[r[0]]) : null);
  const flag = (t: Token, call: string) => dynamic.push({ line: t.line, col: t.col, call });

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.type !== 'NAME' || isOp(toks[i - 1], '.')) continue;
    // getattr(obj, "name")
    if (t.value === 'getattr' && isOp(toks[i + 1], '(')) {
      const v = single(arg(i + 1, 1));
      if (v === null) flag(t, 'getattr');
      else literals.push(v);
      continue;
    }
    // ops.parallel / ops.pages / ops.call, _nr.call
    if ((t.value === 'ops' || t.value === '_nr') && isOp(toks[i + 1], '.') && toks[i + 2]?.type === 'NAME' && isOp(toks[i + 3], '(')) {
      const fn = toks[i + 2]!.value;
      const open = i + 3;
      const name = `${t.value}.${fn}`;
      if (t.value === '_nr' && fn === 'call') {
        const v = single(kwarg(open, 'fn') ?? arg(open, 0));
        if (v === null) flag(t, name);
        else literals.push(v);
      } else if (t.value === 'ops' && (fn === 'pages' || fn === 'call')) {
        const v = single(arg(open, 0));
        if (v === null) flag(t, name);
        else literals.push(v);
      } else if (t.value === 'ops' && fn === 'parallel') {
        const r = kwarg(open, 'calls') ?? arg(open, 0);
        if (!r || !isOp(toks[r[0]], '[') || closing(r[0]) !== r[1] - 1) {
          flag(t, name);
          continue;
        }
        // each element of the list literal (or the element of a comprehension) is a tuple `("ns.fn", {...})`
        const list = r[0];
        const inner = toks[list]!.depth + 1;
        let ok = true;
        let expect = true;
        for (let j = list + 1; j < r[1] - 1; j++) {
          const x = toks[j]!;
          if (x.depth !== inner) continue;
          if (x.type === 'NAME' && x.value === 'for') break;
          if (expect) {
            const v = isOp(x, '(') ? literalOf(toks[j + 1]) : null;
            if (v === null || !isOp(toks[j + 2], ',')) {
              ok = false;
              break;
            }
            literals.push(v);
            expect = false;
          } else if (isOp(x, ',')) expect = true;
        }
        if (!ok) flag(t, name);
      }
    }
  }
  return { literals, dynamic };
}
