/**
 * Risk of an MCP upstream tool (docs/mcp-upstreams.md, "How tools are classified"). Annotations come from a server
 * Neurouter does not control. Under the default `verify`, a tool is read-only only when the server says so AND
 * neither its name nor the first sentence of its description has a write or destructive verb (see `writeVerbIn`). Missing annotations
 * mean a write (the MCP defaults: `readOnlyHint: false`, `destructiveHint: true`, `openWorldHint: true`).
 */
import type { ToolRisk } from '@neurouter/shared';
import { DESTRUCTIVE_VERBS } from '../naming.js';

export type AnnotationTrust = 'verify' | 'trust' | 'ignore';

/** Verbs that change something (with `DESTRUCTIVE_VERBS`). */
export const WRITE_VERBS = [
  'create', 'update', 'set', 'send', 'post', 'put', 'patch', 'write', 'add', 'insert', 'upsert', 'upload', 'submit', 'publish', 'edit', 'modify', 'change', 'assign',
  'unassign', 'move', 'rename', 'transfer', 'pay', 'charge', 'execute', 'trigger', 'start', 'stop', 'restart', 'deploy', 'enable', 'grant', 'invite', 'approve',
  'save', 'store', 'commit', 'push', 'schedule', 'book', 'order', 'purchase', 'buy', 'comment', 'reply', 'react', 'like', 'follow', 'unfollow', 'subscribe',
  'unsubscribe', 'block', 'unblock', 'lock', 'unlock', 'mark', 'label', 'tag', 'star', 'unstar', 'pin', 'unpin', 'apply', 'install', 'import', 'replace', 'reorder',
  'duplicate', 'copy', 'clone', 'fork', 'share', 'notify', 'email', 'message', 'invoke', 'run', 'reopen', 'dismiss', 'complete', 'register', 'mutate',
] as const;

/** Verbs that only read: a name or sentence led by one is a read whatever nouns follow (`get_order`, "List messages"). */
export const READ_VERBS = new Set(['get', 'list', 'search', 'find', 'fetch', 'read', 'query', 'describe', 'show', 'lookup', 'look', 'retrieve', 'count', 'check', 'view', 'inspect', 'explain', 'ask', 'summarize', 'browse', 'resolve', 'return', 'download', 'preview', 'validate', 'lint', 'diff', 'compare', 'estimate', 'calculate', 'compute', 'analyze', 'analyse', 'answer', 'whoami', 'ping', 'status']);

const VERBS = new Set<string>([...WRITE_VERBS, ...DESTRUCTIVE_VERBS]);
const DESTRUCTIVE = new Set<string>(DESTRUCTIVE_VERBS);

function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The verb `w` is a form of (`creates`, `created`, `sending` → its stem), from `set`, or null. */
function verbOf(w: string, set: Set<string>): string | null {
  if (set.has(w)) return w;
  for (const suf of ['s', 'es', 'd', 'ed', 'ing']) if (w.endsWith(suf) && set.has(w.slice(0, -suf.length))) return w.slice(0, -suf.length);
  if (w.endsWith('ies') && set.has(`${w.slice(0, -3)}y`)) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ing') && set.has(`${w.slice(0, -3)}e`)) return `${w.slice(0, -3)}e`;
  return null;
}

/** The first sentence of a description (the effect the tool states). */
export function firstSentenceOf(description: string): string {
  const t = description.trim().split(/\n\s*\n/)[0] ?? '';
  const m = /^(.+?[.!?])(\s|$)/s.exec(t);
  return (m ? m[1]! : t).slice(0, 300);
}

/** Words that join a second action to the first (`get_and_delete`, "fetches and then removes"). */
const JOINERS = new Set(['and', 'then', 'or', 'also', 'plus', 'after', 'before', 'afterwards']);

/**
 * A write or destructive verb in the tool's name (any word) or its description's first sentence, or null. When in
 * doubt, a tool writes:
 * - a destructive verb counts anywhere (`get_and_delete_issue`, "fetches an issue and removes it");
 * - a write verb counts anywhere in a text not led by a read verb ("This tool sends …"), and in a read-led text when
 *   it follows a joining word, which makes it a second action (`get_and_update_issue`, "lists issues and sends …");
 * - otherwise a write verb after a read verb is its object (`get_order`, "List messages") and the text reads.
 */
export function writeVerbIn(name: string, description: string, set: Set<string> = VERBS): string | null {
  const scan = (ws: string[]): string | null => {
    const readLed = ws[0] !== undefined && verbOf(ws[0], READ_VERBS) !== null;
    for (let i = 0; i < ws.length; i++) {
      const v = verbOf(ws[i]!, set);
      if (!v) continue;
      if (!readLed || DESTRUCTIVE.has(v)) return v;
      // a read-led text: a write verb is a second action only after a joining word (`and`, `and then`)
      if (JOINERS.has(ws[i - 1] ?? '') || JOINERS.has(ws[i - 2] ?? '')) return v;
    }
    return null;
  };
  return scan(words(name)) ?? scan(words(firstSentenceOf(description)));
}

export interface McpRisk {
  risk: ToolRisk;
  /** set when the computed risk disagrees with the server's own annotations (verify mode) */
  note?: string;
}

/** The risk for a tool's annotations under an annotation trust mode. */
export function mcpRisk(name: string, description: string, annotations: unknown, trust: AnnotationTrust): McpRisk {
  const a = annotations && typeof annotations === 'object' && !Array.isArray(annotations) ? (annotations as Record<string, unknown>) : {};
  const ro = a.readOnlyHint === true;
  const destructiveHint = a.destructiveHint;
  const idem = a.idempotentHint === true;
  const openWorld = a.openWorldHint !== false;
  if (trust === 'ignore') return { risk: { readOnly: false, destructive: true, idempotent: false, openWorld: true, write: true } };
  if (trust === 'trust') {
    const readOnly = ro;
    return { risk: { readOnly, destructive: readOnly ? false : destructiveHint !== false, idempotent: readOnly || idem, openWorld, write: !readOnly } };
  }
  const verb = writeVerbIn(name, description);
  const destructiveVerb = writeVerbIn(name, description, DESTRUCTIVE);
  const readOnly = ro && verb === null;
  const risk: ToolRisk = { readOnly, destructive: readOnly ? false : destructiveHint !== false || destructiveVerb !== null, idempotent: readOnly || idem, openWorld, write: !readOnly };
  const note = ro && verb !== null ? `the server marks ${name} read-only; Neurouter treats it as a write because of '${verb}' (mark it read-only in the overlay if it only reads)` : undefined;
  return note ? { risk, note } : { risk };
}
