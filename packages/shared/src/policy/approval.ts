/**
 * Approval policies (batch approvals for code mode). A `forbid` with `@approval` does not refuse a call: it asks for an
 * approval. Cedar only answers allow or deny, so the engine keeps two pre-parsed sets per environment, *hard* (every
 * forbid without `@approval`, plus the permits) and *full* (everything), and reads the outcome in the order
 * forbid > approval > permit:
 * - the hard set denies → forbid;
 * - the full set denies and every determining policy has `@approval` → approval;
 * - otherwise → permit.
 */

export type ApprovalAssurance = 'client' | 'human' | 'step_up';
export const APPROVAL_ASSURANCES: readonly ApprovalAssurance[] = ['client', 'human', 'step_up'];

/** Who may approve: members of an IdP group, organization admins (and owners), or owners. */
export type Approver = { kind: 'group'; group: string } | { kind: 'role'; role: 'admin' | 'owner' } | { kind: 'principal' };

export interface ApprovalSpec {
  /** `@approval` as written (`group:finance`, `role:admin`, `role:owner`; `principal` for the built-in client confirm). */
  approver: string;
  quorum: number;
  ttlMs: number;
  assurance: ApprovalAssurance;
  selfApprove: boolean;
}

export const APPROVAL_TTL_DEFAULT_MS = 30 * 60_000;
export const APPROVAL_TTL_MAX_MS = 24 * 60 * 60_000;

/**
 * The built-in approval of `writes.confirm` (prod: `elicit`): the agent's own user confirms each write batch in the
 * MCP client (`client` assurance). It is not Cedar text; the confirmation step implements it as before.
 */
export const NR_PROD_CONFIRM = 'nr:prod-confirm';

/** An approval requirement a call met: the policy and its annotations. */
export interface ApprovalRequirement extends ApprovalSpec {
  policy: string;
  name: string;
  message: string;
}

export function parseApprover(s: string): Approver | null {
  if (s === 'principal') return { kind: 'principal' };
  if (s === 'role:admin' || s === 'role:owner') return { kind: 'role', role: s.slice(5) as 'admin' | 'owner' };
  const m = /^group:(.{1,256})$/s.exec(s);
  return m && m[1]!.trim() === m[1] ? { kind: 'group', group: m[1]! } : null;
}

/** `PT30M`, `PT1H30M`, `PT90S`, `P1D`: an ISO-8601 duration of days, hours, minutes and seconds, in ms. */
export function parseIsoDuration(s: string): number | null {
  const m = /^P(?:(\d{1,3})D)?(?:T(?:(\d{1,4})H)?(?:(\d{1,5})M)?(?:(\d{1,6})S)?)?$/.exec(s);
  if (!m || s === 'P' || s.endsWith('T')) return null;
  const [d, h, mi, se] = [m[1], m[2], m[3], m[4]].map((x) => Number(x ?? 0));
  return (((d! * 24 + h!) * 60 + mi!) * 60 + se!) * 1000;
}

/**
 * Reads the approval annotations of one policy (`annotations` as `policyToJson` gives them). Null when the policy has
 * no `@approval`. Throws on an invalid value: a set with one does not load (fail closed, like a parse error).
 */
export function approvalSpecOf(annotations: Record<string, string | null | undefined>, effect: 'permit' | 'forbid', id: string): ApprovalSpec | null {
  const keys = ['approval', 'quorum', 'ttl', 'assurance', 'self_approve', 'approval_when'];
  const raw = annotations.approval;
  if (raw === undefined) {
    const stray = keys.filter((k) => annotations[k] !== undefined);
    if (stray.length) throw new Error(`${id}: @${stray[0]} needs @approval on the same policy`);
    return null;
  }
  if (effect !== 'forbid') throw new Error(`${id}: @approval goes on a forbid policy (a call the policy matches needs the approval)`);
  const approver = raw ?? '';
  if (!parseApprover(approver) || approver === 'principal') throw new Error(`${id}: @approval("${approver}") must be "group:<group>", "role:admin" or "role:owner"`);
  const q = annotations.quorum ?? '1';
  if (!/^[1-9]\d{0,1}$/.test(q)) throw new Error(`${id}: @quorum("${q}") must be a whole number from 1 to 99`);
  const ttlText = annotations.ttl ?? null;
  const ttlMs = ttlText === null ? APPROVAL_TTL_DEFAULT_MS : parseIsoDuration(ttlText);
  if (ttlMs === null || ttlMs <= 0) throw new Error(`${id}: @ttl("${ttlText}") must be an ISO-8601 duration such as "PT30M"`);
  if (ttlMs > APPROVAL_TTL_MAX_MS) throw new Error(`${id}: @ttl("${ttlText}") is over the 24 hour maximum`);
  const a = annotations.assurance ?? 'human';
  if (!(APPROVAL_ASSURANCES as readonly string[]).includes(a)) throw new Error(`${id}: @assurance("${a}") must be "client", "human" or "step_up"`);
  const sa = annotations.self_approve ?? 'false';
  if (sa !== 'true' && sa !== 'false') throw new Error(`${id}: @self_approve("${sa}") must be "true" or "false"`);
  approvalWhenOf(annotations, id);
  return { approver, quorum: Number(q), ttlMs, assurance: a as ApprovalAssurance, selfApprove: sa === 'true' };
}

/** Longest `@approval_when` text (it is shown after "May need approval " in tool search). */
export const APPROVAL_WHEN_MAX_CHARS = 160;

/**
 * `@approval_when("...")`: when an approval policy applies, in plain words, for the tool search mark of a call whose
 * approval depends on what the call does (e.g. "only when it changes production"). Read on approval policies only
 * (`approvalSpecOf` refuses it elsewhere). Undefined when absent; throws on an empty, multi-line or too long text.
 */
export function approvalWhenOf(annotations: Record<string, string | null | undefined>, id: string): string | undefined {
  const w = annotations.approval_when;
  if (w === undefined) return undefined;
  const t = (w ?? '').trim();
  if (!t || /[\r\n]/.test(t) || t.length > APPROVAL_WHEN_MAX_CHARS) throw new Error(`${id}: @approval_when must be one line of 1 to ${APPROVAL_WHEN_MAX_CHARS} characters`);
  return t;
}

const ASSURANCE_RANK: Record<ApprovalAssurance, number> = { client: 0, human: 1, step_up: 2 };

/** The strongest assurance among requirements (one approval covers the batch, so it must satisfy the strictest). */
export function strongestAssurance(reqs: readonly Pick<ApprovalSpec, 'assurance'>[]): ApprovalAssurance {
  return reqs.reduce<ApprovalAssurance>((a, r) => (ASSURANCE_RANK[r.assurance] > ASSURANCE_RANK[a] ? r.assurance : a), 'client');
}
