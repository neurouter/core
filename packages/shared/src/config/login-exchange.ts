import * as z from 'zod';

/** Dot path into a JSON response, e.g. `data.login.token` (array indexes as numbers: `items.0.id`). */
const JsonPath = z.string().regex(/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/, 'use a dot path such as data.login.token');
const FieldName = z.string().min(1).max(128);
const HeaderName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/, 'invalid header name');
/** Absolute http(s) URL, or a path relative to the environment's base URL. */
const CallUrl = z
  .string()
  .max(2048)
  .refine((v) => v.startsWith('/') || /^https?:\/\//.test(v), 'use an http(s) URL or a path starting with /');

/**
 * `login_exchange` upstream auth: per-user sign-in to an API that has a login call but no OAuth server.
 * Each user signs in once on Neurouter's Connect page; Neurouter posts the credentials to the API's login
 * call, keeps only the returned token (and refresh token) encrypted per user and environment, and never
 * stores the password. Agents never see the credentials or the login call.
 *
 * GraphQL documents receive the variables `$username` and `$password` (login) and `$refreshToken` (refresh).
 * JSON calls POST `{ [usernameField]: …, [passwordField]: … }` and `{ [refreshTokenField]: … }`.
 */
export const LoginExchangeConfig = z
  .strictObject({
    kind: z.enum(['graphql', 'json']).default('graphql'),
    /** Default: the environment's base URL (for GraphQL, the endpoint the tools post to). */
    url: CallUrl.optional(),
    /** GraphQL login document, e.g. `mutation($username: String!, $password: String!) { login(login: $username, password: $password) { token refreshToken } }`. */
    query: z.string().min(1).max(4000).optional(),
    usernameField: FieldName.default('username'),
    passwordField: FieldName.default('password'),
    tokenPath: JsonPath,
    refreshTokenPath: JsonPath.optional(),
    /** Seconds until the token expires; without it, a JWT's `exp` claim is used when present. */
    expiresInPath: JsonPath.optional(),
    refresh: z
      .strictObject({
        url: CallUrl.optional(),
        query: z.string().min(1).max(4000).optional(),
        refreshTokenField: FieldName.default('refreshToken'),
        tokenPath: JsonPath,
        refreshTokenPath: JsonPath.optional(),
        expiresInPath: JsonPath.optional(),
      })
      .optional(),
    /** How the token is sent upstream: `<headerName>: <prefix><token>`. */
    headerName: HeaderName.default('authorization'),
    prefix: z.string().max(32).default('Bearer '),
    /** Label of the username field on the Connect page ("Email", "Login", …). */
    usernameLabel: z.string().min(1).max(64).default('Username'),
  })
  .superRefine((c, ctx) => {
    if (c.kind === 'graphql' && !c.query) ctx.addIssue({ code: 'custom', path: ['query'], message: 'a GraphQL login needs query (a mutation using $username and $password)' });
    if (c.kind === 'graphql' && c.refresh && !c.refresh.query) ctx.addIssue({ code: 'custom', path: ['refresh', 'query'], message: 'a GraphQL refresh needs query (a mutation using $refreshToken)' });
  });
export type LoginExchangeConfig = z.infer<typeof LoginExchangeConfig>;
export type LoginExchangeConfigInput = z.input<typeof LoginExchangeConfig>;
