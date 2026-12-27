import formbody from '@fastify/formbody';
import { isSafeReturnTo } from '@neurouter/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RateLimitStore } from '../../kernel/coordination/types.js';
import type { AuthorizationService, ConsentView, CustomerConsentView } from './authorize.js';
import { randomToken } from '../../kernel/lib/crypto.js';
import { OAuthError } from './cimd.js';
import type { OAuthClientsService } from './clients.service.js';
import { authorizationServerMetadata } from './metadata.js';
import { timingSafeEqualStr } from '../../kernel/lib/crypto.js';
import { formActionSource } from './redirect-uri.js';
import type { ConsoleSessionLookup } from './session.js';
import type { OAuthTokensService } from './tokens.service.js';
import type { UpstreamOAuthService } from '../upstream-oauth/upstream-oauth.service.js';

const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' } as const;

export interface OAuthRouteDeps {
  publicUrl: string;
  consentCookie: string;
  dcrEnabled: () => Promise<boolean>;
  clients: OAuthClientsService;
  tokens: OAuthTokensService;
  authorization: AuthorizationService;
  sessions: ConsoleSessionLookup;
  rateLimit?: RateLimitStore;
  upstream?: UpstreamOAuthService | null;
  /** MCP upstreams: Neurouter's client ID metadata document (one per deployment; absent when the feature is off). */
  mcpClientMetadata?: (() => Record<string, unknown>) | null;
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `body{font:15px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#fafafa;color:#18181b}main{max-width:34rem;margin:1rem;padding:1.5rem;border:1px solid #e4e4e7;border-radius:.75rem;background:#fff}code{background:#f4f4f5;padding:.1rem .3rem;border-radius:.25rem}.prod{display:inline-block;background:#dc2626;color:#fff;font-weight:600;font-size:.75rem;padding:.1rem .45rem;border-radius:.3rem;margin-left:.4rem;letter-spacing:.04em}.muted{color:#71717a}label{display:block;margin:.5rem 0}label.off{color:#a1a1aa}.row{display:flex;gap:.5rem;margin-top:1.25rem}button{font:inherit;padding:.5rem 1rem;border-radius:.5rem;border:1px solid #d4d4d8;background:#fff;cursor:pointer}button.primary{background:#18181b;color:#fff;border-color:#18181b}@media(prefers-color-scheme:dark){body{background:#09090b;color:#fafafa}main{background:#18181b;border-color:#27272a}code{background:#27272a}button{background:#27272a;color:#fafafa;border-color:#3f3f46}button.primary{background:#fafafa;color:#18181b}}`;

/** Script-free error page: authorization errors before redirect_uri validation are never redirected. */
export function errorPage(reply: FastifyReply, status: number, error: string, description: string) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization error</title><style>${STYLE}</style></head>
<body><main><h1 style="font-size:1.125rem;margin:0 0 .5rem">This app can't be authorized</h1><p>${esc(description)}</p><p class="muted">Error: <code>${esc(error)}</code>. Close this window and check your MCP client's configuration, or contact your Neurouter administrator.</p></main></body></html>`;
  return reply.status(status).header('content-type', 'text/html; charset=utf-8').headers(NO_STORE).send(html);
}

export interface ConnectView {
  environment: { id: string; name: string; slug: string };
  server: { name: string };
  usernameLabel: string;
  host: string;
  csrfToken: string;
  returnTo: string;
  username?: string;
  error?: string;
}

/** Neurouter's sign-in form for a `login_exchange` API: the password goes to the API once and is never stored. */
export function connectPage(v: ConnectView): string {
  const title = `Sign in to ${v.server.name || 'the API'}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}input{font:inherit;width:100%;box-sizing:border-box;padding:.45rem .6rem;margin-top:.25rem;border:1px solid #d4d4d8;border-radius:.5rem;background:inherit;color:inherit}.err{color:#dc2626}</style></head>
<body><main><h1 style="font-size:1.125rem;margin:0 0 .5rem">${esc(title)}</h1>
<p class="muted">Environment <strong>${esc(v.environment.name)}</strong>${v.host ? ` at <code>${esc(v.host)}</code>` : ''}. Neurouter sends your password to the API once to get an access token for your account; it does not store the password, and agents never see it.</p>
${v.error ? `<p class="err" role="alert">${esc(v.error)}</p>` : ''}<form method="post" action="/oauth/upstream/${esc(encodeURIComponent(v.environment.id))}/connect">
<input type="hidden" name="csrf" value="${esc(v.csrfToken)}"><input type="hidden" name="returnTo" value="${esc(v.returnTo)}">
<label>${esc(v.usernameLabel)}<input name="username" autocomplete="username" required value="${esc(v.username ?? '')}"${v.username ? '' : ' autofocus'}></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required${v.username ? ' autofocus' : ''}></label>
<div class="row"><button class="primary" type="submit">Sign in</button></div></form></main></body></html>`;
}

/** A customer's sign-in page while connecting an AI agent: the API's own sign-in is also the consent. */
export function customerPage(v: CustomerConsentView & { usernameLabel: string; host: string; username?: string; error?: string }): string {
  const name = v.server.name || 'this service';
  const prod = v.environment.kind === 'prod' ? '' : ` <span class="muted">(${esc(v.environment.name)})</span>`;
  const who = v.client.verified ? ` <span class="muted">${esc(v.client.idHost ?? '')}</span>` : '';
  const scopes = v.scopes
    .filter((s) => s.name === 'mcp:tools' || !s.disabled)
    .map((s) => `<label><input type="checkbox" name="scope" value="${esc(s.name)}"${s.checked ? ' checked' : ''}${s.disabled ? ' disabled' : ''}> ${esc(s.description)}</label>${s.name === 'mcp:tools' ? '<input type="hidden" name="scope" value="mcp:tools">' : ''}`)
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Sign in to ${esc(name)}</title><style>${STYLE}input:not([type=checkbox]){font:inherit;width:100%;box-sizing:border-box;padding:.45rem .6rem;margin-top:.25rem;border:1px solid #d4d4d8;border-radius:.5rem;background:inherit;color:inherit}.err{color:#dc2626}fieldset{border:0;padding:0;margin:1rem 0 0}</style></head>
<body><main><h1 style="font-size:1.125rem;margin:0 0 .5rem">Sign in to ${esc(name)}${prod}</h1>
<p><strong>${esc(v.client.name)}</strong>${who} wants to use ${esc(name)} as you. Sign in with your ${esc(name)} account to allow it.</p>
${v.error ? `<p class="err" role="alert">${esc(v.error)}</p>` : ''}<form method="post" action="/oauth/customer">
<input type="hidden" name="request" value="${esc(v.requestId)}"><input type="hidden" name="csrf" value="${esc(v.csrfToken)}">
<label>${esc(v.usernameLabel)}<input name="username" autocomplete="username" required value="${esc(v.username ?? '')}"${v.username ? '' : ' autofocus'}></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required${v.username ? ' autofocus' : ''}></label>
<fieldset><legend class="muted">It may</legend>${scopes}</fieldset>
<div class="row"><button class="primary" type="submit" name="decision" value="approve">Sign in and allow</button><button type="submit" name="decision" value="deny" formnovalidate>Deny</button></div>
</form>
<p class="muted" style="margin-top:1.25rem;font-size:.8125rem">Your password goes to ${esc(name)}${v.host ? ` (<code>${esc(v.host)}</code>)` : ''} once to sign you in; it is not stored, and the agent never sees it. You return to <code>${esc(v.client.redirectHost)}</code>${v.client.localhostOnly ? ' (this computer)' : ''}. Secured by Neurouter.</p>
</main></body></html>`;
}

/** A customer signing in again (their API sign-in expired or was revoked), outside an agent's authorization. */
export function customerConnectPage(v: { environment: { id: string; name: string; kind?: string }; server: { name: string }; usernameLabel: string; host: string; csrfToken: string; forUser?: string | null; username?: string; error?: string; done?: boolean }): string {
  const name = v.server.name || 'this service';
  const body = v.done
    ? `<p role="status">You're signed in to ${esc(name)} again. Go back to your AI agent and try again.</p>`
    : `${v.error ? `<p class="err" role="alert">${esc(v.error)}</p>` : ''}<form method="post" action="/oauth/customer/${esc(encodeURIComponent(v.environment.id))}/connect">
<input type="hidden" name="csrf" value="${esc(v.csrfToken)}">${v.forUser ? `<input type="hidden" name="for" value="${esc(v.forUser)}">` : ''}
<label>${esc(v.usernameLabel)}<input name="username" autocomplete="username" required value="${esc(v.username ?? '')}"${v.username ? '' : ' autofocus'}></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required${v.username ? ' autofocus' : ''}></label>
<div class="row"><button class="primary" type="submit">Sign in</button></div></form>
<p class="muted" style="margin-top:1.25rem;font-size:.8125rem">Your AI agent's sign-in to ${esc(name)} expired. Your password goes to ${esc(name)}${v.host ? ` (<code>${esc(v.host)}</code>)` : ''} once; it is not stored. Secured by Neurouter.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Sign in to ${esc(name)}</title><style>${STYLE}input{font:inherit;width:100%;box-sizing:border-box;padding:.45rem .6rem;margin-top:.25rem;border:1px solid #d4d4d8;border-radius:.5rem;background:inherit;color:inherit}.err{color:#dc2626}</style></head>
<body><main><h1 style="font-size:1.125rem;margin:0 0 .5rem">Sign in to ${esc(name)}</h1>
${body}</main></body></html>`;
}

/** The consent page's CSP: no scripts; the form may post to us and follow our 302 to this request's redirect URI. */
export function consentCsp(redirectUri: string): string {
  const target = formActionSource(redirectUri);
  return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${target ? ` ${target}` : ''}; frame-ancestors 'none'`;
}

/** Server-rendered consent page (§13.3; ADAPT Hub): client, server, environment (PROD badge), scope checkboxes. */
export function consentPage(v: ConsentView, opts: { signInUrl?: string | null } = {}): string {
  if (v.admin) return adminConsentPage(v);
  const prod = v.environment.kind === 'prod' ? '<span class="prod">PROD</span>' : '';
  const scopes = v.scopes
    .map(
      (s) =>
        `<label class="${s.disabled && s.name !== 'mcp:tools' ? 'off' : ''}"><input type="checkbox" name="scope" value="${esc(s.name)}"${s.checked ? ' checked' : ''}${s.disabled ? ' disabled' : ''}> <code>${esc(s.name)}</code> ${esc(s.description)}${s.note ? ` <span class="muted">(${esc(s.note)})</span>` : ''}</label>${s.name === 'mcp:tools' ? '<input type="hidden" name="scope" value="mcp:tools">' : ''}`,
    )
    .join('');
  const who = v.client.verified ? `<span class="muted">${esc(v.client.idHost ?? '')}</span>` : '<span class="muted">(self-registered, unverified)</span>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize ${esc(v.client.name)}</title><style>${STYLE}</style></head>
<body><main>
<h1 style="font-size:1.125rem;margin:0 0 .5rem">Allow <strong>${esc(v.client.name)}</strong> ${who} to use ${esc(v.server.name)}?</h1>
<p>Environment: <strong>${esc(v.environment.name)}</strong> <code>${esc(v.server.slug)}/${esc(v.environment.slug)}</code>${prod}</p>
<p class="muted">Signed in as ${esc(v.user.email)}. After approval you return to <code>${esc(v.client.redirectHost)}</code>${v.client.localhostOnly ? ' (this computer)' : ''}.</p>
${opts.signInUrl ? `<p class="muted">${esc(v.server.name)} also needs your own sign-in. Your agent will ask for it the first time it needs ${esc(v.server.name)}, or <a href="${esc(opts.signInUrl)}">sign in now</a>.</p>` : ''}
<form method="post" action="/oauth/consent">
<input type="hidden" name="request" value="${esc(v.requestId)}"><input type="hidden" name="csrf" value="${esc(v.csrfToken)}">
${scopes}
<div class="row"><button class="primary" type="submit" name="decision" value="approve">Allow</button><button type="submit" name="decision" value="deny">Deny</button></div>
</form></main></body></html>`;
}

/**
 * The Admin MCP consent (docs/admin-mcp.md): the agent acts as this user across the organization, so the page says
 * that plainly, lists what it can never do, and offers only the scopes the user's role and the ceiling allow.
 */
export function adminConsentPage(v: ConsentView): string {
  const scopes = v.scopes
    .map((s) => `<label class="${s.disabled && s.name !== 'admin:read' ? 'off' : ''}"><input type="checkbox" name="scope" value="${esc(s.name)}"${s.checked ? ' checked' : ''}${s.disabled ? ' disabled' : ''}> <code>${esc(s.name)}</code> ${esc(s.description)}${s.note ? ` <span class="muted">(${esc(s.note)})</span>` : ''}</label>${s.name === 'admin:read' ? '<input type="hidden" name="scope" value="admin:read">' : ''}`)
    .join('');
  const who = v.client.verified ? `<span class="muted">${esc(v.client.idHost ?? '')}</span>` : '<span class="muted">(self-registered, unverified)</span>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Allow ${esc(v.client.name)} to administer Neurouter</title><style>${STYLE}.admin{border:1px solid #b91c1c;background:#fef2f2;color:#7f1d1d;border-radius:6px;padding:.75rem 1rem;margin:.75rem 0}</style></head>
<body><main>
<h1 style="font-size:1.125rem;margin:0 0 .5rem">Allow <strong>${esc(v.client.name)}</strong> ${who} to administer Neurouter as you?</h1>
<div class="admin" role="alert"><strong>This agent will act as ${esc(v.user.email)}</strong> in this organization, with your role. It can read its configuration, and change it if you allow the scopes below. Risky changes still ask you to approve them in Neurouter. It can never approve anything, change members or sign-in settings, change these Admin MCP rules, or see secret values.</div>
<p class="muted">After approval you return to <code>${esc(v.client.redirectHost)}</code>${v.client.localhostOnly ? ' (this computer)' : ''}. You can disconnect it any time on Settings → Agents.</p>
<form method="post" action="/oauth/consent">
<input type="hidden" name="request" value="${esc(v.requestId)}"><input type="hidden" name="csrf" value="${esc(v.csrfToken)}">
${scopes}
<div class="row"><button class="primary" type="submit" name="decision" value="approve">Allow</button><button type="submit" name="decision" value="deny">Deny</button></div>
</form></main></body></html>`;
}

function oauthError(reply: FastifyReply, err: OAuthError, basic = false) {
  if (err.status === 401 && basic) reply.header('www-authenticate', 'Basic realm="neurouter"');
  return reply.status(err.status).headers(NO_STORE).header('access-control-allow-origin', '*').send({ error: err.error, error_description: err.description });
}

function parseBasic(header: string | undefined): { id: string; secret: string } | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? '');
  if (!m) return null;
  const raw = Buffer.from(m[1]!, 'base64').toString('utf8');
  const i = raw.indexOf(':');
  if (i < 0) return null;
  try {
    return { id: decodeURIComponent(raw.slice(0, i).replace(/\+/g, ' ')), secret: decodeURIComponent(raw.slice(i + 1).replace(/\+/g, ' ')) };
  } catch {
    return null;
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * MCP OAuth 2.1 AS endpoints (§13.3; ADAPT Hub oauth/routes.ts): RFC 8414 metadata (+ OIDC alias),
 * authorize, server-rendered consent, token, DCR, revoke, and the upstream broker connect/callback.
 */
export async function oauthRoutes(app: FastifyInstance, d: OAuthRouteDeps): Promise<void> {
  const issuer = d.publicUrl;
  const secure = d.publicUrl.startsWith('https://');
  // Path=/ is required: on https the cookie is `__Host-neurouter_consent`, and browsers drop a `__Host-` cookie with any other path
  const consentCookieOpts = (sameSite: 'strict' | 'lax') => ({ path: '/', httpOnly: true, secure, sameSite, maxAge: 600 });
  const asMetadata = async (_req: FastifyRequest, reply: FastifyReply) => reply.header('cache-control', 'public, max-age=3600').header('access-control-allow-origin', '*').send(authorizationServerMetadata(issuer, { dcrEnabled: await d.dcrEnabled(), adminScopes: d.authorization.adminScopesAdvertised }));
  app.get('/.well-known/oauth-authorization-server', asMetadata);
  if (d.mcpClientMetadata) {
    const doc = d.mcpClientMetadata;
    // public, cacheable: authorization servers fetch it to learn Neurouter's redirect URI (client ID metadata document)
    app.get('/oauth/client-metadata.json', async (_req, reply) => reply.header('content-type', 'application/json').header('cache-control', 'public, max-age=3600').header('access-control-allow-origin', '*').send(doc()));
  }
  app.get('/.well-known/openid-configuration', asMetadata);

  app.get('/oauth/authorize', async (req, reply) => {
    const user = await d.sessions.userFromRequest(req);
    const out = await d.authorization.authorize(req.query as Record<string, string | undefined>, req.url, user);
    switch (out.kind) {
      case 'error_page':
        return errorPage(reply, out.status, out.error, out.description);
      case 'redirect':
      case 'login':
        return reply.headers(NO_STORE).redirect(out.location, 302);
      case 'consent':
        reply.setCookie(d.consentCookie, out.cookieValue, consentCookieOpts('strict'));
        return reply.headers(NO_STORE).redirect(out.location, 302);
      case 'customer':
        // lax: some clients open the authorize URL from another site (a strict cookie would be withheld on that first hop's redirect target)
        reply.setCookie(d.consentCookie, out.cookieValue, consentCookieOpts('lax'));
        return reply.headers(NO_STORE).redirect(out.location, 302);
    }
  });

  const cookies = (req: FastifyRequest) => (req.cookies as Record<string, string | undefined> | undefined) ?? {};
  const sendCustomer = (reply: FastifyReply, status: number, v: Parameters<typeof customerPage>[0]) =>
    reply.status(status).header('content-type', 'text/html; charset=utf-8').headers(NO_STORE).header('content-security-policy', consentCsp(v.redirectUri)).send(customerPage(v));
  const customerFormOf = async (envId: string) => {
    if (!d.upstream) throw new OAuthError('invalid_target', 'Customer sign-in is not available on this server', 404);
    return d.upstream.customerForm(envId);
  };

  app.get('/oauth/customer', async (req, reply) => {
    const id = str((req.query as Record<string, unknown>).request) ?? '';
    try {
      const v = await d.authorization.customerView(id, cookies(req)[d.consentCookie]);
      const f = await customerFormOf(v.environment.id);
      return sendCustomer(reply, 200, { ...v, usernameLabel: f.usernameLabel, host: f.host });
    } catch (err) {
      if (err instanceof OAuthError) return errorPage(reply, err.status, err.error, err.description);
      return errorPage(reply, 400, 'sign_in_unavailable', (err as Error).message);
    }
  });

  app.get('/oauth/consent', async (req, reply) => {
    const user = await d.sessions.userFromRequest(req);
    if (!user) return reply.headers(NO_STORE).redirect(d.sessions.loginUrl(req.url), 302);
    const id = str((req.query as Record<string, unknown>).request) ?? '';
    try {
      const view = await d.authorization.view(id, user);
      // per-user upstream sign-in (login_exchange / OAuth broker) happens when the agent first needs it (URL
      // elicitation or a link); consent only offers it, and returns here after an early sign-in
      const signInUrl = d.upstream && (await d.upstream.needsConnection(view.tenantId, view.environment.id, user.id)) ? `/oauth/upstream/${encodeURIComponent(view.environment.id)}/connect?returnTo=${encodeURIComponent(req.url)}` : null;
      return reply.header('content-type', 'text/html; charset=utf-8').headers(NO_STORE).header('content-security-policy', consentCsp(view.redirectUri)).send(consentPage(view, { signInUrl }));
    } catch (err) {
      if (err instanceof OAuthError) return errorPage(reply, err.status, err.error, err.description);
      throw err;
    }
  });

  const limit = async (req: FastifyRequest, route: string, perMinute: number): Promise<boolean> => {
    if (!d.rateLimit) return true;
    return (await d.rateLimit.take(`ip:${req.ip}:${route}`, { capacity: perMinute, refillPerMs: perMinute / 60_000 })).allowed;
  };

  await app.register(async (scope) => {
    await scope.register(formbody, { bodyLimit: 64 * 1024 });
    for (const path of ['/oauth/token', '/oauth/register', '/oauth/revoke']) {
      scope.options(path, async (_req, reply) =>
        reply.status(204).header('access-control-allow-origin', '*').header('access-control-allow-methods', 'POST, OPTIONS').header('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version').header('access-control-max-age', '600').send(),
      );
    }

    scope.post('/oauth/consent', async (req, reply) => {
      const user = await d.sessions.userFromRequest(req);
      if (!user) return errorPage(reply, 401, 'login_required', 'Your console session ended; restart the authorization from your MCP client.');
      const b = (req.body ?? {}) as Record<string, unknown>;
      const scopes = Array.isArray(b.scope) ? b.scope.filter((x): x is string => typeof x === 'string') : typeof b.scope === 'string' ? [b.scope] : [];
      try {
        const out = await d.authorization.decide(str(b.request) ?? '', { decision: b.decision === 'approve' ? 'approve' : 'deny', scopes, ...(str(b.csrf) ? { csrf: str(b.csrf)! } : {}) }, user, (req.cookies as Record<string, string | undefined>)[d.consentCookie], { ip: req.ip, userAgent: str(req.headers['user-agent']) ?? null });
        reply.clearCookie(d.consentCookie, { path: '/', httpOnly: true, secure });
        return reply.headers(NO_STORE).redirect(out.redirectTo, 302);
      } catch (err) {
        if (err instanceof OAuthError) return errorPage(reply, err.status, err.error, err.description);
        throw err;
      }
    });

    scope.post('/oauth/customer', async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const id = str(b.request) ?? '';
      const cookie = cookies(req)[d.consentCookie];
      const meta = { ip: req.ip, userAgent: str(req.headers['user-agent']) ?? null };
      try {
        const v = await d.authorization.customerCheck(id, str(b.csrf), cookie);
        if (b.decision !== 'approve') {
          const out = await d.authorization.customerDecide(id, { approve: false }, cookie, meta);
          reply.clearCookie(d.consentCookie, { path: '/', httpOnly: true, secure });
          return reply.headers(NO_STORE).redirect(out.redirectTo, 302);
        }
        const f = await customerFormOf(v.environment.id);
        const username = (str(b.username) ?? '').trim().slice(0, 256);
        const password = str(b.password) ?? '';
        const view = { ...v, usernameLabel: f.usernameLabel, host: f.host, username };
        if (!username || !password) return sendCustomer(reply, 400, { ...view, error: 'Enter both fields.' });
        // brute-force guard: per sign-in name and environment, and per IP
        if (d.rateLimit) {
          const k = await d.rateLimit.take(`customer-login:${v.environment.id}:${username.toLowerCase()}`, { capacity: 5, refillPerMs: 5 / 300_000 });
          if (!k.allowed || !(await limit(req, 'customer-login', 20))) return sendCustomer(reply, 429, { ...view, error: 'Too many attempts. Wait a few minutes and try again.' });
        }
        const out = await d.upstream!.customerLogin(v.environment.id, { username, password });
        if (!out.ok) return sendCustomer(reply, 400, { ...view, error: `Sign-in failed: ${out.rejected}` });
        const scopes = Array.isArray(b.scope) ? b.scope.filter((x): x is string => typeof x === 'string') : typeof b.scope === 'string' ? [b.scope] : [];
        const done = await d.authorization.customerDecide(id, { approve: true, userId: out.userId, scopes }, cookie, meta);
        reply.clearCookie(d.consentCookie, { path: '/', httpOnly: true, secure });
        return reply.headers(NO_STORE).redirect(done.redirectTo, 302);
      } catch (err) {
        if (err instanceof OAuthError) return errorPage(reply, err.status, err.error, err.description);
        return errorPage(reply, 400, 'sign_in_unavailable', (err as Error).message);
      }
    });

    scope.post('/oauth/token', async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const basic = parseBasic(req.headers.authorization);
      try {
        if (!(await limit(req, 'oauth_token', 120))) throw new OAuthError('slow_down', 'Too many token requests; retry shortly', 429);
        const client = await d.clients.authenticate({ clientId: str(b.client_id), basic, postSecret: str(b.client_secret) });
        const grant = str(b.grant_type);
        let out;
        if (grant === 'authorization_code') out = await d.tokens.redeemCode(client, { code: str(b.code), redirectUri: str(b.redirect_uri), codeVerifier: str(b.code_verifier), resource: str(b.resource) });
        else if (grant === 'refresh_token') out = await d.tokens.refresh(client, { refreshToken: str(b.refresh_token), resource: str(b.resource), scope: str(b.scope) });
        else throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
        return reply.headers(NO_STORE).header('access-control-allow-origin', '*').send(out);
      } catch (err) {
        if (err instanceof OAuthError) return oauthError(reply, err, !!basic);
        throw err;
      }
    });

    scope.post('/oauth/register', async (req, reply) => {
      try {
        if (!(await limit(req, 'oauth_register', 10))) throw new OAuthError('slow_down', 'Too many registrations from this address; retry in a minute', 429);
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new OAuthError('invalid_client_metadata', 'Expected a JSON object');
        const out = await d.clients.register(body as Record<string, unknown>, { ip: req.ip, userAgent: str(req.headers['user-agent']) ?? null });
        return reply.status(201).headers(NO_STORE).header('access-control-allow-origin', '*').send(out);
      } catch (err) {
        if (err instanceof OAuthError) return oauthError(reply, err);
        throw err;
      }
    });

    scope.post('/oauth/revoke', async (req, reply) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const basic = parseBasic(req.headers.authorization);
      try {
        const client = await d.clients.authenticate({ clientId: str(b.client_id), basic, postSecret: str(b.client_secret) });
        await d.tokens.revoke(client, str(b.token));
        return reply.status(200).headers(NO_STORE).header('access-control-allow-origin', '*').send({});
      } catch (err) {
        if (err instanceof OAuthError) return oauthError(reply, err, !!basic);
        throw err;
      }
    });
  });

  if (d.upstream) {
    const up = d.upstream;
    const safeBack = (v: unknown) => (typeof v === 'string' && isSafeReturnTo(v) && !v.startsWith('/api/') ? v : '/connect');
    const sendConnect = (reply: FastifyReply, status: number, v: ConnectView) =>
      reply.status(status).header('content-type', 'text/html; charset=utf-8').headers(NO_STORE).header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'").send(connectPage(v));
    app.get<{ Params: { environmentId: string }; Querystring: { returnTo?: string; for?: string; step_up?: string } }>('/oauth/upstream/:environmentId/connect', async (req, reply) => {
      const user = await d.sessions.userFromRequest(req);
      if (!user) return reply.headers(NO_STORE).redirect(d.sessions.loginUrl(req.url), 302);
      // a sign-in link from an agent (URL elicitation) is for the user who runs that agent
      if (req.query.for && req.query.for !== user.id) return errorPage(reply, 403, 'wrong_account', 'This sign-in link is for another Neurouter account. Sign in to Neurouter with the account your AI agent uses, then open the link again.');
      try {
        const mode = await up.connectMode(req.params.environmentId, user);
        if (mode.kind === 'login') return sendConnect(reply, 200, { ...mode, csrfToken: user.csrfToken, returnTo: safeBack(req.query.returnTo) });
        return reply.headers(NO_STORE).redirect(await up.authorizeUrl(req.params.environmentId, user, req.query.returnTo, { stepUp: req.query.step_up === '1' }), 302);
      } catch (err) {
        return errorPage(reply, 400, 'connect_failed', (err as Error).message);
      }
    });
    await app.register(async (scope) => {
      await scope.register(formbody, { bodyLimit: 16 * 1024 });
      scope.post<{ Params: { environmentId: string } }>('/oauth/upstream/:environmentId/connect', async (req, reply) => {
        const user = await d.sessions.userFromRequest(req);
        if (!user) return errorPage(reply, 401, 'login_required', 'Your Neurouter session ended; sign in and try again.');
        const b = (req.body ?? {}) as Record<string, unknown>;
        const returnTo = safeBack(b.returnTo);
        const username = (str(b.username) ?? '').trim().slice(0, 256);
        const password = str(b.password) ?? '';
        try {
          const mode = await up.connectMode(req.params.environmentId, user);
          if (mode.kind !== 'login') return errorPage(reply, 400, 'connect_failed', 'This environment does not use a sign-in form.');
          const view: ConnectView = { ...mode, csrfToken: user.csrfToken, returnTo, username };
          if (!str(b.csrf) || !timingSafeEqualStr(str(b.csrf)!, user.csrfToken)) return sendConnect(reply, 403, { ...view, error: 'The form expired. Please sign in again.' });
          if (!username || !password) return sendConnect(reply, 400, { ...view, error: 'Enter both fields.' });
          // brute-force guard: per user and environment, and per IP
          if (d.rateLimit) {
            const k = await d.rateLimit.take(`upstream-login:${user.id}:${mode.environment.id}`, { capacity: 5, refillPerMs: 5 / 300_000 });
            if (!k.allowed || !(await limit(req, 'upstream-login', 20))) return sendConnect(reply, 429, { ...view, error: 'Too many attempts. Wait a few minutes and try again.' });
          }
          const out = await up.login(mode.environment.id, user, { username, password });
          if (!out.ok) return sendConnect(reply, 400, { ...view, error: `Sign-in failed: ${out.rejected}` });
          const u = new URL(returnTo, 'http://x');
          if (u.pathname === '/connect') u.searchParams.set('connected', mode.environment.id);
          return reply.headers(NO_STORE).redirect(`${u.pathname}${u.search}`, 303);
        } catch (err) {
          return errorPage(reply, 400, 'connect_failed', (err as Error).message);
        }
      });
    });
    // a customer signing in again (their agent got "sign in again"): no Neurouter session, double-submit CSRF cookie
    const CUSTOMER_CSRF = 'nr_customer_csrf';
    const sendCustomerConnect = (reply: FastifyReply, status: number, v: Parameters<typeof customerConnectPage>[0]) =>
      reply.status(status).header('content-type', 'text/html; charset=utf-8').headers(NO_STORE).header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'").send(customerConnectPage(v));
    app.get<{ Params: { environmentId: string }; Querystring: { for?: string } }>('/oauth/customer/:environmentId/connect', async (req, reply) => {
      try {
        const f = await up.customerForm(req.params.environmentId);
        const csrf = randomToken(16);
        reply.setCookie(CUSTOMER_CSRF, csrf, { path: '/oauth/customer', httpOnly: true, secure, sameSite: 'strict', maxAge: 1800 });
        return sendCustomerConnect(reply, 200, { ...f, csrfToken: csrf, forUser: typeof req.query.for === 'string' ? req.query.for.slice(0, 64) : null });
      } catch (err) {
        return errorPage(reply, 404, 'not_found', (err as Error).message);
      }
    });
    await app.register(async (scope) => {
      await scope.register(formbody, { bodyLimit: 16 * 1024 });
      scope.post<{ Params: { environmentId: string } }>('/oauth/customer/:environmentId/connect', async (req, reply) => {
        const b = (req.body ?? {}) as Record<string, unknown>;
        try {
          const f = await up.customerForm(req.params.environmentId);
          const cookie = cookies(req)[CUSTOMER_CSRF];
          const username = (str(b.username) ?? '').trim().slice(0, 256);
          const password = str(b.password) ?? '';
          const forUser = (str(b.for) ?? '').slice(0, 64) || null;
          const view = { ...f, csrfToken: cookie ?? '', username, forUser };
          if (!cookie || !str(b.csrf) || !timingSafeEqualStr(str(b.csrf)!, cookie)) return sendCustomerConnect(reply, 403, { ...view, error: 'The form expired. Reload the page and sign in again.' });
          if (!username || !password) return sendCustomerConnect(reply, 400, { ...view, error: 'Enter both fields.' });
          if (d.rateLimit) {
            const k = await d.rateLimit.take(`customer-login:${f.environment.id}:${username.toLowerCase()}`, { capacity: 5, refillPerMs: 5 / 300_000 });
            if (!k.allowed || !(await limit(req, 'customer-login', 20))) return sendCustomerConnect(reply, 429, { ...view, error: 'Too many attempts. Wait a few minutes and try again.' });
          }
          const out = await up.customerLogin(f.environment.id, { username, password }, { existingOnly: true, ...(forUser ? { expectUserId: forUser } : {}) });
          if (!out.ok) return sendCustomerConnect(reply, 400, { ...view, error: `Sign-in failed: ${out.rejected}` });
          return sendCustomerConnect(reply, 200, { ...view, done: true });
        } catch (err) {
          return errorPage(reply, 404, 'not_found', (err as Error).message);
        }
      });
    });

    app.get('/oauth/upstream/callback', async (req, reply) => {
      const location = await up.callback(req.query as Record<string, string | undefined>, await d.sessions.userFromRequest(req));
      return reply.headers(NO_STORE).redirect(location, 302);
    });
  }
}
