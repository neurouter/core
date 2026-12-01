import { describe, expect, it } from 'vitest';
import { detectLoginExchange, isCredentialOperation, type AuthDetectTool } from './login-exchange-detect.js';
import { LoginExchangeConfig } from './login-exchange.js';

const gql = (name: string, field: string, args: Record<string, string>, out: string[], required = Object.keys(args), op: 'query' | 'mutation' = 'mutation'): AuthDetectTool => ({
  name,
  binding: { type: 'graphql', operationType: op, resultPath: [field], document: `${op} X(${Object.entries(args).map(([a, t]) => `$${a}: ${t}`).join(', ')}) {\n  ${field} { x }\n}` },
  inputSchema: { properties: Object.fromEntries(Object.keys(args).map((a) => [a, {}])), required },
  outputSchema: { properties: Object.fromEntries(out.map((p) => [p, p === 'user' ? { type: 'object', properties: { id: { type: 'string' } } } : { type: 'string' }])) },
});

describe('login_exchange detection', () => {
  const tools = [
    gql('login', 'login', { login: 'String!', password: 'String!' }, ['id', 'token', 'refreshToken', 'user']),
    gql('pin_login', 'pinLogin', { phone: 'String!', pincode: 'String!', pinhash: 'String!' }, ['token']),
    gql('refresh_tokens', 'refreshTokens', { refreshToken: 'String!', scopes: '[String!]' }, ['token', 'refreshToken'], ['refreshToken']),
    gql('create_user', 'createUser', { email: 'String!', name: 'String!' }, ['id']),
    gql('me', 'me', {}, ['id', 'token'], [], 'query'),
  ];

  it('finds a GraphQL login + refresh pair and builds a valid config', () => {
    const [c, ...rest] = detectLoginExchange(tools);
    expect(rest).toHaveLength(0); // pinLogin needs a third required argument
    expect(c).toMatchObject({ loginTool: 'login', refreshTool: 'refresh_tokens' });
    const cfg = LoginExchangeConfig.parse(c!.config);
    expect(cfg.query).toBe('mutation ($username: String!, $password: String!) { login(login: $username, password: $password) { token refreshToken } }');
    expect(cfg.tokenPath).toBe('data.login.token');
    expect(cfg.refresh?.query).toBe('mutation ($refreshToken: String!) { refreshTokens(refreshToken: $refreshToken) { token refreshToken } }');
    expect(cfg.usernameLabel).toBe('Login');
  });

  it('classifies credential operations (hidden from agents) and leaves ordinary ones alone', () => {
    expect(tools.filter(isCredentialOperation).map((t) => t.name)).toEqual(['login', 'pin_login', 'refresh_tokens']);
    expect(isCredentialOperation(gql('impersonate', 'impersonate', { refreshToken: 'String!' }, ['token']))).toBe(true);
    expect(isCredentialOperation(gql('logout', 'logout', {}, ['ok'], []))).toBe(true);
    expect(isCredentialOperation(gql('set_secret', 'setSecret', { name: 'String!', secret: 'String!' }, ['ok']))).toBe(false);
  });

  it('finds nothing in an API without a sign-in call', () => {
    expect(detectLoginExchange([tools[3]!, tools[4]!])).toEqual([]);
  });
});
