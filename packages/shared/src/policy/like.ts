import { likePattern } from './cedar-text.js';

/**
 * Regex → Cedar `like` for the legacy `argMatches` (§10.1). Only regexes that are pure literals, each alternative
 * optionally anchored with `^`/`$`, are translated: `^main$` → `like "main"`, `prod-` → `like "*prod-*"`,
 * `^a|b$` → `like "a*" || like "*b"`. Anything else (`.`, classes, quantifiers, groups, lookarounds, flags) is left to
 * the JS fallback, because Cedar's `*` and JS's `.` disagree on line terminators.
 *
 * Without the `u` flag and `m` flag, JS `^`/`$` anchor at the input's start/end only, and a literal matches the same
 * code units; patterns with lone surrogates or U+FFFD stay on the JS path (the engine sees lone surrogates as U+FFFD).
 */

const META = new Set(['^', '$', '\\', '.', '|', '?', '*', '+', '(', ')', '[', ']', '{', '}']);
/** `\x` escapes that mean the literal character `x` (identity escapes of syntax characters). */
const ESCAPABLE = new Set(['^', '$', '\\', '.', '|', '?', '*', '+', '(', ')', '[', ']', '{', '}', '/', '-']);

export interface LiteralBranch {
  text: string;
  start: boolean;
  end: boolean;
}

/** The alternatives of a literal regex, or null when the regex is not a pure literal. */
export function literalBranches(re: string): LiteralBranch[] | null {
  if (!re.isWellFormed() || re.includes('\ufffd')) return null;
  const branches: LiteralBranch[] = [];
  let cur: LiteralBranch = { text: '', start: false, end: false };
  for (let i = 0; i < re.length; i++) {
    const ch = re[i]!;
    if (cur.end && ch !== '|') return null;
    if (ch === '^') {
      if (cur.start || cur.text.length) return null;
      cur.start = true;
    } else if (ch === '$') cur.end = true;
    else if (ch === '|') {
      branches.push(cur);
      cur = { text: '', start: false, end: false };
    } else if (ch === '\\') {
      const nx = re[i + 1];
      if (nx === undefined || !ESCAPABLE.has(nx)) return null;
      cur.text += nx;
      i++;
    } else if (META.has(ch)) return null;
    else cur.text += ch;
  }
  branches.push(cur);
  return branches;
}

/** Cedar boolean expression over `expr` (a String) equivalent to `new RegExp(re).test(value)`, or null. */
export function likeExpression(expr: string, re: string): string | null {
  const branches = literalBranches(re);
  if (!branches) return null;
  const parts = branches.map((b) => `${expr} like ${likePattern(b.text, { anyBefore: !b.start, anyAfter: !b.end })}`);
  return parts.length === 1 ? parts[0]! : `(${parts.join(' || ')})`;
}
