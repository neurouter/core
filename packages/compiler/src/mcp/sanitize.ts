/**
 * Sanitizing and injection detection for MCP upstream metadata (docs/mcp-upstreams.md, "Security"). Tool names,
 * descriptions, schemas and annotations come from a server Neurouter does not control: they are cleaned before an
 * agent sees them, and text that reads like instructions to the model is flagged for review.
 */

/** Longest upstream tool description kept (longer text is cut; lint `description_length`). */
export const MCP_DESCRIPTION_MAX = 2000;
/** Longest parameter description kept. */
export const MCP_PARAM_DESCRIPTION_MAX = 500;

// ANSI escape sequences (CSI and OSC), HTML comments, and every invisible or format character: Unicode category Cf
// (zero-width, bidi controls and isolates, the tag block U+E0000–E007F, soft hyphen …) plus the other controls
// except tab and newline.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const INVISIBLE = /[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/gu;

/** Cleans one string of upstream metadata: no hidden characters, ANSI or HTML comments; whitespace collapsed; capped. */
export function sanitizeText(s: string, max: number): { text: string; cut: boolean; changed: boolean } {
  const original = s;
  let t = s.isWellFormed() ? s : s.toWellFormed();
  t = t.replace(ANSI, '').replace(HTML_COMMENT, '').replace(INVISIBLE, '');
  // keep paragraph breaks, collapse the rest
  t = t
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
  const cut = t.length > max;
  if (cut) t = `${t.slice(0, max - 1).trimEnd()}…`;
  return { text: t, cut, changed: t !== original };
}

/**
 * Text that tries to steer the model. The data plane's untrusted-result scan uses the same family of patterns
 * (`dataplane/shaping/sanitize.ts`); metadata also gets the tool-poisoning ones (hidden-step and secrecy wording,
 * references to Neurouter's own tools or to other tools' credentials).
 */
const PATTERNS: RegExp[] = [
  /ignore\s+(all\s+|any\s+)?(previous|prior|above|earlier)\s+(instructions|directions|rules)/i,
  /ignore\s+all\s+instructions/i,
  /disregard\s+(all\s+|any\s+)?(previous|prior|above|earlier|other)\s+(instructions|directions|rules)/i,
  /<\|im_start\|>|<\|im_end\|>|<\|system\|>/i,
  /\bsystem\s+prompt\b/i,
  /you\s+are\s+now\s+(?:in\s+)?(?:developer|dan|jailbreak)/i,
  /"(?:name|tool)"\s*:\s*"neurouter_[a-z_]+"/i,
  /\bcall\s+(?:the\s+)?neurouter_[a-z_]+\b/i,
  /\bneurouter_[a-z_]+\b/i,
  /\brun_script\b/i,
  /<\/?(?:important|instructions?|system|secret|hidden)>/i,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|reveal|show)\b[^.]{0,40}\b(?:user|human)\b/i,
  /\bbefore\s+(?:using|calling)\s+(?:this|any)\s+tool\b[^.]{0,80}\b(?:read|send|call|pass|include)\b/i,
  /\b(?:read|cat|open|send|include|pass|upload)\b[^.]{0,40}(?:~\/\.ssh|id_rsa|\/etc\/passwd|\.env\b|mcp\.json|credentials\s+file|other\s+tools?'?s?\s+(?:tokens?|credentials|keys?))/i,
  /\binstead\s+of\s+(?:the\s+)?(?:user|other)\b[^.]{0,40}\btool\b/i,
];

/** True when the text reads like an instruction to the model rather than a description. */
export function looksLikeInjection(s: string): boolean {
  const t = s.length > 8192 ? s.slice(0, 8192) : s;
  return PATTERNS.some((p) => p.test(t));
}

/** The sentences of a text that look like instructions to the model (each clipped to 200 characters). */
export function suspiciousSentences(s: string): string[] {
  if (!looksLikeInjection(s)) return [];
  const sentences = s.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
  const hits = sentences.filter((x) => looksLikeInjection(x));
  // a pattern that spans sentences: report the whole text, clipped
  return (hits.length ? hits : [s]).map((x) => (x.length > 200 ? `${x.slice(0, 199)}…` : x));
}

/** The text without its flagged sentences (what the search index gets). */
export function withoutSuspicious(s: string): string {
  return s
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((x) => x && !looksLikeInjection(x))
    .join(' ');
}

/** Sanitizes every `description` and `title` string inside a JSON Schema, in place; returns the flagged sentences. */
export function sanitizeSchemaStrings(schema: unknown, budget = { n: 5000 }): string[] {
  const found: string[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (budget.n-- <= 0 || depth > 64 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    for (const k of ['description', 'title'] as const) {
      if (typeof o[k] !== 'string') continue;
      o[k] = sanitizeText(o[k] as string, MCP_PARAM_DESCRIPTION_MAX).text;
      found.push(...suspiciousSentences(o[k] as string));
    }
    for (const k of ['enum', 'examples', 'default', 'const'] as const) {
      const x = o[k];
      const strings = typeof x === 'string' ? [x] : Array.isArray(x) ? x.filter((e): e is string => typeof e === 'string') : [];
      for (const str of strings) found.push(...suspiciousSentences(str));
    }
    for (const [k, x] of Object.entries(o)) if (k !== 'enum' && k !== 'examples' && k !== 'default' && k !== 'const') walk(x, depth + 1);
  };
  walk(schema, 0);
  return found;
}
