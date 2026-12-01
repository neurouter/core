import type { LoginExchangeConfig } from './login-exchange.js';

/**
 * Finds an API's own sign-in calls in its compiled tools, so `login_exchange` needs no hand-written
 * configuration for most APIs: the console offers the detected candidate, and the resolved config is stored
 * on the environment (a later spec change becomes a suggestion, never a silent change of how users sign in).
 *
 * The same classifier marks credential operations (sign-in, token refresh/revoke, SSO assertion exchange),
 * which the compiler hides from agents: agents must never ask users for passwords or juggle tokens.
 *
 * Matching works on the words of names (`customerAccessTokenCreate` → customer access token create), so it
 * covers the common spellings (login, signIn, auth_login, authenticate…, tokenAuth, generateCustomerToken),
 * arguments wrapped in an input object (`login(input: {identifier, password})`) and tokens nested in the
 * result (`{ customerAccessToken { accessToken } }`). Union results and tokens sent as cookies or headers
 * are not detected (configure those by hand).
 */

/** The parts of a compiled tool the detector reads (a subset of `ToolDef`). */
export interface AuthDetectTool {
  name: string;
  binding: { type: string; operationType?: 'query' | 'mutation'; document?: string; resultPath?: string[] };
  inputSchema: Schema;
  outputSchema?: Schema | null;
}

interface Schema {
  type?: unknown;
  properties?: Record<string, unknown>;
  required?: string[];
  'x-graphql-scalar'?: unknown;
}

/** Lower-case words of an identifier, with `sign in` / `log on` … joined: `signInUser` → signin user. */
export function nameWords(s: string): string[] {
  const w = s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < w.length; i++) {
    const a = w[i]!;
    const b = w[i + 1];
    if ((a === 'sign' || a === 'log') && (b === 'in' || b === 'on' || b === 'out' || b === 'off')) {
      out.push(a + b);
      i++;
    } else out.push(a);
  }
  return out;
}

const has = (w: string[], ...xs: string[]) => xs.some((x) => w.includes(x));

const LOGIN = ['login', 'logon', 'signin', 'signon', 'authenticate', 'authentication'];
const SIGNOUT = ['logout', 'logoff', 'signout', 'signoff'];
const TOKENISH = ['token', 'tokens', 'jwt', 'session'];
const ISSUE = ['create', 'generate', 'obtain', 'issue', 'get', 'new', 'request', 'auth'];
const PASSWORD = ['password', 'passwd', 'pwd', 'passphrase', 'passcode', 'pin', 'pincode'];
const USER = ['user', 'username', 'login', 'email', 'mail', 'phone', 'identifier', 'ident', 'account', 'handle'];

/**
 * What an operation's name says about it: `login` (sign-in), `issue` (creates a token/session: sign-in only
 * with a password argument), `weak` (auth/authorize alone: credential-related only with credential
 * arguments), or a token-management kind.
 */
export type NameKind = 'login' | 'issue' | 'refresh' | 'signout' | 'revoke' | 'sso' | 'weak' | null;

export function nameKind(name: string): NameKind {
  const w = nameWords(name);
  if (has(w, 'refresh', 'renew') && (has(w, ...TOKENISH, 'auth') || w.length === 1)) return 'refresh';
  if (has(w, ...SIGNOUT)) return 'signout';
  if (has(w, 'revoke', 'invalidate') && has(w, ...TOKENISH)) return 'revoke';
  if ((has(w, 'consume') && has(w, 'acs', 'saml', 'sso')) || (has(w, 'exchange') && has(w, ...TOKENISH))) return 'sso';
  if (has(w, ...LOGIN)) return 'login';
  if (has(w, ...TOKENISH) && has(w, ...ISSUE)) return 'issue';
  if (has(w, 'auth', 'authorize', 'authorise')) return 'weak';
  return null;
}

/** A scalar argument, top-level or one input-object level down (`input.identifier`). */
interface Arg {
  top: string;
  field: string | null;
  words: string[];
  required: boolean;
  /** GraphQL variable type for a nested field (top-level types come from the document). */
  scalar: string;
}

function argsOf(t: AuthDetectTool): Arg[] {
  const out: Arg[] = [];
  const topReq = new Set(t.inputSchema.required ?? []);
  for (const [top, raw] of Object.entries(t.inputSchema.properties ?? {})) {
    const s = (raw ?? {}) as Schema;
    if (s.type === 'object' && s.properties) {
      const req = new Set(s.required ?? []);
      for (const [f, fr] of Object.entries(s.properties)) {
        const fs = (fr ?? {}) as Schema;
        if (fs.type === 'object' || fs.type === 'array') {
          if (topReq.has(top) && req.has(f)) out.push({ top, field: f, words: ['?'], required: true, scalar: '' });
          continue;
        }
        out.push({ top, field: f, words: nameWords(f), required: topReq.has(top) && req.has(f), scalar: typeof fs['x-graphql-scalar'] === 'string' ? fs['x-graphql-scalar'] : fs.type === 'integer' ? 'Int' : fs.type === 'boolean' ? 'Boolean' : fs.type === 'number' ? 'Float' : 'String' });
      }
      continue;
    }
    out.push({ top, field: null, words: nameWords(top), required: topReq.has(top), scalar: '' });
  }
  return out;
}

const isPassword = (a: Arg) => has(a.words, ...PASSWORD) && !has(a.words, 'new', 'old', 'confirm', 'confirmation', 'repeat', 'hash');
const isUser = (a: Arg) => has(a.words, ...USER) && !has(a.words, ...PASSWORD);
const isRefreshArg = (a: Arg) => has(a.words, 'refresh') && has(a.words, 'token', 'jwt');

/** String leaves of the result (up to three object levels), as paths below the operation's field. */
function leaves(s: Schema | null | undefined, prefix: string[] = [], depth = 0): string[][] {
  const out: string[][] = [];
  for (const [k, raw] of Object.entries(s?.properties ?? {})) {
    const c = (raw ?? {}) as Schema;
    if (c.type === 'object') {
      if (depth < 2) out.push(...leaves(c, [...prefix, k], depth + 1));
    } else if (c.type === 'string' || c.type === 'integer' || c.type === 'number') out.push([...prefix, k]);
  }
  return out;
}

const last = (p: string[]) => nameWords(p[p.length - 1]!);
const isTokenLeaf = (p: string[]) => {
  const w = last(p);
  // accessToken, authToken, sessionToken, idToken, jwt … (not tokenType, tokenExpiresAt, refreshToken, csrfToken)
  return (w[w.length - 1] === 'token' || w[w.length - 1] === 'jwt') && !has(w, 'refresh', 'csrf', 'reset', 'verification', 'confirmation');
};
const isRefreshLeaf = (p: string[]) => has(last(p), 'refresh') && has(last(p), 'token', 'jwt');
const isExpiresInLeaf = (p: string[]) => /^(expires_?in|expires_?in_?seconds|ttl)$/i.test(p[p.length - 1]!);

interface Found {
  token: string[];
  refresh?: string[];
  expiresIn?: string[];
}

function resultTokens(t: AuthDetectTool): Found | null {
  const ls = leaves(t.outputSchema);
  // shallowest token leaf; access/auth tokens before others
  const tokens = ls.filter(isTokenLeaf).sort((a, b) => a.length - b.length || Number(has(last(b), 'access', 'auth')) - Number(has(last(a), 'access', 'auth')));
  if (!tokens[0]) return null;
  const refresh = ls.find(isRefreshLeaf);
  const exp = ls.find(isExpiresInLeaf);
  return { token: tokens[0], ...(refresh ? { refresh } : {}), ...(exp ? { expiresIn: exp } : {}) };
}

const fieldName = (t: AuthDetectTool) => t.binding.resultPath?.[0] ?? t.name;

/** True for operations that exchange or manage credentials (hidden from agents by the compiler). */
export function isCredentialOperation(t: AuthDetectTool): boolean {
  if (t.binding.type === 'graphql' && t.binding.operationType !== 'mutation') return false;
  const kind = nameKind(fieldName(t)) ?? nameKind(t.name);
  if (kind === 'refresh' || kind === 'signout' || kind === 'revoke' || kind === 'sso') return true;
  const args = argsOf(t);
  const password = args.some(isPassword);
  if (args.some(isRefreshArg)) return true;
  // login-named: a sign-in (takes a secret, returns a token, or takes nothing); not `updateLoginSettings`
  if (kind === 'login' && (password || args.some((a) => has(a.words, 'secret', 'otp', 'code')) || resultTokens(t) !== null || args.length === 0)) return true;
  // a token-issuing or auth-named call that takes a password (tokenAuth, generateCustomerToken …)
  if ((kind === 'issue' || kind === 'weak') && password) return true;
  // user + password in, token out, whatever the name (`createUser(email, password)` returns no token)
  return password && args.some(isUser) && resultTokens(t) !== null;
}

/** `$name: Type` variable types of a GraphQL document. */
function variableTypes(doc: string): Map<string, string> {
  const head = doc.slice(0, doc.indexOf('{'));
  const out = new Map<string, string>();
  for (const m of head.matchAll(/\$(\w+)\s*:\s*([\w![\]]+)/g)) out.set(m[1]!, m[2]!);
  return out;
}

/** `a { b c } d` from result paths (in order). */
function selection(paths: string[][]): string {
  const root = new Map<string, Map<string, unknown>>();
  for (const p of paths) {
    let cur = root as Map<string, unknown>;
    for (const k of p) {
      if (!cur.has(k)) cur.set(k, new Map());
      cur = cur.get(k) as Map<string, unknown>;
    }
  }
  const render = (m: Map<string, unknown>): string =>
    [...m.entries()].map(([k, v]) => ((v as Map<string, unknown>).size ? `${k} { ${render(v as Map<string, unknown>)} }` : k)).join(' ');
  return render(root as Map<string, unknown>);
}

/**
 * The operation call with the given arguments bound to variables: `login(login: $username, password: $password)`
 * or `login(input: { identifier: $username, password: $password })`. Returns the variable declarations too.
 */
function call(t: AuthDetectTool, bound: Array<{ arg: Arg; variable: string }>): { vars: string; args: string } {
  const types = variableTypes(t.binding.document ?? '');
  const vars: string[] = [];
  const parts: string[] = [];
  const nested = new Map<string, string[]>();
  for (const { arg, variable } of bound) {
    if (arg.field === null) {
      vars.push(`$${variable}: ${types.get(arg.top) ?? 'String!'}`);
      parts.push(`${arg.top}: $${variable}`);
    } else {
      vars.push(`$${variable}: ${arg.scalar}!`);
      if (!nested.has(arg.top)) {
        nested.set(arg.top, []);
        parts.push(arg.top);
      }
      nested.get(arg.top)!.push(`${arg.field}: $${variable}`);
    }
  }
  const args = parts.map((p) => (nested.has(p) ? `${p}: { ${nested.get(p)!.join(', ')} }` : p)).join(', ');
  return { vars: vars.join(', '), args };
}

const dotted = (field: string, p: string[] | undefined) => (p ? `data.${[field, ...p].join('.')}` : undefined);

export interface LoginExchangeCandidate {
  /** Tool names of the sign-in (and refresh) operations. */
  loginTool: string;
  refreshTool: string | null;
  /** Ready-to-store config (all defaults applied by the schema on save). */
  config: Omit<LoginExchangeConfig, 'usernameField' | 'passwordField' | 'headerName' | 'prefix'> & Partial<Pick<LoginExchangeConfig, 'headerName' | 'prefix'>>;
  /** Higher is better: password logins before PIN logins, refreshable before not, sign-in names first. */
  score: number;
}

/**
 * GraphQL sign-in candidates: a mutation with a user-like and a password-like argument (other required
 * arguments make it unusable) whose result has a token-like field; plus a refresh mutation taking a
 * refresh token and returning a token, when there is one. A sign-in-named mutation (login, signIn,
 * authenticate…) with exactly two required arguments, one of them secret-like, also counts.
 */
export function detectLoginExchange(tools: readonly AuthDetectTool[]): LoginExchangeCandidate[] {
  const gql = tools.filter((t) => t.binding.type === 'graphql' && t.binding.operationType === 'mutation' && t.binding.document);
  const refresh = gql
    .map((t) => {
      const args = argsOf(t);
      const rArg = args.find(isRefreshArg);
      const found = resultTokens(t);
      if (!rArg || !found || args.some((a) => a.required && a !== rArg)) return null;
      const field = fieldName(t);
      const c = call(t, [{ arg: rArg, variable: 'refreshToken' }]);
      return {
        tool: t.name,
        named: nameKind(field) === 'refresh',
        refresh: {
          query: `mutation (${c.vars}) { ${field}(${c.args}) { ${selection([found.token, found.refresh, found.expiresIn].filter((p): p is string[] => !!p))} } }`,
          refreshTokenField: 'refreshToken',
          tokenPath: dotted(field, found.token)!,
          ...(found.refresh ? { refreshTokenPath: dotted(field, found.refresh) } : {}),
          ...(found.expiresIn ? { expiresInPath: dotted(field, found.expiresIn) } : {}),
        },
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => Number(b.named) - Number(a.named));
  const out: LoginExchangeCandidate[] = [];
  for (const t of gql) {
    const field = fieldName(t);
    const kind = nameKind(field);
    const args = argsOf(t);
    const found = resultTokens(t);
    if (!found) continue;
    let pArg = args.find(isPassword);
    let uArg = args.find(isUser);
    if ((!pArg || !uArg) && kind === 'login') {
      // a sign-in-named call with unusual argument names: two required scalars, one secret-like
      const req = args.filter((a) => a.required && a.words[0] !== '?');
      const secret = req.find((a) => has(a.words, ...PASSWORD, 'secret', 'key', 'code'));
      if (req.length === 2 && secret) {
        pArg = secret;
        uArg = req.find((a) => a !== secret);
      }
    }
    if (!pArg || !uArg) continue;
    if (args.some((a) => a.required && a !== pArg && a !== uArg)) continue;
    const r = found.refresh ? (refresh[0] ?? null) : null;
    const c = call(t, [
      { arg: uArg, variable: 'username' },
      { arg: pArg, variable: 'password' },
    ]);
    const uw = uArg.words;
    const label = has(uw, 'email', 'mail') ? 'Email' : has(uw, 'phone') ? 'Phone' : has(uw, 'login') ? 'Login' : has(uw, 'identifier', 'ident') ? 'Email or username' : 'Username';
    out.push({
      loginTool: t.name,
      refreshTool: r?.tool ?? null,
      score: (has(pArg.words, 'pin', 'pincode') ? 0 : 10) + (r ? 5 : 0) + (kind === 'login' ? 3 : kind === 'issue' ? 2 : 0),
      config: {
        kind: 'graphql',
        query: `mutation (${c.vars}) { ${field}(${c.args}) { ${selection([found.token, found.refresh, found.expiresIn].filter((p): p is string[] => !!p))} } }`,
        tokenPath: dotted(field, found.token)!,
        ...(found.refresh ? { refreshTokenPath: dotted(field, found.refresh) } : {}),
        ...(found.expiresIn ? { expiresInPath: dotted(field, found.expiresIn) } : {}),
        ...(r ? { refresh: r.refresh } : {}),
        usernameLabel: label,
      },
    });
  }
  return out.sort((a, b) => b.score - a.score);
}
