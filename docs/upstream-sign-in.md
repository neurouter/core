# MCP authorization and per-user upstream sign-in

There are two steps between an MCP client and the API behind Neurouter:

1. **The MCP client authorizes with Neurouter** (OAuth 2.1, as the MCP spec describes). The client finds the authorization server through `/.well-known/oauth-protected-resource/mcp/...`, registers itself (dynamic client registration or a client ID metadata document), and sends the user through `/oauth/authorize`. The user signs in to Neurouter and approves on the consent page. API keys (`nrk_live_…`) skip this step.
2. **Neurouter calls the API with a credential.** The environment's upstream auth chooses which one:
   - **Service credential**: one credential for every caller (`bearer`, `header`, `query`, `basic`, `oauth_client_credentials`).
   - **The user's own account**: `oauth_passthrough` (broker mode), when the API runs an OAuth authorization server, or `login_exchange`, when it only has a login call.
   - **An MCP server's own sign-in**: `mcp_oauth`, when the upstream is itself an MCP server ([mcp-upstreams.md](mcp-upstreams.md)). Each user signs in with their own account (`mode: per_user`), or an admin connects one shared account (`mode: shared`).

With per-user auth, every call runs as the person behind the agent: the API's own permissions, audit trail and data scoping apply.

## `login_exchange`: APIs with a login call but no OAuth server

Many APIs sign users in with a call such as `login(login, password) → { token, refreshToken }`. With `login_exchange`:

- Each user signs in **once per environment** on Neurouter's sign-in page, `/oauth/upstream/{environmentId}/connect`. Neurouter posts the credentials to the API's login call, keeps the returned token (and refresh token) encrypted for that user and environment, and **never stores the password**.
- **Sign-in happens when the agent first needs it.** Approving an MCP client doesn't require the API sign-in; the consent page only offers it ("sign in now"). The first call that needs the user's account answers with a URL elicitation (`-32042`, MCP 2025-11-25) to clients that declare `elicitation.url`: the client shows the user the sign-in page, then retries. Other clients get `upstream_auth` with the sign-in link to pass on. The link names the user it is for (`?for=`), and the page refuses another account.
- **API keys act as their owner.** A key's calls use the upstream sign-in of the user who created the key.
- **Tokens are refreshed** with the API's refresh call before they expire: `expiresInPath`, or else a JWT's `exp`. They are also refreshed after the API rejects one (HTTP 401, or GraphQL `UNAUTHENTICATED`). When the refresh fails too, the agent gets `upstream_auth` with the sign-in link to give the user, never a request for a password.
- **Agents never see credential operations.** The compiler hides sign-in, sign-out, token refresh/revoke and SSO-exchange operations (diagnostic `credential_operation_hidden`). Ordinary calls that merely mention auth stay visible: `createUser(email, password)` (no token in the result), `authorizePayment`, `updateLoginSettings`, `createApiToken(name)`.

### Who can connect: customers or members

`access` decides who may connect to a `login_exchange` environment:

- **`customers`** (the console's default for new User sign-in environments): **anyone who can sign in to the API**, without a Neurouter account. This is how a SaaS offers one MCP endpoint to its own customers. When an MCP client authorizes, `/oauth/authorize` goes straight to the API's sign-in page (`/oauth/customer`), and signing in there is also the consent: the page names the client and where the browser returns. Each customer is identified by the JWT `sub` of the API's token, or by the name they typed when the token is not a JWT. A customer never gets a console session.
- **`members`** (the default when `access` is absent, so existing configurations keep their behavior): members of the organization, who sign in to Neurouter first and then to the API.

Customers appear on the environment's page in the console (`GET /api/environments/{id}/customers`). From there the organization can **sign a customer out** (end their MCP connections and forget their API sign-in; they can connect again) or **block** them (sign-in is refused until they are unblocked). When an environment stops being open to customers, their existing MCP tokens are refused.

When a customer's API sign-in expires or is revoked, the agent gets a link to `/oauth/customer/{environmentId}/connect`, where they sign in again. That page renews an existing customer's sign-in for the same MCP connection; it never creates a customer.

```yaml
auth:
  type: login_exchange
  access: customers
  login_exchange: { … }
```

### Configuration: detected, then stored

Most APIs need no hand-written configuration. Neurouter looks for the sign-in call in the API's compiled spec: a GraphQL mutation with a user-like and a password-like argument whose result has a token field, plus a refresh mutation that takes a refresh token. Names are matched by their words, so the common spellings are covered (`login`, `signIn`, `auth_login`, `authenticate…`, `tokenAuth`, `tokenCreate`, `generateCustomerToken`, `customerAccessTokenCreate`), as are arguments inside an input object (`login(input: { identifier, password })`) and tokens nested in the result (`{ customerAccessToken { accessToken } }`). A sign-in-named mutation with two required arguments, one of them secret-like (`signIn(clientId, clientSecret)`), also counts. Not detected: results that are unions (`... on LoginSuccess { token }`) and tokens returned as a cookie or response header; configure those under **Advanced**.

A refused sign-in shows the API's own message, whether the API sends it as a GraphQL error, an HTTP 400/401/403, or an error list inside the payload (`customerUserErrors`, `errors`). In the console, choose **User sign-in** on the environment and press **Use** next to the detected call. `GET /api/environments/{id}/login-detect` returns the same candidates.

The chosen configuration is **stored on the environment**. A later spec change can't silently change how users sign in; re-detect to review it. Under **Advanced** (or in `neurouter.yaml`) every field can be set by hand:

```yaml
environments:
  - slug: prod
    kind: prod
    baseUrl: https://api.example.com/graphql
    auth:
      type: login_exchange
      login_exchange:
        kind: graphql            # or json: POST { usernameField, passwordField }
        query: "mutation ($username: String!, $password: String!) { login(login: $username, password: $password) { token refreshToken } }"
        tokenPath: data.login.token
        refreshTokenPath: data.login.refreshToken
        # expiresInPath: data.login.expiresIn   # default: the token's JWT exp, when it is a JWT
        refresh:
          query: "mutation ($refreshToken: String!) { refreshTokens(refreshToken: $refreshToken) { token refreshToken } }"
          tokenPath: data.refreshTokens.token
          refreshTokenPath: data.refreshTokens.refreshToken
        # url: /auth/login        # default: the base URL; a path is resolved on the base URL's origin
        # headerName: authorization
        # prefix: "Bearer "
        usernameLabel: Email       # the label on the sign-in page
```

GraphQL documents receive `$username` and `$password` (login) and `$refreshToken` (refresh). JSON logins POST `{ "<usernameField>": …, "<passwordField>": … }` and read the same dot paths from the response.

### Security properties

- The password crosses Neurouter once, in a same-origin form post over HTTPS, and goes only to the configured login URL through the environment's outbound network policy. It is not stored, logged or audited. Audit records `upstream_login.connect` and `upstream_login.rejected` without credentials.
- The sign-in page has no scripts (`default-src 'none'`), requires the console session's CSRF token, and is rate-limited per user and environment (5 attempts per 5 minutes) and per IP.
- Tokens are sealed with the tenant's data key and bound to (environment, user). Users of another organization can't open another organization's sign-in page.
- An MCP client's Neurouter token is never sent to the API.

## `mcp_oauth`: MCP servers as upstreams

When the upstream is an MCP server ([mcp-upstreams.md](mcp-upstreams.md)) that signs users in with OAuth, Neurouter is an OAuth client of that server's authorization server:

- It discovers the authorization server from the MCP server (RFC 9728 protected resource metadata, then RFC 8414 or OpenID Connect discovery), registers (a pre-registered client, a client ID metadata document at `/oauth/client-metadata.json`, or dynamic client registration), and signs users in with PKCE `S256` and the RFC 8707 `resource` parameter.
- **The pages are the same as above.** A member signs in at `/oauth/upstream/{environmentId}/connect`, which sends them to the MCP server's authorization server; the browser comes back to `/oauth/upstream/callback`. A call that needs a sign-in answers with a URL elicitation (`-32042`) or `upstream_auth` with the link, as for `login_exchange`.
- The callback also checks the `iss` parameter (RFC 9207), and the issuer is pinned: if the MCP server later names another authorization server, sign-in stops until an admin accepts the change on the environment page.
- **Step-up.** When the MCP server answers `403 insufficient_scope`, the agent gets a link asking the user for the extra scopes (at most twice per user and environment per hour).
- **Shared mode.** An admin connects one account on the environment page (`POST /api/environments/{id}/shared-connection`); every call runs as that account. Only admins can connect or end it.
- **Who is connected.** The environment page lists connected members and their scopes (`GET /api/environments/{id}/upstream-connections`), and an admin can sign a member out.
- **API customers can't use `mcp_oauth`.** It is for members of the organization.
- The OAuth state of an MCP sign-in is kept in its own table (`upstream_mcp_states`), because an import signs in before the environment exists. The callback reads both state tables.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Allow on the consent page does nothing | Fixed: the consent page's CSP `form-action` now names the client's redirect target, because browsers apply it to the redirect after the form post |
| Agent says "Authentication required" and asks for a password | The environment's upstream auth is `none`, so the API sees no user. Configure `login_exchange` (or a service credential) |
| `upstream_auth` with a sign-in link | The user's upstream sign-in is missing, expired or was revoked. The user opens the link and signs in again |
| MCP upstream: "the authorization server changed" (409) | The MCP server names a different authorization server than the one pinned. An admin checks it and accepts it on the environment page; users sign in again |
| MCP upstream: "no registration method" | The authorization server offers neither client ID metadata documents nor dynamic registration. Register `<PUBLIC_URL>/oauth/upstream/callback` with it and set `registration: preregistered` with the client ID and secret |

## The MCP URL is also a setup page

Opened in a browser (a `GET` that accepts `text/html`, without a credential), an MCP URL answers with a public page: the service's name and description, the URL to copy, and how to add it to Claude Code, Claude, ChatGPT, Cursor, VS Code or any other MCP client. It also says how sign-in works for that environment (customers: their account at the API; members: their Neurouter account). So a SaaS shares one link with its customers. MCP clients (event streams, any request with a credential) get the usual OAuth challenge.

