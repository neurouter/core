/**
 * Cedar text helpers. Request data never reaches policy text (it goes to the engine as JSON); only admin-authored
 * values (policy names, messages, tool names, tags, literal regex parts, zone names) are written into Cedar string
 * literals, always through `cedarString`.
 */

/** Replaces lone UTF-16 surrogates with U+FFFD: the engine refuses a request that holds one (it crosses as JSON). */
export function wellFormed(s: string): string {
  return s.isWellFormed() ? s : s.toWellFormed();
}

function escapeChar(ch: string): string {
  if (ch === '\\') return '\\\\';
  if (ch === '"') return '\\"';
  const cp = ch.codePointAt(0)!;
  if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0) || cp === 0x2028 || cp === 0x2029) return `\\u{${cp.toString(16)}}`;
  return ch;
}

/** A Cedar string literal (quotes included). Lone surrogates become U+FFFD. */
export function cedarString(s: string): string {
  let out = '"';
  for (const ch of wellFormed(s)) out += escapeChar(ch);
  return `${out}"`;
}

/** A Cedar `like` pattern literal matching `s` exactly (`*` escaped), with `*` wildcards where asked. */
export function likePattern(s: string, opts: { anyBefore: boolean; anyAfter: boolean }): string {
  let out = '"';
  if (opts.anyBefore) out += '*';
  for (const ch of wellFormed(s)) out += ch === '*' ? '\\*' : escapeChar(ch);
  if (opts.anyAfter) out += '*';
  return `${out}"`;
}

/** A Cedar set literal of strings. */
export function cedarStringSet(items: readonly string[]): string {
  return `[${items.map(cedarString).join(', ')}]`;
}
