import { tokenize, type Token } from './tokenize.js';

/**
 * Wraps a script so a top-level `return` works (A9): the code becomes the body of
 * `def __neurouter_main__():` (indented by 4 spaces) followed by `__neurouter_main__()`. When the
 * script has no `return`, a trailing bare expression is turned into `return <expr>`. Lines inside
 * multi-line strings are not re-indented, so string values are unchanged.
 */

export const WRAPPER_FN = '__neurouter_main__';
const INDENT = '    ';

export interface WrappedScript {
  code: string;
  /** Lines before the user's first line (the `def` line). */
  lineOffset: number;
  /** Columns added to the user's lines. */
  colOffset: number;
  /** A trailing expression was turned into `return`. */
  returnInjected: boolean;
  /** Wrapped-code line → user line (clamped to the script). */
  mapLine(line: number): number;
  /** Lines of the `prefix` (the overlay `lib`) before the script's first line inside the function (0 without one). */
  prefixLines: number;
}

const STATEMENT_KEYWORDS = new Set([
  'return', 'if', 'elif', 'else', 'for', 'while', 'def', 'try', 'except', 'finally', 'with', 'pass', 'break', 'continue',
  'raise', 'del', 'assert', 'import', 'from', 'class', 'global', 'nonlocal', 'async', 'match', 'case', 'type',
]);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '//=', '%=', '**=', '>>=', '<<=', '&=', '|=', '^=', '@=']);

/** Lines that begin inside a multi-line string (1-based): kept byte-for-byte when indenting. */
function stringContinuationLines(tokens: Token[]): Set<number> {
  const keep = new Set<number>();
  for (const t of tokens) {
    if (t.type !== 'STRING') continue;
    const endLine = t.line + (t.value.match(/\n/g)?.length ?? 0);
    for (let l = t.line + 1; l <= endLine; l++) keep.add(l);
  }
  return keep;
}

/**
 * `opts.prefix` (a composite's overlay `lib`): code put before the script inside the same function, so its helpers
 * see the tool namespaces, `ops` and the inputs. It is not part of the `return` analysis. User lines 1..prefixLines
 * are the prefix's, the rest the script's (line - prefixLines).
 */
export function wrapScript(source: string, opts: { prefix?: string } = {}): WrappedScript {
  const prefix = opts.prefix?.replace(/\r\n/g, '\n').replace(/\s+$/, '') ?? '';
  const prefixKeep = prefix ? stringContinuationLines(tokenize(prefix).tokens) : new Set<number>();
  const prefixBody = prefix ? prefix.split('\n').map((l, i) => (prefixKeep.has(i + 1) ? l : l.trim() ? INDENT + l : '')).join('\n') + '\n' : '';
  const prefixLines = prefix ? prefix.split('\n').length : 0;
  const src = iterGeneratorsInNext(source.replace(/\r\n/g, '\n'));
  const userLines = src.split('\n');
  const { tokens } = tokenize(src);
  const sig = tokens.filter((t) => t.type !== 'COMMENT');

  // physical lines that begin inside a multi-line string: keep them byte-for-byte
  const keep = stringContinuationLines(tokens);

  let insertAt = -1;
  const hasReturn = sig.some((t) => t.type === 'NAME' && t.value === 'return' && !t.inFString);
  if (!hasReturn) {
    const stmt = lastTopLevelSimpleStatement(sig);
    if (stmt && isExpressionStatement(stmt)) insertAt = stmt[0]!.start;
  }
  let body = insertAt >= 0 ? `${src.slice(0, insertAt)}return ${src.slice(insertAt)}` : src;
  const bodyLines = body.split('\n');
  const hasCode = sig.some((t) => t.type !== 'NEWLINE' && t.type !== 'INDENT' && t.type !== 'DEDENT');
  body = bodyLines.map((l, i) => (keep.has(i + 1) ? l : l.trim() ? INDENT + l : '')).join('\n');
  if (!hasCode) body += `\n${INDENT}return None`;
  const code = `def ${WRAPPER_FN}():\n${prefixBody}${body}\n${WRAPPER_FN}()\n`;
  const n = userLines.length + prefixLines;
  return { code, lineOffset: 1, colOffset: INDENT.length, returnInjected: insertAt >= 0, prefixLines, mapLine: (line) => Math.min(Math.max(1, line - 1), Math.max(1, n)) };
}

/** Tokens of the last simple statement at indentation level 0 (after the last top-level `;`). */
function lastTopLevelSimpleStatement(sig: Token[]): Token[] | null {
  let level = 0;
  let current: Token[] = [];
  let last: Token[] | null = null;
  for (const t of sig) {
    if (t.inFString) {
      if (current.length) current.push(t);
      continue;
    }
    if (t.type === 'INDENT') {
      level++;
      continue;
    }
    if (t.type === 'DEDENT') {
      level--;
      continue;
    }
    if (t.type === 'NEWLINE') {
      if (current.length) last = current;
      current = [];
      continue;
    }
    if (level !== 0) {
      // a nested block belongs to the previous top-level compound statement
      last = null;
      current = [];
      continue;
    }
    if (t.type === 'OP' && t.value === ';' && t.depth === 0) {
      current = [];
      continue;
    }
    current.push(t);
  }
  if (current.length) last = current;
  return last;
}

function isExpressionStatement(stmt: Token[]): boolean {
  const first = stmt[0]!;
  if (first.type === 'NAME' && STATEMENT_KEYWORDS.has(first.value)) {
    // soft keywords used as plain names (`type(x)`, `match`) are expressions unless the line is a block header
    if (!(first.value === 'match' || first.value === 'case' || first.value === 'type')) return false;
  }
  if (first.type === 'OP' && first.value === '@') return false;
  const top = stmt.filter((t) => t.depth === 0 && !t.inFString);
  const hasLambda = stmt.some((t) => t.type === 'NAME' && t.value === 'lambda');
  for (const t of top) {
    if (t.type !== 'OP') continue;
    if (ASSIGN_OPS.has(t.value)) return false;
    if (t.value === ':' && !hasLambda) return false;
  }
  return true;
}

/**
 * Monty evaluates generator expressions to lists, so `next(x for x in xs if …)` (and
 * `next((x for …), default)`) failed with "'list' object is not an iterator". The first argument of such a
 * `next(...)` call is wrapped in `iter(...)`, which gives Python's result. Other code is unchanged.
 */
export function iterGeneratorsInNext(src: string): string {
  const toks = tokenize(src).tokens.filter((t) => t.type !== 'COMMENT');
  const edits: Array<{ at: number; text: string }> = [];
  for (let k = 0; k < toks.length - 1; k++) {
    const t = toks[k]!;
    if (t.type !== 'NAME' || t.value !== 'next' || t.inFString) continue;
    const prev = toks[k - 1];
    if (prev?.type === 'OP' && prev.value === '.') continue;
    const open = toks[k + 1]!;
    if (open.type !== 'OP' || open.value !== '(') continue;
    let end = -1;
    let hasFor = false;
    let j = k + 2;
    for (; j < toks.length; j++) {
      const x = toks[j]!;
      if (x.depth <= open.depth && x.type === 'OP' && x.value === ')') break;
      if (x.depth === open.depth + 1 && x.type === 'OP' && x.value === ',') break;
      if (x.type === 'NAME' && x.value === 'for' && !x.inFString) hasFor = true;
      end = x.end;
    }
    const first = toks[k + 2];
    // a list comprehension is a list in Python too (next([...]) is an error there as well)
    if (!hasFor || end < 0 || !first || (first.type === 'OP' && first.value === '[')) continue;
    edits.push({ at: first.start, text: 'iter(' }, { at: end, text: ')' });
  }
  let out = src;
  for (const e of edits.sort((a, b) => b.at - a.at)) out = `${out.slice(0, e.at)}${e.text}${out.slice(e.at)}`;
  return out;
}
