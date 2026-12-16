import * as z from 'zod';

/** Basic OSS policies (backend §9.8). Evaluated in order; the first matching `deny` wins. */
export const PolicyMatcher = z
  .object({ tools: z.array(z.string().min(1)).min(1).optional(), tags: z.array(z.string().min(1)).min(1).optional() })
  .refine((m) => m.tools !== undefined || m.tags !== undefined, 'give tools or tags');
export type PolicyMatcher = z.infer<typeof PolicyMatcher>;

const isValidRegex = (s: string) => {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
};

/** `HH:MM-HH:MM <IANA zone>`, e.g. `08:00-18:00 Europe/Helsinki` (deny when outside these hours). */
export const OUTSIDE_HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d(?: [A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)?$/;

export const PolicyWhen = z.object({
  argMatches: z.record(z.string(), z.string().refine(isValidRegex, 'invalid regular expression')).optional(),
  outsideHours: z.string().regex(OUTSIDE_HOURS_RE, 'expected "HH:MM-HH:MM Area/City"').optional(),
});

export const PolicySequence = z.object({ first: PolicyMatcher, then: PolicyMatcher, within: z.literal('task').default('task') });

export const PolicyDeny = z
  .object({
    tools: z.array(z.string().min(1)).optional(),
    tags: z.array(z.string().min(1)).optional(),
    when: PolicyWhen.optional(),
    sequence: PolicySequence.optional(),
    /** Accepted here too (the §6.2 example writes `within` next to `sequence`). */
    within: z.literal('task').optional(),
  })
  .refine((d) => d.tools !== undefined || d.tags !== undefined || d.when !== undefined || d.sequence !== undefined, 'a deny rule needs tools, tags, when or sequence');

export const Policy = z.object({
  name: z.string().min(1).max(100),
  deny: PolicyDeny,
  message: z.string().max(500).optional(),
});
export type Policy = z.infer<typeof Policy>;

/** Built-in policy on every environment (§9.8). */
export const BUILTIN_POLICY_NO_RAW_URLS = 'no-raw-urls';

/**
 * What an environment answers when no policy decides (Cedar engine): `allow` (the default; rules are `forbid`s) or
 * `deny` (opt-in; calls need a `permit`). Org rules and built-ins apply either way.
 */
export const DefaultEffect = z.enum(['allow', 'deny']);
export type DefaultEffect = z.infer<typeof DefaultEffect>;

/** Largest native Cedar text accepted for one policy layer (bytes, UTF-8). */
export const MAX_CEDAR_TEXT_BYTES = 64 * 1024;

/** Native Cedar policies in neurouter.yaml: a file next to the config (`path`) or the text itself (`inline`). */
export const CedarSource = z.union([
  z.strictObject({ path: z.string().min(1).max(1024) }),
  z.strictObject({ inline: z.string().max(MAX_CEDAR_TEXT_BYTES) }),
]);
export type CedarSource = z.infer<typeof CedarSource>;

/** The policy layer of the organization (neurouter.yaml `org.policies`): shorthand rules and native Cedar. */
export const YamlOrgPolicies = z.strictObject({
  /** Shorthand deny rules, evaluated before every environment's own rules. */
  rules: z.array(Policy).optional(),
  cedar: CedarSource.optional(),
});
export type YamlOrgPolicies = z.infer<typeof YamlOrgPolicies>;
