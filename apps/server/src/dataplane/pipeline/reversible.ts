import type { ToolDef } from '@neurouter/shared';

/**
 * Whether a write can be undone through the API (the `reversible` of a write plan).
 * - A destructive write never can.
 * - A write whose effect leaves the API (sending a message, charging a card) cannot either: deleting the record it
 *   leaves does not unsend or refund it.
 * - A create (its name or summary says create/add/insert/upload) can be undone only when the API removes what it
 *   created: a DELETE in the same collection (`POST /customers` → `DELETE /customers/{id}`), or a delete/remove/archive
 *   operation named for the same thing (`issue_create` → `issue_archive`, `conversations_create` →
 *   `conversations_archive`, `issues_add_labels` → `issues_remove_label`).
 * - Any other write (an update, an action on an item) can be set back.
 */
export function writeReversible(t: ToolDef, tools: readonly ToolDef[]): boolean {
  if (t.risk.destructive) return false;
  if (!t.risk.write || t.binding.type === 'composite') return true;
  if (outwardEffect(t)) return false;
  const noun = nounAfter(t, CREATE_VERBS);
  if (noun === null && !CREATE_VERBS.has(firstWord(t.title ?? ''))) return true;
  const idx = removals(tools);
  if (noun !== null && idx.nouns.has(noun)) return true;
  return t.binding.type === 'http' && idx.http.has(literalKey(segments(t.binding.pathTemplate)));
}

/**
 * Effect verbs of writes that reach people or money outside the API. Matched as the first word of the summary or
 * description ("Send a message", "Sends a message to a channel.", "Capture a payment"), where a word is a verb; in a
 * name only the ones that are no nouns (`send_email`, `notify_users`), so `update_payout_schedule` stays an update.
 */
const OUTWARD_SUMMARY_VERBS = new Set(['send', 'resend', 'notify', 'charge', 'pay', 'capture', 'transfer', 'payout', 'broadcast', 'dispatch', 'dial', 'email', 'sms']);
const OUTWARD_NAME_VERBS = new Set(['send', 'resend', 'notify', 'broadcast', 'dispatch', 'dial']);
const CREATE_VERBS = new Set(['create', 'add', 'insert', 'upload']);
const REMOVE_VERBS = new Set(['delete', 'remove', 'archive', 'trash', 'destroy']);
/** HTTP methods that generated names start with (`post_customers`, `delete_customers_customer`): no verbs of their own. */
const METHOD_WORDS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const QUALIFIERS = new Set(['for', 'in', 'from', 'with', 'using', 'on', 'by', 'to', 'of']);

function outwardEffect(t: ToolDef): boolean {
  for (const text of [t.title ?? '', t.description]) if (OUTWARD_SUMMARY_VERBS.has(stemVerb(firstWord(text)))) return true;
  return camelWords(t.name).some((w) => OUTWARD_NAME_VERBS.has(stemVerb(w)));
}

const firstWord = (text: string): string => /^[A-Za-z]+/.exec(text.trim())?.[0]?.toLowerCase() ?? '';

/** `sends` → `send`, `dispatches` → `dispatch` (only for the verbs above). */
function stemVerb(w: string): string {
  if (OUTWARD_SUMMARY_VERBS.has(w)) return w;
  if (w.endsWith('es') && OUTWARD_SUMMARY_VERBS.has(w.slice(0, -2))) return w.slice(0, -2);
  if (w.endsWith('s') && OUTWARD_SUMMARY_VERBS.has(w.slice(0, -1))) return w.slice(0, -1);
  return w;
}

const camelWords = (s: string): string[] =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Singular-ish word stems, so `labels` and `label` are one noun. */
const stem = (w: string): string => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

/**
 * The thing an operation's name says it acts on with one of `verbs` (`issue_create` → `issue`, `issues_add_labels`
 * → `issue label`), or null when the name has none of them. GraphQL tools are read from their root field.
 */
function nounAfter(t: ToolDef, verbs: ReadonlySet<string>): string | null {
  const words = camelWords(t.binding.type === 'graphql' ? (t.binding.resultPath[0] ?? t.name) : t.name);
  const at = words.findIndex((w) => verbs.has(w));
  if (at < 0) return null;
  const rest = words.filter((w, i) => i !== at && !(i === 0 && METHOD_WORDS.has(w))).map(stem);
  // a qualifier names where, not what (`repos_create_in_org`, `projects_delete_for_authenticated_user`)
  const cut = rest.findIndex((w) => QUALIFIERS.has(w));
  const noun = cut < 0 ? rest : rest.slice(0, cut);
  return noun.length ? noun.join(' ') : null;
}

const isParam = (seg: string): boolean => /^\{[^}]+\}$/.test(seg);

/** Path segments with file extensions dropped (`Messages.json` → `Messages`, `{Sid}.json` → `{Sid}`). */
function segments(path: string): string[] {
  return path
    .split('/')
    .filter(Boolean)
    .map((s) => s.replace(/\.(json|xml)$/i, ''));
}

/** The literal segments of a path, in order (`/repos/{o}/{r}/issues/{n}/comments` → `repos/issues/comments`). */
const literalKey = (segs: string[]): string =>
  segs
    .filter((s) => !isParam(s))
    .map((s) => s.toLowerCase())
    .join('/');

interface RemovalIndex {
  /** literal keys of the collections an HTTP DELETE removes items of (`DELETE /customers/{id}` → `customers`) */
  http: Set<string>;
  /** the things a delete/remove/archive operation is named for (`issue_archive` → `issue`) */
  nouns: Set<string>;
}

const cache = new WeakMap<readonly ToolDef[], RemovalIndex>();

function removals(tools: readonly ToolDef[]): RemovalIndex {
  const hit = cache.get(tools);
  if (hit) return hit;
  const out: RemovalIndex = { http: new Set(), nouns: new Set() };
  for (const t of tools) {
    if (t.binding.type === 'http' && t.binding.method === 'DELETE') {
      const segs = segments(t.binding.pathTemplate);
      if (segs.length > 1) out.http.add(literalKey(segs));
    }
    if (t.risk.write) {
      const noun = nounAfter(t, REMOVE_VERBS);
      if (noun) out.nouns.add(noun);
    }
  }
  cache.set(tools, out);
  return out;
}
