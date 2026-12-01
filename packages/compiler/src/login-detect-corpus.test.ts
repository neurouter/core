import { buildSchema, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import { detectLoginExchange } from '@neurouter/shared';
import { compileText } from './test/fixtures.js';

/**
 * Sign-in detection over schemas shaped like the sign-in parts of widely used GraphQL APIs and frameworks
 * (abridged from their public documentation; only the auth-related types are kept, plus ordinary
 * mutations that must not be mistaken for sign-in). Every generated query is validated against the schema.
 */
const Q = 'type Query { me: User } type User { id: ID! email: String }';

interface Case {
  name: string;
  sdl: string;
  /** Expected detection (null: a known gap). */
  login: string | null;
  refresh?: string | null;
  tokenPath?: string;
  hidden: string[];
  visible: string[];
}

const CASES: Case[] = [
  {
    name: 'flat login + refresh (login/password)',
    sdl: `${Q} type Mutation { login(login: String!, password: String!): Auth refreshTokens(refreshToken: String!, scopes: [String!]): Auth pinLogin(phone: String!, pincode: String!, pinhash: String!): Auth createUser(email: String!, password: String!): User }
      type Auth { token: String! refreshToken: String! user: User }`,
    login: 'login',
    refresh: 'refresh_tokens',
    tokenPath: 'data.login.token',
    hidden: ['login', 'refresh_tokens', 'pin_login'],
    visible: ['create_user'],
  },
  {
    name: 'django-graphql-jwt style (tokenAuth / refreshToken / revokeToken)',
    sdl: `${Q} type Mutation { tokenAuth(username: String!, password: String!): ObtainJSONWebToken refreshToken(refreshToken: String): Refresh revokeToken(refreshToken: String!): Revoke verifyToken(token: String): Verify }
      type ObtainJSONWebToken { token: String! refreshToken: String! refreshExpiresIn: Int! } type Refresh { token: String! refreshToken: String! } type Revoke { revoked: Int! } type Verify { payload: String }`,
    login: 'token_auth',
    refresh: 'refresh_token',
    tokenPath: 'data.tokenAuth.token',
    hidden: ['token_auth', 'refresh_token', 'revoke_token'],
    visible: [],
  },
  {
    name: 'Saleor style (tokenCreate / tokenRefresh, errors in the payload)',
    sdl: `${Q} type Mutation { tokenCreate(email: String!, password: String!): CreateToken tokenRefresh(csrfToken: String, refreshToken: String): RefreshToken accountUpdate(input: AccountInput!): User }
      input AccountInput { firstName: String }
      type CreateToken { token: String refreshToken: String csrfToken: String errors: [AccountError!]! } type RefreshToken { token: String errors: [AccountError!]! } type AccountError { field: String message: String code: String! }`,
    login: 'token_create',
    refresh: 'token_refresh',
    tokenPath: 'data.tokenCreate.token',
    hidden: ['token_create', 'token_refresh'],
    visible: ['account_update'],
  },
  {
    name: 'Magento style (generateCustomerToken)',
    sdl: `${Q} type Mutation { generateCustomerToken(email: String!, password: String!): CustomerToken revokeCustomerToken: RevokeCustomerTokenOutput addProductsToCart(cartId: String!, sku: String!): User }
      type CustomerToken { token: String } type RevokeCustomerTokenOutput { result: Boolean! }`,
    login: 'generate_customer_token',
    refresh: null,
    tokenPath: 'data.generateCustomerToken.token',
    hidden: ['generate_customer_token', 'revoke_customer_token'],
    visible: ['add_products_to_cart'],
  },
  {
    name: 'Shopify Storefront style (input object, nested token)',
    sdl: `${Q} scalar DateTime type Mutation { customerAccessTokenCreate(input: CustomerAccessTokenCreateInput!): CustomerAccessTokenCreatePayload cartCreate(input: CartInput): User }
      input CustomerAccessTokenCreateInput { email: String! password: String! } input CartInput { note: String }
      type CustomerAccessTokenCreatePayload { customerAccessToken: CustomerAccessToken customerUserErrors: [CustomerUserError!]! }
      type CustomerAccessToken { accessToken: String! expiresAt: DateTime! } type CustomerUserError { code: String field: [String!] message: String! }`,
    login: 'customer_access_token_create',
    refresh: null,
    tokenPath: 'data.customerAccessTokenCreate.customerAccessToken.accessToken',
    hidden: ['customer_access_token_create'],
    visible: ['cart_create'],
  },
  {
    name: 'Strapi style (login(input: {identifier, password}) { jwt })',
    sdl: `${Q} type Mutation { login(input: UsersPermissionsLoginInput!): UsersPermissionsLoginPayload! register(input: UsersPermissionsRegisterInput!): UsersPermissionsLoginPayload! updateArticle(id: ID!, title: String): User }
      input UsersPermissionsLoginInput { identifier: String! password: String! provider: String! = "local" } input UsersPermissionsRegisterInput { username: String! email: String! password: String! }
      type UsersPermissionsLoginPayload { jwt: String user: User! }`,
    login: 'login',
    refresh: null,
    tokenPath: 'data.login.jwt',
    hidden: ['login', 'register'],
    visible: ['update_article'],
  },
  {
    name: 'WPGraphQL JWT style (input objects, refreshJwtAuthToken)',
    sdl: `${Q} type Mutation { login(input: LoginInput!): LoginPayload refreshJwtAuthToken(input: RefreshJwtAuthTokenInput!): RefreshJwtAuthTokenPayload createPost(input: PostInput!): User }
      input LoginInput { clientMutationId: String username: String! password: String! } input RefreshJwtAuthTokenInput { clientMutationId: String jwtRefreshToken: String! } input PostInput { title: String }
      type LoginPayload { authToken: String refreshToken: String user: User } type RefreshJwtAuthTokenPayload { authToken: String }`,
    login: 'login',
    refresh: 'refresh_jwt_auth_token',
    tokenPath: 'data.login.authToken',
    hidden: ['login', 'refresh_jwt_auth_token'],
    visible: ['create_post'],
  },
  {
    name: 'Directus style (auth_login / auth_refresh / auth_logout)',
    sdl: `${Q} enum auth_mode { json cookie session } type Mutation { auth_login(email: String!, password: String!, mode: auth_mode, otp: String): auth_tokens auth_refresh(refresh_token: String, mode: auth_mode): auth_tokens auth_logout(refresh_token: String): Boolean create_items(title: String): User }
      type auth_tokens { access_token: String expires: Int refresh_token: String }`,
    login: 'auth_login',
    refresh: 'auth_refresh',
    tokenPath: 'data.auth_login.access_token',
    hidden: ['auth_login', 'auth_refresh', 'auth_logout'],
    visible: ['create_items'],
  },
  {
    name: 'signIn with unusual argument names (clientId / clientSecret)',
    sdl: `${Q} type Mutation { signIn(clientId: String!, clientSecret: String!): Session } type Session { sessionToken: String! }`,
    login: 'sign_in',
    refresh: null,
    tokenPath: 'data.signIn.sessionToken',
    hidden: ['sign_in'],
    visible: [],
  },
  {
    name: 'Keystone style (union result): known gap',
    sdl: `${Q} type Mutation { authenticateUserWithPassword(email: String!, password: String!): UserAuthenticationWithPasswordResult endSession: Boolean! }
      union UserAuthenticationWithPasswordResult = UserAuthenticationWithPasswordSuccess | UserAuthenticationWithPasswordFailure
      type UserAuthenticationWithPasswordSuccess { sessionToken: String! item: User! } type UserAuthenticationWithPasswordFailure { message: String! }`,
    login: null,
    hidden: ['authenticate_user_with_password'],
    visible: [],
  },
  {
    name: 'Vendure style (token in a response header, union result): known gap',
    sdl: `${Q} type Mutation { login(username: String!, password: String!, rememberMe: Boolean): NativeAuthenticationResult! logout: Success! }
      union NativeAuthenticationResult = CurrentUser | InvalidCredentialsError type CurrentUser { id: ID! identifier: String! } type InvalidCredentialsError { message: String! } type Success { success: Boolean! }`,
    login: null,
    hidden: ['login', 'logout'],
    visible: [],
  },
  {
    name: 'no sign-in: admin API with auth-sounding mutations',
    sdl: `${Q} type Mutation { createUser(email: String!, password: String!): User authorizePayment(orderId: ID!): Payment updateLoginSettings(maxAttempts: Int!): Boolean createApiToken(name: String!): ApiToken setSecret(name: String!, secret: String!): Boolean }
      type Payment { id: ID! status: String } type ApiToken { id: ID! token: String! }`,
    login: null,
    hidden: [],
    visible: ['create_user', 'authorize_payment', 'update_login_settings', 'create_api_token', 'set_secret'],
  },
];

describe('sign-in detection corpus', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      const r = await compileText(c.sdl);
      expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
      const schema = buildSchema(c.sdl);
      const [best] = detectLoginExchange(r.tools);
      if (c.login === null) {
        expect(best).toBeUndefined();
      } else {
        expect(best?.loginTool).toBe(c.login);
        expect(best?.refreshTool ?? null).toBe(c.refresh ?? null);
        expect(best?.config.tokenPath).toBe(c.tokenPath);
        expect(validate(schema, parse(best!.config.query!)).map((e) => e.message)).toEqual([]);
        if (best?.config.refresh) expect(validate(schema, parse(best.config.refresh.query!)).map((e) => e.message)).toEqual([]);
      }
      const hidden = r.tools.filter((t) => t.hidden).map((t) => t.name);
      for (const h of c.hidden) expect(hidden, `${h} hidden`).toContain(h);
      for (const v of c.visible) expect(hidden, `${v} visible`).not.toContain(v);
    });
  }
});
