/**
 * Static environment headers (P1-16): extra headers sent with every upstream call of an environment
 * (`X-Client-Name: my-app`, `X-GitHub-Api-Version`). Shared by the API, neurouter.yaml and the console.
 *
 * - The credential an environment sends belongs in its authentication (`auth`), never here: `Authorization`,
 *   `Proxy-Authorization` and `Cookie` are refused.
 * - Headers Neurouter sets itself (`Host`, `Content-Length`, …) are refused.
 * - A value may be a stored secret reference (`secret:NAME`, set with `PUT /api/environments/:id/secrets/:name`),
 *   resolved at call time like an `auth` secret and never returned. A header whose name looks like a credential
 *   (`X-Api-Key`, `X-Auth-Token`, …) must use one.
 */

export const STATIC_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
export const STATIC_HEADER_SECRET_RE = /^secret:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Names that look like a credential: their value must be a `secret:` reference. */
export const CREDENTIAL_HEADER_RE = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token)$|secret|token|api[-_]?key|password/i;
/** Sent by the environment's authentication. */
const AUTH_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);
/** Set by Neurouter or by HTTP itself. */
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect']);

/** Why a static header is not allowed (null when it is). */
export function staticHeaderProblem(name: string, value: string): string | null {
  if (!STATIC_HEADER_NAME_RE.test(name)) return `"${name}" is not a valid header name (letters, digits and !#$%&'*+.^_\`|~- only)`;
  const lower = name.toLowerCase();
  if (AUTH_HEADERS.has(lower)) return `${name} is not a static header: set the credential under Authentication (Bearer token or API key header), where it is stored as a secret`;
  if (RESERVED_HEADERS.has(lower)) return `${name} is set by Neurouter and cannot be a static header`;
  if (/[\r\n\0]/.test(value)) return `the value of ${name} contains a line break`;
  if (value.length > 4096) return `the value of ${name} is longer than 4096 characters`;
  if (/^env:/i.test(value)) return `the value of ${name} cannot be an env: reference; store it as a secret (secret:NAME)`;
  if (CREDENTIAL_HEADER_RE.test(name) && !STATIC_HEADER_SECRET_RE.test(value)) return `header "${name}" looks like a credential: store its value as a secret (secret:NAME), or use Authentication › API key header`;
  return null;
}

/**
 * Whether a typed value looks like a secret (the console then stores it as one): known token prefixes, a JWT, or
 * a long random-looking string. Readable values (`my-app`, `2022-11-28`, an email) do not.
 */
export function looksLikeSecretValue(value: string): boolean {
  const v = value.trim();
  if (!v || STATIC_HEADER_SECRET_RE.test(v)) return false;
  if (/^(bearer|basic|token)\s+\S{8,}/i.test(v)) return true;
  if (/^(sk|rk|pk)_(live|test)_|^(ghp|gho|ghs|ghu|github_pat)_|^xox[abpors]-|^AKIA[0-9A-Z]{12,}|^AIza[0-9A-Za-z_-]{20,}|^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(v)) return true;
  if (v.length < 20 || /\s/.test(v)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(v)).length;
  if (classes < 2) return false;
  // Shannon entropy per character: random keys sit above ~3.5 bits, words, dates and slugs below
  const freq = new Map<string, number>();
  for (const ch of v) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) h -= (n / v.length) * Math.log2(n / v.length);
  return h >= 3.5;
}
