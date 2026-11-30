import type { LoginExchangeConfig } from './login-exchange.js';

/**
 * Finds an API's own sign-in calls in its compiled tools, so `login_exchange` needs no hand-written
 * configuration for most APIs: the console offers the detected candidate, and the resolved config is stored
 * on the environment (a later spec change becomes a suggestion, never a silent change of how users sign in).
 *
 * The same classifier marks credential operations (sign-in, token refresh/revoke, SSO assertion exchange),
 * which the compiler hides from agents: agents must never ask users for passwords or juggle tokens.
 */

/** The parts of a compiled tool the detector reads (a subset of `ToolDef`). */
export interface AuthDetectTool {
  name: string;
  binding: { type: string; operationType?: 'query' | 'mutation'; document?: string; resultPath?: string[] };
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  outputSchema?: { properties?: Record<string, unknown> } | null;
}

const PASSWORD_ARG = /^(password|passwd|pass|passphrase|pin|pin_?code|secret)$/i;
const USER_ARG = /^(login|username|user_?name|user|email|e_?mail|phone|identifier|account)$/i;
const REFRESH_ARG = /^refresh_?token$/i;
const TOKEN_PROP = /^(token|access_?token|jwt|id_?token|session_?token|auth_?token)$/i;
const REFRESH_PROP = /^refresh_?token$/i;
const EXPIRES_PROP = /^(expires_?in|expires_?in_?seconds|ttl)$/i;
const CREDENTIAL_NAME = /^(log_?in|sign_?in|pin_?log_?in|authenticate|refresh_?tokens?|refresh_?access_?token|log_?out|sign_?out|revoke_?(user_?)?tokens?|consume_?(acs|saml|sso)_?token|exchange_?token)$/i;

const props = (s: { properties?: Record<string, unknown> } | null | undefined) => Object.keys(s?.properties ?? {});
const fieldName = (t: AuthDetectTool) => t.binding.resultPath?.[0] ?? t.name;

/** True for operations that exchange or manage credentials (hidden from agents by the compiler). */
export function isCredentialOperation(t: AuthDetectTool): boolean {
  const field = fieldName(t);
  if (t.binding.type === 'graphql' && t.binding.operationType !== 'mutation') return false;
  const args = props(t.inputSchema);
  if (CREDENTIAL_NAME.test(field) || CREDENTIAL_NAME.test(t.name)) return true;
  if (args.some((a) => PASSWORD_ARG.test(a) && !/^secret$/i.test(a)) && args.some((a) => USER_ARG.test(a))) return true;
  if (args.some((a) => REFRESH_ARG.test(a))) return true;
  return false;
}

/** `$name: Type` variable types of a GraphQL document. */
function variableTypes(doc: string): Map<string, string> {
  const head = doc.slice(0, doc.indexOf('{'));
  const out = new Map<string, string>();
  for (const m of head.matchAll(/\$(\w+)\s*:\s*([\w![\]]+)/g)) out.set(m[1]!, m[2]!);
  return out;
}

export interface LoginExchangeCandidate {
  /** Tool names of the sign-in (and refresh) operations. */
  loginTool: string;
  refreshTool: string | null;
  /** Ready-to-store config (all defaults applied by the schema on save). */
  config: Omit<LoginExchangeConfig, 'usernameField' | 'passwordField' | 'headerName' | 'prefix'> & Partial<Pick<LoginExchangeConfig, 'headerName' | 'prefix'>>;
  /** Higher is better: password logins before PIN logins, refreshable before not. */
  score: number;
}

/**
 * GraphQL sign-in candidates: a mutation with a user-like and a password-like argument (other required
 * arguments make it unusable) whose result has a token-like field; plus a refresh mutation taking a
 * refresh token and returning a token, when there is one.
 */
export function detectLoginExchange(tools: readonly AuthDetectTool[]): LoginExchangeCandidate[] {
  const gql = tools.filter((t) => t.binding.type === 'graphql' && t.binding.operationType === 'mutation' && t.binding.document);
  const refresh = gql
    .map((t) => {
      const args = props(t.inputSchema);
      const rArg = args.find((a) => REFRESH_ARG.test(a));
      const out = props(t.outputSchema);
      const tok = out.find((p) => TOKEN_PROP.test(p));
      const others = (t.inputSchema.required ?? []).filter((a) => a !== rArg);
      if (!rArg || !tok || others.length) return null;
      const types = variableTypes(t.binding.document!);
      const field = fieldName(t);
      const rProp = out.find((p) => REFRESH_PROP.test(p));
      const eProp = out.find((p) => EXPIRES_PROP.test(p));
      return {
        tool: t.name,
        refresh: {
          query: `mutation ($refreshToken: ${types.get(rArg) ?? 'String!'}) { ${field}(${rArg}: $refreshToken) { ${[tok, rProp, eProp].filter(Boolean).join(' ')} } }`,
          refreshTokenField: 'refreshToken',
          tokenPath: `data.${field}.${tok}`,
          ...(rProp ? { refreshTokenPath: `data.${field}.${rProp}` } : {}),
          ...(eProp ? { expiresInPath: `data.${field}.${eProp}` } : {}),
        },
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const out: LoginExchangeCandidate[] = [];
  for (const t of gql) {
    const args = props(t.inputSchema);
    const pArg = args.find((a) => PASSWORD_ARG.test(a));
    const uArg = args.find((a) => USER_ARG.test(a));
    const outProps = props(t.outputSchema);
    const tok = outProps.find((p) => TOKEN_PROP.test(p));
    if (!pArg || !uArg || !tok) continue;
    if ((t.inputSchema.required ?? []).some((a) => a !== pArg && a !== uArg)) continue;
    const types = variableTypes(t.binding.document!);
    const field = fieldName(t);
    const rProp = outProps.find((p) => REFRESH_PROP.test(p));
    const eProp = outProps.find((p) => EXPIRES_PROP.test(p));
    const r = rProp ? (refresh[0] ?? null) : null;
    const label = /mail/i.test(uArg) ? 'Email' : /phone/i.test(uArg) ? 'Phone' : /login/i.test(uArg) ? 'Login' : 'Username';
    out.push({
      loginTool: t.name,
      refreshTool: r?.tool ?? null,
      score: (/pin/i.test(pArg) ? 0 : 10) + (r ? 5 : 0) + (/^(log_?in|sign_?in|authenticate)$/i.test(field) ? 3 : 0),
      config: {
        kind: 'graphql',
        query: `mutation ($username: ${types.get(uArg) ?? 'String!'}, $password: ${types.get(pArg) ?? 'String!'}) { ${field}(${uArg}: $username, ${pArg}: $password) { ${[tok, rProp, eProp].filter(Boolean).join(' ')} } }`,
        tokenPath: `data.${field}.${tok}`,
        ...(rProp ? { refreshTokenPath: `data.${field}.${rProp}` } : {}),
        ...(eProp ? { expiresInPath: `data.${field}.${eProp}` } : {}),
        ...(r ? { refresh: r.refresh } : {}),
        usernameLabel: label,
      },
    });
  }
  return out.sort((a, b) => b.score - a.score);
}
