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
