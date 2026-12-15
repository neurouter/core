# Console sign-in

The console supports these sign-in methods, in any combination:

| Method | Enable with |
|---|---|
| Google | `AUTH_PROVIDERS` lists `google`, plus `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` |
| GitHub | `AUTH_PROVIDERS` lists `github`, plus `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` |
| Microsoft (Entra ID work/school and personal accounts) | `AUTH_PROVIDERS` lists `microsoft`, plus `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` and optionally `MICROSOFT_TENANT` |
| Any OpenID Connect provider | `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (and `oidc` in `AUTH_PROVIDERS` when that is set) |
| One-time console link | `NEUROUTER_LOCAL_LINK=true` (`npx neurouter console-link`) |

The login page shows one **Sign in with …** button per enabled provider.

## `AUTH_PROVIDERS`

A comma-separated list of `google`, `github`, `microsoft` and `oidc`. `oidc` is the provider configured by
`OIDC_*`.

- **Unset:** sign-in works exactly as in 0.5.1. The `OIDC_*` provider is enabled when it is configured, with
  the same routes and redirect URI.
- **Set:** only the listed providers are enabled. If the list leaves out `oidc`, the `OIDC_*` provider and its
  routes (`/api/auth/oidc/start`, `/api/auth/oidc/callback`) are turned off, even when `OIDC_*` is set.
- **Validation:** startup fails when a listed provider is missing its client id or secret.

Example:

```sh
PUBLIC_URL=https://console.example.com
AUTH_PROVIDERS=google,github,microsoft
GOOGLE_CLIENT_ID=…            GOOGLE_CLIENT_SECRET=…
GITHUB_CLIENT_ID=…            GITHUB_CLIENT_SECRET=…
MICROSOFT_CLIENT_ID=…         MICROSOFT_CLIENT_SECRET=…
MICROSOFT_TENANT=common       # common | organizations | consumers | <directory (tenant) id>
```

These settings apply to every provider:

| Variable | Effect |
|---|---|
| `OIDC_ALLOWED_EMAIL_DOMAINS` | Only these email domains may sign in. An email with a pending invite may sign in from any domain. |
| `OIDC_DEFAULT_ROLE` | Role of a first-time user. Admin through group claims (`OIDC_ADMIN_GROUPS`) only works with the `OIDC_*` provider. |
| `BOOTSTRAP_ADMIN_EMAIL` | Owner of the install. |

The client secrets are gateway-internal variables, so an `env:` secret reference can never read them.

### Generic OIDC provider (`OIDC_*`): `email_verified`

Since 0.5.2, an ID token or userinfo response **without** an `email_verified` claim counts as unverified, and the
sign-in is refused with `email_not_verified`. Before 0.5.2, a missing claim counted as verified. Some identity
providers let users put any address in `email`; Microsoft's multi-tenant endpoint is one example.

If your IdP never sends `email_verified` and only issues addresses its admins control (for example a
single-tenant enterprise IdP), set `OIDC_ASSUME_EMAIL_VERIFIED=true`. It applies only to the `OIDC_*` provider,
and an explicit `email_verified: false` is always refused. Don't set it for an issuer that serves many tenants
or lets users choose their email.

## Routes and callback URLs

| Provider | Start | Callback (register this redirect URI) |
|---|---|---|
| Google | `GET /auth/login/google` | `<PUBLIC_URL>/auth/callback/google` |
| GitHub | `GET /auth/login/github` | `<PUBLIC_URL>/auth/callback/github` |
| Microsoft | `GET /auth/login/microsoft` | `<PUBLIC_URL>/auth/callback/microsoft` |
| OIDC (console button, 0.5.1 routes) | `GET /api/auth/oidc/start` | `<PUBLIC_URL>/api/auth/oidc/callback` |
| OIDC (generic route) | `GET /auth/login/oidc` | `<PUBLIC_URL>/auth/callback/oidc` |

- **`returnTo`:** each start route accepts `?returnTo=/path`, a same-origin path. After sign-in the browser goes
  there.
- **Errors:** a failed sign-in lands on `/auth/login?error=<code>`. The codes are `access_denied`,
  `email_not_verified`, `domain_not_allowed`, `disabled` and `idp_error`.
- **`PUBLIC_URL`:** it must be the URL users open the console at. It is the base of every redirect URI.

## Google

1. Open Google Cloud console → **Google Auth Platform** (APIs & Services → Credentials) → **Create client** →
   **Web application**.
2. Under **Authorized redirect URIs**, add `<PUBLIC_URL>/auth/callback/google`.
3. Scopes: `openid`, `email` and `profile`. These are non-sensitive scopes and need no verification.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

The ID token is verified against Google's keys, with issuer `https://accounts.google.com`, audience = the
client id, and the nonce. Only an email with `email_verified: true` is accepted. The account is identified by
Google's `sub`. That is the same identity the `OIDC_*` provider records when `OIDC_ISSUER` is Google, so
switching from one to the other keeps the same users.

## GitHub

1. Go to GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**. Use an OAuth App, not a
   GitHub App.
2. Set **Authorization callback URL** to `<PUBLIC_URL>/auth/callback/github`.
3. Generate a client secret, then set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

GitHub uses OAuth 2.0 and has no ID token, so the flow uses state and PKCE (S256) but no nonce. The scopes are
`read:user` and `user:email`.
- **Identity:** the account is identified by its numeric GitHub user id.
- **Email:** the email is the account's **primary** address from `GET /user/emails`, and only when it is
  **verified**. The public profile email is never used. A primary address that isn't verified is refused, even
  when another address is verified.

## Microsoft

1. Open the Microsoft Entra admin center → **App registrations → New registration**.
   - **Supported account types** must match `MICROSOFT_TENANT`. For `common`, choose accounts in any
     organizational directory plus personal Microsoft accounts. For `organizations`, choose organizational
     directories only. For a single tenant, choose this directory only and set `MICROSOFT_TENANT` to its
     Directory (tenant) ID.
   - **Redirect URI:** platform **Web**, `<PUBLIC_URL>/auth/callback/microsoft`.
2. Under **Certificates & secrets**, create a client secret. Set `MICROSOFT_CLIENT_ID` (the Application
   (client) ID) and `MICROSOFT_CLIENT_SECRET`.
3. **Required:** under **Token configuration**, add the optional claims **`email`** and **`xms_edov`** to the
   **ID** token. Alternatively, add them in the manifest:

   ```json
   "optionalClaims": {
     "idToken": [
       { "name": "email", "essential": false },
       { "name": "xms_edov", "essential": false }
     ]
   }
   ```

**Why `xms_edov`.** Microsoft's `email` claim is not verified. Its own docs say the value "isn't guaranteed to
be correct, and is mutable over time". In a tenant they control, an attacker can set any email on a user
account. Accepting that claim lets someone sign in as another person (the "nOAuth" account-takeover class).

The `xms_edov` optional claim ("email domain owner verified") is true only when the email belongs to the user's
tenant and the tenant admin has verified that domain. It can also be true for personal Microsoft accounts and a
few other verified sources. See the
[optional claims reference](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference).

Neurouter uses the `email` claim only when `xms_edov` is `true`. Otherwise the sign-in is refused with
`email_not_verified`:
- The user is never linked to an existing account by email.
- `preferred_username` and `upn` are never used in place of the email.

**Other checks.**
- **Issuer:** with `common`, `organizations` or `consumers`, the issuer differs for each tenant. The ID token's
  `iss` must equal `https://login.microsoftonline.com/{tid}/v2.0` for the token's own `tid` claim, so it is
  validated, not skipped.
- **`MICROSOFT_TENANT`:**
  - a tenant id: `tid` must equal it.
  - `consumers`: only personal accounts.
  - `organizations`: no personal accounts.
- **Token:** the signature (Microsoft's published keys), audience, expiry and nonce are checked.
- **Identity:** the account is identified by `{tid}:{oid}`, the immutable object id within its tenant, not the
  per-app `sub` and not the email.

## Groups and claims for policies

Each sign-in also keeps the groups and allow-listed claims of its verified ID token, which policies can name. The
`OIDC_*` provider and Microsoft yield groups by default; Google and GitHub yield none. See
[groups-and-claims.md](groups-and-claims.md).

## How users are matched

1. **Identity:** a sign-in is first matched by the provider identity (provider + subject, in `user_identities`).
   A returning user maps to the same account even when their email changed at the provider.
2. **Verified email:** a new identity is linked to an existing user with the same email, and that email is
   always provider-verified. Linking across providers therefore happens only through a verified email.
3. **New user:** anyone else becomes a new user. On a single-organization install they join it with
   `OIDC_DEFAULT_ROLE`.

## Security properties

- **State:** a random state is stored server-side (hashed) for 10 minutes and is **single use**. A replayed
  callback is refused.
- **Browser binding:** the state is bound to the browser that started the sign-in by a short-lived `HttpOnly`,
  `SameSite=Lax` cookie (`__Host-neurouter_login` over https). A callback URL opened in another browser is
  refused.
- **PKCE:** S256 for every provider. The code verifier is encrypted at rest with the instance key.
- **Nonce:** checked in the ID token (Google, Microsoft, OIDC).
- **Provider binding:** a state started for one provider is refused on another provider's callback.

## Hosting: users without an organization

A host that embeds the server (`startServer({ extensions })`) can decide what happens when a signed-in user
belongs to no organization, for example a first-time user on a multi-organization deployment:

```ts
extensions: {
  auth: {
    // after the session is created; return a same-origin path to redirect to, or null to continue to returnTo
    onNoMembership: async ({ userId, email, name, provider, returnTo }, req) => '/signup',
  },
}
```

- **Return value:** an unsafe path, such as `//other.host`, is ignored.
- **Errors:** a thrown error is logged and the sign-in continues.
- **Feature flag:** `EXTENSION_FEATURES` includes `auth.noMembership`.
- **Without the hook:** the console shows "You are not a member of any organization".
- **Sign-up link:** with `NEUROUTER_SIGNUP_URL` (a same-origin path such as `/signup`, or an http(s) URL), that
  page also offers "Create a workspace". This covers sign-ins that don't run the hook, such as one-time links.

## Hosting: public name and plans

- **`NEUROUTER_PUBLIC_NAME`:** the name on signed-out pages (the sign-in page and `/api/auth/config` `orgName`).
  Unset, they show the organization's name (`ORG_NAME` or the Settings name). On a multi-organization
  deployment, set it to the product name so visitors don't see one organization's name.
- **`extensions.entitlements(tenant)`:** what an organization's plan includes. Every field is optional:

  ```ts
  extensions: {
    entitlements: async (tenant) => ({
      plan: 'Free',
      codeMode: false,                              // run_script is not listed; the console shows code mode as unavailable
      limits: { server: { used: 1, limit: 1 } },    // the import wizard says so before step 1
      upgradeUrl: 'https://example.com/pricing',    // shown with plan-limit messages
    }),
  }
  ```

  - `codeMode: false` hides `run_script` from `tools/list`, withholds the OAuth code scope, unticks the code
    scope for new API keys and shows code mode as unavailable in Settings and on the Connect page. Keep it
    consistent with the `script_start` quota op.
  - `GET /api/me/entitlements` returns the result to the console. Limits above 10⁹ count as unlimited.
  - A thrown error makes code mode unavailable and reports no limits.
  - **Feature flag:** `EXTENSION_FEATURES` includes `entitlements`.
  - **Without the hook:** everything is available and nothing is limited.
- **Plan-limit errors:** a create refused by the `create` quota op answers 403 with `reason: plan_limit` (and the
  denial's `upgradeUrl`). The console shows "Plan limit reached", with an Upgrade action when there is a URL.

## Helm

```yaml
auth:
  providers: "google,github,microsoft"
  googleClientId: "…"
  githubClientId: "…"
  microsoftClientId: "…"
  microsoftTenant: common
  existingSecret: neurouter-auth   # keys GOOGLE_CLIENT_SECRET, GITHUB_CLIENT_SECRET, MICROSOFT_CLIENT_SECRET
```
