import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { EndpointBody, EndpointDef, EndpointParams, EndpointQuery, EndpointResponse } from '@neurouter/shared';
import { AppError } from '../../kernel/lib/errors.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Contract access levels of the route (set by registerEndpoint). */
    access?: readonly string[];
  }
}

export interface EndpointRequest<D extends EndpointDef> extends FastifyRequest {
  params: EndpointParams<D> extends undefined ? Record<string, never> : EndpointParams<D>;
  query: EndpointQuery<D> extends undefined ? Record<string, never> : EndpointQuery<D>;
  body: EndpointBody<D>;
}

export type EndpointHandler<D extends EndpointDef> = (
  req: EndpointRequest<D>,
  reply: FastifyReply,
) => Promise<EndpointResponse<D> | void> | EndpointResponse<D> | void;

/**
 * Registers a route straight from the shared contract: method, path, zod schemas for
 * params/query/body and the success response (validated by fastify-type-provider-zod).
 * Every server route must go through this so the server and web client can't drift.
 */
export function registerEndpoint<D extends EndpointDef>(
  app: FastifyInstance,
  def: D,
  handler: EndpointHandler<D>,
  opts: Pick<RouteShorthandOptions, 'preHandler' | 'preValidation' | 'onRequest' | 'config' | 'bodyLimit'> = {},
): void {
  const schema: Record<string, unknown> = {};
  if (def.params) schema.params = def.params;
  if (def.query) schema.querystring = def.query;
  if (def.body) schema.body = def.body;
  if (def.response && def.kind === 'json') schema.response = { [def.status]: def.response };
  const ids = idParamsOf(def.path);
  const preHandler = ids.length ? [idGuard(ids), ...(opts.preHandler ? (Array.isArray(opts.preHandler) ? opts.preHandler : [opts.preHandler]) : [])] : opts.preHandler;
  // R-08: no body where every body field is optional is the empty body (`POST /environments/:id/test` with nothing)
  const emptyBodyOk = def.body !== undefined && def.body.safeParse({}).success;
  const emptyBody = async (req: FastifyRequest) => {
    if (req.body === undefined || req.body === null) req.body = {};
  };
  const preValidation = emptyBodyOk ? [emptyBody, ...(opts.preValidation ? (Array.isArray(opts.preValidation) ? opts.preValidation : [opts.preValidation]) : [])] : opts.preValidation;
  app.withTypeProvider<ZodTypeProvider>().route({
    method: def.method,
    url: def.path,
    schema,
    ...opts,
    ...(preHandler ? { preHandler } : {}),
    ...(preValidation ? { preValidation } : {}),
    // the contract's access levels drive the coarse auth gate (installWebAuth) before validation
    config: { ...((opts.config as object | undefined) ?? {}), access: def.access, tenant: def.tenant !== false },
    handler: async (req, reply) => {
      const out = await handler(req as unknown as EndpointRequest<D>, reply);
      if (reply.sent) return reply;
      if (def.kind === 'empty') return reply.status(204).send();
      // a handler may pick another success status (servers.create: 201 from a preview)
      if (reply.statusCode === 200) reply.status(def.status);
      return out;
    },
  });
}

/** Path parameters that hold row ids (UUIDs); others (`:name`, `:toolName`, `:tenant`) are names. */
const ID_PARAMS = new Set(['id', 'auditId', 'groupId', 'reportId', 'taskRunId', 'buildId']);
/** Routes whose `:id` is not a row id (model providers are addressed by kind-derived ids). */
const NON_UUID_ID_ROUTES = [/^\/api\/settings\/model-providers\//];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function idParamsOf(path: string): string[] {
  if (NON_UUID_ID_ROUTES.some((re) => re.test(path))) return [];
  return [...path.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]!).filter((n) => ID_PARAMS.has(n));
}

/**
 * A malformed id (not a UUID: a typo'd deep link, a slug) is a 404 like an unknown one (0.5.1). Without this check
 * Postgres failed the lookup's uuid cast and the console showed "Internal server error". Runs after the auth gate
 * (preValidation), so permissions are still checked first.
 */
function idGuard(names: string[]) {
  return async (req: FastifyRequest): Promise<void> => {
    const params = (req.params ?? {}) as Record<string, unknown>;
    for (const n of names) {
      const v = params[n];
      if (typeof v === 'string' && !UUID.test(v)) throw new AppError('not_found', `No such ${n === 'id' ? 'resource' : n.replace(/Id$/, '')}: ${v.slice(0, 64)} is not a valid id`, { extensions: { reason: 'malformed_id' } });
    }
  };
}

/** Registers a contract endpoint by registry key (`servers.get`), tagging the route with its key. */
export function route<D extends EndpointDef>(app: FastifyInstance, key: string, def: D, handler: EndpointHandler<D>, opts: Pick<RouteShorthandOptions, 'bodyLimit'> = {}): void {
  registerEndpoint(app, def, handler, { ...opts, config: { key } });
  ROUTED_KEYS.add(key);
}

/** Keys registered by `route()` (the server contract test checks coverage). */
export const ROUTED_KEYS = new Set<string>();
