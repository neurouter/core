/**
 * Joins hint sentences in priority order while they fit `max` characters: the first is always kept (clipped with `…`
 * when it alone is too long); a later one is added only when it fits whole. Empty parts are skipped.
 */
export function joinHints(parts: ReadonlyArray<string | undefined>, max: number): string | undefined {
  let out = '';
  for (const p of parts) {
    if (!p) continue;
    if (!out) out = p;
    else if (out.length + 1 + p.length <= max) out = `${out} ${p}`;
  }
  if (!out) return undefined;
  return out.length <= max ? out : `${out.slice(0, max - 1)}…`;
}
