/**
 * Prefilled "Report an issue" link (GitHub new-issue URL: `title` + `body` query parameters).
 *
 * Privacy: the body only ever carries the console version, the matched route's path TEMPLATE with every
 * parameter replaced by `:id` (never the real pathname, so server/tenant slugs and ids cannot leak), and the
 * browser's user agent. No query string, hash, organization, user, server name, upstream URL or key.
 */

/** Static route segments are lowercase words (`servers`, `logged-out`); anything else is treated as an id. */
const STATIC_SEGMENT = /^[a-z]+(?:-[a-z]+)*$/;
const MAX_PATH = 120;
const MAX_UA = 200;

/** The static segments of a set of route path templates (`['/servers/$serverId/tools']` → `servers`, `tools`). */
export function staticSegments(templates: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const t of templates) for (const s of t.split('/')) if (STATIC_SEGMENT.test(s)) out.add(s);
  return out;
}

/**
 * A TanStack Router path template (`/servers/$serverId/tools/$toolId`) → a report-safe path
 * (`/servers/:id/tools/:id`). Defence in depth: query/hash are dropped and any segment that is not a plain
 * lowercase word (or, given `known`, not one of the app's static route segments) becomes `:id`, so even a raw
 * pathname would not carry ids, UUIDs, numbers or (with `known`) slugs.
 */
export function reportPath(template: string | null | undefined, known?: ReadonlySet<string>): string {
  if (!template) return 'unknown';
  const path = template.split(/[?#]/, 1)[0] ?? '';
  const segments = path
    .split('/')
    .filter(Boolean)
    .map((s) => (s === '$' ? '*' : STATIC_SEGMENT.test(s) && (!known || known.has(s)) ? s : ':id'));
  const out = `/${segments.join('/')}`;
  return out.length > MAX_PATH ? `${out.slice(0, MAX_PATH)}…` : out;
}

export interface IssueContext {
  /** Matched route path template (e.g. `/servers/$serverId/tools`); null when no route matched. */
  route: string | null;
  /** Console version (`me.instance.version`); omitted when unknown (e.g. on the login page). */
  version?: string | null | undefined;
  userAgent?: string | null | undefined;
  /** The app's static route segments (`staticSegments`): anything else in `route` becomes `:id`. */
  known?: ReadonlySet<string> | undefined;
}

export function issueBody(ctx: IssueContext): string {
  const ua = (ctx.userAgent ?? '').replace(/\s+/g, ' ').trim();
  const env = [
    ...(ctx.version ? [`- Neurouter: ${ctx.version}`] : []),
    `- Page: ${reportPath(ctx.route, ctx.known)}`,
    ...(ua ? [`- Browser: ${ua.length > MAX_UA ? `${ua.slice(0, MAX_UA)}…` : ua}`] : []),
  ];
  return [
    '### What happened?',
    '',
    '',
    '### What did you expect?',
    '',
    '',
    '### Steps to reproduce',
    '',
    '',
    '---',
    ...env,
    '',
    '<!-- Please remove anything private (names, URLs, keys) before submitting. -->',
  ].join('\n');
}

/**
 * `base` (NEUROUTER_ISSUE_URL, may already carry a query such as `?labels=bug`) + `title` and `body`.
 * Returns null when `base` is missing or not an http(s) URL.
 */
export function buildIssueUrl(base: string | null | undefined, ctx: IssueContext): string | null {
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  url.searchParams.set('title', 'Bug: ');
  url.searchParams.set('body', issueBody(ctx));
  return url.toString();
}
