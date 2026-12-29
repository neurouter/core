import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { ADMIN_SERVER_SLUG } from '@neurouter/shared';
import type { SystemRequest, SystemResponse, SystemUpstream } from '../../kernel/admin-mcp/upstream.js';
import type { MainDB } from '../../kernel/db/schema.js';
import { parseJsonColumn } from '../../kernel/lib/json.js';
import type { AgentHandoffs } from './handoff.js';
import type { InternalCalls } from './internal-calls.js';
import type { AdminMcpService } from './service.js';

/** Download tools return at most this much text (specs can be megabytes). */
export const DOWNLOAD_CAP_BYTES = 256 * 1024;

/**
 * Field names that carry a secret value. A response from an admin call never carries one: control-plane responses
 * carry references only, and this filter drops any such field that is not on the allow list (defense in depth).
 * `value` is allowed only where it is a plain number (metrics points) or inside known non-secret shapes.
 */
export const SECRET_FIELD = /^(token|secret|value|apiKey|api_key|password|webhookSecret|clientSecret|client_secret)$/i;

/** Response fields with a secret-like name that are not secrets (paths as `parent.field`; `*` any parent). */
export const SECRET_FIELD_ALLOW = new Set<string>(['*.secretRef', 'auth.secret', 'header.secret', 'query.secret']);

/** Drops secret-named fields whose value is a string (numbers, booleans and references stay). */
export function scrubSecrets(v: unknown, parent = ''): unknown {
  if (Array.isArray(v)) return v.map((x) => scrubSecrets(x, parent));
  if (!v || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (SECRET_FIELD.test(k) && typeof x === 'string' && !isReference(x) && !SECRET_FIELD_ALLOW.has(`${parent}.${k}`) && !SECRET_FIELD_ALLOW.has(`*.${k}`)) {
      out[k] = '[not shown]';
      continue;
    }
    out[k] = scrubSecrets(x, k);
  }
  return out;
}

/** `env:NAME` / `secret:NAME` references and the redaction markers are not values. */
function isReference(s: string): boolean {
  return /^(env|secret):[A-Za-z_][A-Za-z0-9_.-]*$/.test(s) || s === '[REDACTED]' || s === '[not shown]' || s === '' || s === '***';
}

type Inject = FastifyInstance['inject'];

/**
 * The system environment's upstream (docs/admin-mcp.md, "How a call runs"): each admin tool call becomes the same
 * `/api` request the console would send, dispatched in-process (`app.inject`) as the user the agent acts for. The
 * console's handlers, access lists, quota hooks, validation and `admin_action` audit rows apply unchanged. Then:
 * new key tokens are sealed for the reveal page and never returned; a pending secret request becomes a URL
 * elicitation; secret-named fields are dropped; downloads are capped. Three hand-written tools (`/_admin/...`)
 * compose console calls: whoami, get_job, rotate_api_key.
 */
export class ControlPlaneSystemUpstream implements SystemUpstream {
  private inject: Inject | null = null;

  constructor(
    private readonly d: { db: Kysely<MainDB>; calls: InternalCalls; handoffs: AgentHandoffs; admin: AdminMcpService; sleep?: (ms: number) => Promise<void>; now: () => number },
  ) {}

  /** The Fastify instance requests are dispatched into (set once routes are registered). */
  bind(app: FastifyInstance): void {
    this.inject = app.inject.bind(app);
  }

  async handle(req: SystemRequest, signal?: AbortSignal): Promise<SystemResponse> {
    if (req.path.startsWith('/_admin/')) return this.virtual(req, signal);
    const res = await this.call(req, req.method, req.path, req.query, req.body, await this.withDraftEtag(req));
    return this.post(req, res);
  }

  /**
   * Saving or publishing an overlay draft needs `If-Match` with the draft's ETag (the console sends the one it
   * loaded). Agent tools have no header arguments, so when the call brings none, the current draft's ETag is used:
   * patch ops apply to the draft as it is now, and a publish is still guarded by `expectedRev`.
   */
  private async withDraftEtag(req: SystemRequest): Promise<Record<string, string>> {
    const headers = req.headers ?? {};
    if (Object.keys(headers).some((k) => k.toLowerCase() === 'if-match')) return headers;
    const m = /^\/api\/servers\/([^/]+)\/overlay\/(draft|publish)$/.exec(req.path);
    if (!m || !((m[2] === 'draft' && req.method === 'PATCH') || (m[2] === 'publish' && req.method === 'POST'))) return headers;
    const cur = await this.call(req, 'GET', `/api/servers/${m[1]}/overlay/draft`, {}, undefined);
    const etag = cur.status === 200 ? cur.headers.etag : undefined;
    return etag ? { ...headers, 'if-match': etag } : headers;
  }

  /** One in-process console request as the call's user. */
  private async call(req: SystemRequest, method: string, path: string, query: Record<string, string | string[]>, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string>; body: unknown; text: string }> {
    if (!this.inject) throw new Error('the Admin MCP upstream is not bound to the server');
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) for (const x of Array.isArray(v) ? v : [v]) qs.append(k, x);
    const url = `${path}${qs.size ? `?${qs.toString()}` : ''}`;
    const h = this.d.calls.open(req.identity);
    try {
      const forwarded: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) if (/^(if-match|content-type)$/i.test(k)) forwarded[k.toLowerCase()] = v;
      const res = await this.inject({
        method: method as 'GET',
        url,
        headers: { ...forwarded, ...h.headers, 'user-agent': req.identity.userAgent ?? 'neurouter-admin-mcp', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
        remoteAddress: req.identity.ip ?? '127.0.0.1',
      });
      const ct = String(res.headers['content-type'] ?? '');
      const text = res.body;
      let parsed: unknown = null;
      if (/json/i.test(ct)) {
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = { text };
        }
      } else if (text) {
        const capped = Buffer.byteLength(text) > DOWNLOAD_CAP_BYTES;
        parsed = { text: capped ? Buffer.from(text).subarray(0, DOWNLOAD_CAP_BYTES).toString('utf8') : text, contentType: ct.split(';')[0] || null, ...(capped ? { truncated: true, totalBytes: Buffer.byteLength(text) } : {}) };
      }
      const out: Record<string, string> = { 'content-type': /json/i.test(ct) || !text ? 'application/json' : 'application/json' };
      for (const k of ['etag', 'retry-after']) if (res.headers[k]) out[k] = String(res.headers[k]);
      return { status: res.statusCode, headers: out, body: parsed, text };
    } finally {
      h.release();
    }
  }

  private async post(req: SystemRequest, res: { status: number; headers: Record<string, string>; body: unknown }): Promise<SystemResponse> {
    let body = res.body;
    const ok = res.status >= 200 && res.status < 300;
    // a new key: the token goes to the reveal page, never to the agent
    if (ok && req.method === 'POST' && req.path === '/api/keys' && body && typeof body === 'object') {
      body = await this.withReveal(req, body as Record<string, unknown>);
    }
    let elicit: SystemResponse['elicit'];
    if (ok && req.method === 'POST' && req.path === '/api/secret-requests' && body && typeof body === 'object') {
      const b = body as { status?: string; url?: string | null; ref?: string };
      if (b.status === 'pending' && b.url) {
        const name = String(b.ref ?? '').replace(/^secret:/, '');
        elicit = { url: b.url, message: `Enter the value for ${name} in Neurouter. The agent never sees it.` };
      }
    }
    // get_overlay_draft with a selector: that entry and what an edit needs, not the whole YAML
    if (ok && req.method === 'GET' && req.query.selector !== undefined && /^\/api\/servers\/[^/]+\/overlay\/draft$/.test(req.path) && body && typeof body === 'object') {
      const d = body as { entry?: unknown; etag?: unknown; changeCount?: unknown; basedOnRev?: unknown };
      body = { entry: d.entry ?? null, etag: d.etag, changeCount: d.changeCount, basedOnRev: d.basedOnRev };
    }
    return { status: res.status, headers: res.headers, body: scrubSecrets(body), ...(elicit ? { elicit } : {}) };
  }

  private async withReveal(req: SystemRequest, b: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { token, ...rest } = b;
    const key = rest.key as { id?: string } | undefined;
    if (typeof token !== 'string' || !key?.id) return rest;
    const r = await this.d.handoffs.sealToken({ tenantId: req.identity.tenantId, userId: req.identity.userId, apiKeyId: key.id, token, clientName: req.identity.clientName });
    return { ...rest, reveal: { url: r.url, expiresAt: new Date(r.expiresAt).toISOString(), note: 'Give this link to the user: it shows the token once, to them only, in Neurouter. The token is never sent to the agent.' } };
  }

  /* ------------------------------------------------------------------ hand-written tools */

  private async virtual(req: SystemRequest, signal?: AbortSignal): Promise<SystemResponse> {
    const json = (status: number, body: unknown): SystemResponse => ({ status, headers: { 'content-type': 'application/json' }, body });
    const problem = (status: number, code: string, detail: string) => json(status, { type: `https://neurouter.dev/problems/${code}`, title: code, status, code, detail });
    if (req.path === '/_admin/whoami') {
      const me = await this.call(req, 'GET', '/api/me', {}, undefined);
      if (me.status !== 200) return json(me.status, me.body);
      const ent = await this.call(req, 'GET', '/api/me/entitlements', {}, undefined);
      const m = me.body as { user?: { id?: string; name?: string; email?: string }; tenant?: { id?: string; slug?: string; name?: string; role?: string } | null; role?: string };
      const settings = await this.d.admin.settingsOf(req.identity.tenantId);
      return json(200, {
        user: m.user ? { id: m.user.id, name: m.user.name, email: m.user.email } : null,
        organization: m.tenant ? { id: m.tenant.id, slug: m.tenant.slug, name: m.tenant.name } : null,
        role: m.tenant?.role ?? m.role ?? null,
        client: { name: req.identity.clientName, version: req.identity.clientVersion },
        credential: req.identity.principalType === 'api_key' ? { type: 'admin_key', id: req.identity.apiKeyId } : { type: 'oauth', clientId: req.identity.oauthClientId },
        scopes: req.identity.scopes,
        ceiling: settings.maxScopes.map((s) => `admin:${s}`),
        deploymentMode: this.d.admin.mode,
        plan: ent.status === 200 ? ent.body : null,
        rules: 'You act as this user with their role. You can never approve anything, change members or IdP mapping, or change the rules of this Admin MCP. Risky changes ask the user to approve them in Neurouter; secrets are entered by the user on a Neurouter page.',
      });
    }
    const job = /^\/_admin\/jobs\/([^/]+)\/wait$/.exec(req.path);
    if (job) {
      const id = decodeURIComponent(job[1]!);
      const waitSec = Math.max(0, Math.min(25, Number((req.body as { waitSeconds?: number } | undefined)?.waitSeconds ?? 20)));
      const deadline = this.d.now() + waitSec * 1000;
      const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      for (;;) {
        const r = await this.call(req, 'GET', `/api/jobs/${encodeURIComponent(id)}`, {}, undefined);
        const status = (r.body as { status?: string } | null)?.status;
        if (r.status !== 200 || (status !== 'queued' && status !== 'running') || this.d.now() >= deadline || signal?.aborted) return json(r.status, scrubSecrets(r.body));
        await sleep(Math.min(500, Math.max(0, deadline - this.d.now())));
      }
    }
    const rot = /^\/_admin\/keys\/([^/]+)\/rotate$/.exec(req.path);
    if (rot) {
      const id = decodeURIComponent(rot[1]!);
      const k = await this.d.db
        .selectFrom('api_keys as k')
        .innerJoin('servers as s', 's.id', 'k.server_id')
        .select(['k.id', 'k.name', 'k.server_id', 'k.environment_id', 'k.scopes', 'k.profile', 'k.rate_limit', 'k.purpose', 'k.revoked_at', 'k.last_used_at', 's.slug as serverSlug'])
        .where('k.tenant_id', '=', req.identity.tenantId)
        .where('k.id', '=', id)
        .executeTakeFirst();
      if (!k || k.purpose !== 'user' || k.serverSlug === ADMIN_SERVER_SLUG) return problem(404, 'not_found', 'No such API key');
      if (k.revoked_at !== null) return problem(409, 'conflict', 'This key is revoked; create a new one with create_api_key');
      const name = (req.body as { name?: string } | undefined)?.name ?? `${k.name} (rotated)`.slice(0, 100);
      const created = await this.call(req, 'POST', '/api/keys', {}, {
        name,
        serverId: k.server_id,
        environmentId: k.environment_id,
        scopes: parseJsonColumn<string[]>(k.scopes) ?? ['tools:read'],
        ...(k.profile ? { profile: k.profile } : {}),
        ...(k.rate_limit ? { rateLimit: parseJsonColumn(k.rate_limit) } : {}),
      });
      if (created.status < 200 || created.status >= 300) return json(created.status, created.body);
      const out = (await this.post({ ...req, method: 'POST', path: '/api/keys' }, created)).body as Record<string, unknown>;
      return json(200, {
        newKey: out.key,
        reveal: out.reveal,
        oldKey: { id: k.id, name: k.name, lastUsedAt: k.last_used_at ? new Date(k.last_used_at).toISOString() : null, stillActive: true },
        next: `Once the user confirms the new key is in place (check lastUsedAt with list_api_keys), revoke the old one: revoke_api_key({ id: "${k.id}" }). Revoking needs their approval.`,
      });
    }
    return problem(404, 'not_found', 'Unknown admin operation');
  }
}
