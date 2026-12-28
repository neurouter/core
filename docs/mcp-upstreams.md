# MCP servers as upstreams

Neurouter can sit in front of an existing remote MCP server, the same way it sits in front of an OpenAPI or GraphQL
API. Agents connect to Neurouter's `/mcp/{server}/{env}`. Every call to an upstream tool then goes through the
pipeline like any other tool call:

- scopes and the read-only default
- policies (shorthand and Cedar)
- write switches, production confirmation and approvals
- search, code mode, rate limits, the audit log and traces

The upstream server keeps its own business logic. Neurouter adds the controls.

The feature is **off by default**. Turn it on with `NEUROUTER_MCP_UPSTREAMS=on` (Helm `mcpUpstreams.enabled: true`).
While it is off, the endpoints below answer `422 feature_disabled`, and `neurouter.yaml` entries with `mcp:` are
reported as errors.

**stdio servers are not supported.** A hosted gateway can't safely start processes on behalf of its tenants. Run a
local server behind a remote transport (streamable HTTP) if you need one.

## Setup

### Console

1. **Servers → New → MCP server**. Enter the server's URL, for example `https://mcp.example.com/mcp`.
   - If the server needs a key, add a header such as `Authorization: Bearer …`. It is used for this listing only and
     is never stored.
   - If the server signs in with OAuth, the import shows a **Sign in and list the tools** link. After the sign-in,
     the preview lists the tools.
2. Neurouter lists every tool (`tools/list`), compiles them into tools, lints them, and shows a preview.
3. Create the server. Its first environment points at the MCP URL. Set the environment's credential on the
   **Environments** tab (see [Authentication](#authentication)).

The server's **Spec** tab shows an **MCP upstream** card:

- the protocol version and transport the server speaks
- the last and next tool sync, and **Sync now**
- per environment: changes waiting for review (**Accept for …**) and blocked tools
- the server's instructions, for reading only (they are never passed to agents)

### API

```http
POST /api/servers
{ "slug": "tracker", "name": "Tracker", "source": { "mcp": { "url": "https://mcp.example.com/mcp" } } }
```

Or preview first: `POST /api/spec-previews` with
`{ "source": { "mcpUrl": "https://mcp.example.com/mcp", "headers": [{ "name": "Authorization", "value": "Bearer …" }] } }`.
A preview of an OAuth server fails with `mcp.auth.authorizeUrl`. Open that URL to sign in, then post again with
`signedInPreviewId`.

| Endpoint | What it does |
|---|---|
| `POST /api/servers/:id/sync` | Take a tool snapshot now (one per minute per server; a job). |
| `GET /api/servers/:id/upstream` | Protocol, last sync, drift, blocked tools and pending reviews per environment. |
| `PATCH /api/servers/:id/upstream` | Sync interval, auto-accept, annotation trust (`trust`: admins only), source environment. |
| `POST /api/servers/:id/upstream/accept` | Accept a reviewed build for some environments (audited `server.upstream_accept`). |
| `GET /api/environments/:id/upstream-auth` | OAuth discovery: resource, issuer, registration methods, PKCE. |
| `POST /api/environments/:id/upstream-auth/refresh` | Run discovery again. |
| `POST /api/environments/:id/upstream-auth/accept-issuer` | Accept a changed authorization server. Users sign in again. |
| `POST`/`DELETE /api/environments/:id/shared-connection` | Connect or end the shared account (admins). |
| `GET /api/environments/:id/upstream-connections` | Who is connected, with their scopes. |
| `DELETE /api/environments/:id/upstream-connections/:userId` | Sign a member out of the upstream. |

### neurouter.yaml

A server has exactly one of `spec:` and `mcp:`:

```yaml
servers:
  - slug: tracker
    name: Issue tracker
    mcp:
      url: https://mcp.example.com/mcp
      transport: auto              # auto | streamable_http | sse (the deprecated HTTP+SSE transport)
      sync: { interval: 6h, accept: additive }   # interval 15m..daily or never; accept none | additive | all
      annotationTrust: verify      # verify | trust | ignore
      sourceEnvironment: prod      # whose credential lists the tools (default: the first non-mock environment)
    environments:
      - slug: prod
        kind: prod
        baseUrl: https://mcp.example.com/mcp
        auth:
          type: mcp_oauth
          mcp_oauth: { mode: per_user }          # or shared
```

When a server is first loaded from the file, Neurouter lists its tools without a credential. For a server that
needs one, create it in the console or through the API and export the configuration
(`GET /api/config/export`). After that, the sync job takes new snapshots with the source environment's credential.

### CLI

```sh
neurouter mcp inspect https://mcp.example.com/mcp            # protocol version, transport, server info
neurouter mcp snapshot https://mcp.example.com/mcp --out tools.mcp.json
neurouter compile --mcp-url https://mcp.example.com/mcp --header "Authorization: Bearer env:TRACKER_TOKEN"
neurouter compile --spec tools.mcp.json --out tools.json     # a saved snapshot compiles like a spec
```

`--header` values may be `env:NAME`, read from the environment. The CLI does not do OAuth sign-in.

## Protocol versions and transports

Neurouter speaks every current MCP version as a client. It was written against the specification pages of each
version:

| Version | Transport | How Neurouter talks to it |
|---|---|---|
| 2026-07-28 | streamable HTTP | Stateless POSTs with `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, and the protocol version, client capabilities and client info in `_meta`. `server/discover` finds it. |
| 2025-11-25, 2025-06-18, 2025-03-26 | streamable HTTP | `initialize` and `notifications/initialized`, then requests in the `Mcp-Session-Id` session. `MCP-Protocol-Version` is sent on later requests, except to 2025-03-26 servers. |
| 2024-11-05 | HTTP+SSE (deprecated) | GET opens the event stream; its `endpoint` event names the POST URL; replies arrive on the stream. Neurouter opens one stream per operation, so no replica holds a connection. |

Neurouter tries `server/discover` first. If the server answers like a 2025 server, it falls back to `initialize`.
If the POST itself is refused (for example 405), it tries the HTTP+SSE transport. The result is cached for 6 hours
per environment (in memory and in `environments.upstream_state`). A server that changes version is detected on the
next call (`-32022` or a fallback status) and probed again; the call is retried once, since nothing ran.

### Sessions (2025 versions)

- A session is kept per **user (or shared credential), endpoint URL and conversation** (Neurouter task or
  session), in the database, so any replica can use it. A forwarded token without a user gets sessions of its own.
- The session id is sealed with the organization's key. Its associated data binds it to the environment, the
  credential owner and the conversation, so a row copied elsewhere can't be opened.
- Idle sessions end after 30 minutes. Neurouter sends a best-effort `DELETE` (without a credential) when a session
  expires, and when a snapshot finishes. When a user signs out or is signed out, their stored sessions are dropped.
- When the server answers **404** for a session it ended, Neurouter starts a new one and sends the request **once
  more**. The 404 means the server did not process it, so a write still runs at most once.

### Timeouts, progress and cancelling

- Each call has the environment's upstream timeout. Progress notifications extend it, up to 10 minutes.
- When a 2025-11-25 server closes a response stream before the response (SSE polling), Neurouter resumes it with a
  `GET` that carries `Last-Event-ID`, after the server's `retry` delay (at most 30 seconds, 10 reconnects, within
  the call's timeout). The request is never sent again. 2026-07-28 streams are not resumed, as that version asks.
- When an agent cancels, Neurouter closes the response stream (2026-07-28) or sends `notifications/cancelled`
  (2025 versions).
- Responses are capped at the environment's `maxResponseBytes`, 4 MiB per event and 10,000 events per stream.

## Authentication

The environment's `auth` decides which credential reaches the upstream. Neurouter's own inbound token is **never**
forwarded, except in the one opt-in case below.

| `auth.type` | What the upstream gets | Notes |
|---|---|---|
| `none` | Nothing | Public servers. |
| `bearer`, `header`, `basic` | One service credential (a secret reference) | Same as OpenAPI environments. |
| `query` | A query parameter on the request URL | Discouraged: proxies log URLs. Neurouter keeps it out of stored state and snapshots. |
| `oauth_client_credentials` | A service token | `tokenUrl` can be left out: Neurouter discovers the token endpoint from the server's metadata and sends `resource` (RFC 8707). |
| `mcp_oauth`, `mode: per_user` | Each user's own token | Users sign in once per environment, on the existing upstream sign-in pages. |
| `mcp_oauth`, `mode: shared` | One account an admin connects | Everybody's calls run as that account. Only admins connect or end it. |
| `mcp_oauth`, `forwardInboundToken: true` | The caller's own token | Off by default. Only a token from an external issuer whose audience names the upstream (`upstreamAudience`, default the upstream's resource URI). Otherwise the user's own sign-in is used. |

### `mcp_oauth`

Neurouter is an OAuth client of the MCP server's authorization server, as the MCP authorization specification
describes:

- **Discovery.** Neurouter reads the server's `401` challenge, then the protected resource metadata (RFC 9728), then
  the authorization server metadata (RFC 8414, or OpenID Connect discovery). The resource in the metadata must name
  the MCP URL. The authorization server must support PKCE `S256`.
  - Its authorization, token and registration endpoints must be https. An environment that allows http accepts
    plain-http endpoints only if it is not `prod`.
  - Its issuer is **pinned** at the first discovery. If the server later names another authorization server, sign-in
    stops (409) until an admin accepts the change. Accepting re-registers and drops every existing grant.
- **Registration**, in this order with `registration: auto`:
  1. a pre-registered client (`clientId`, `clientSecret`) when one is set;
  2. a client ID metadata document, when the authorization server supports them. Neurouter publishes one per
     deployment at `/oauth/client-metadata.json`; this needs an https `PUBLIC_URL`;
  3. dynamic client registration (RFC 7591), as a public `web` client (`application_type: web`).

  If none applies, the error names the redirect URI to register: `<PUBLIC_URL>/oauth/upstream/callback`.
- **Sign-in**: the authorization code grant with PKCE `S256` and the `resource` parameter. The callback checks
  `state` (single use, bound to the user, 10 minutes) and the `iss` parameter (RFC 9207: compared when present;
  refused when the server advertises it but leaves it out).
- **Tokens** are sealed per user and environment and are sent only to the resource they were issued for: when an
  environment's URL moves to another server, its users sign in again (and discovery runs again). They are refreshed before they expire (with `resource`) and after the
  upstream refuses one (401). A refresh refused with `invalid_grant` marks the grant failed, and the user signs in
  again.
- **Step-up**: a `403` with `insufficient_scope` gives the agent a link that asks the user for the extra scopes
  (the union of what they granted and what the server asked for). Neurouter offers it at most twice per user and
  environment per hour.
- **API customers** (people who sign in with an API's own login) can't sign in to an MCP upstream.

Users sign in through the same pages as other per-user upstreams ([upstream-sign-in.md](upstream-sign-in.md)).
Clients that support URL elicitation open the page themselves.

## What passes through

- **Tools only.** `tools/list` becomes Neurouter tools; `tools/call` runs them. The server's resources, prompts,
  completions and subscriptions are not passed through.
- **Names.** Upstream names that are not valid tool names are rewritten: snake_case, at most 64 characters (a
  longer name keeps 57 and gets a short hash). Collisions get a suffix, with the lint finding `name_collision`. The upstream name is kept on the binding and sent to the upstream unchanged.
- **Schemas.** `inputSchema` is kept. A tool whose input schema Neurouter can't serve safely is hidden, with a lint
  finding. That covers a non-object schema, an unsupported JSON Schema dialect, a remote `$ref`, nesting deeper than
  64 levels, and an invalid `x-mcp-header`. `outputSchema` is kept and drives the mock.
- **`x-mcp-header`** parameters (2026-07-28) are sent as `Mcp-Param-*` headers, base64-encoded when needed.
- **Results.** `structuredContent` when present. Otherwise a single JSON text block is parsed, and other text
  becomes `{ text }`. Image, audio and resource blocks are passed through (1 MiB each, within the response cap) and
  listed as attachments. Results are marked untrusted, like every upstream result.
- **Server instructions are not passed to agents.** They are shown in the console only.
- **Upstream elicitation is an error in v1.** A 2026-07-28 `input_required` result becomes `upstream_input_required`.
  A 2025-era `elicitation/create` request is declined.
- **The mock.** Mock environments answer from the tool's `outputSchema` (a schema mock). Tools without one answer a
  short text.

### Errors

The audit log and traces record the catalog code. Agents get the contract code and its retry advice.

| Upstream | Catalog code | Agent sees (`code`, `retry`) |
|---|---|---|
| `isError: true` | `upstream_tool_error` | `upstream_error`, `after_fix`, with the server's message |
| `-32602` for an unknown tool, HTTP 404 | `upstream_not_found` | `not_found`, `after_fix`; Neurouter syncs the tools soon |
| `-32602` otherwise, HTTP 400/422 | `upstream_validation` | `upstream_rejected`, `after_fix` |
| HTTP 401 (after one refresh) | `upstream_auth_required` with the sign-in link (per-user), else `upstream_auth` | `upstream_auth` |
| HTTP 403 `insufficient_scope` | `upstream_auth_required` with the step-up link (per-user), else `upstream_auth` | `upstream_auth` |
| HTTP 429, or 503 with `Retry-After` | `upstream_rate_limited` | `rate_limited`, `after_wait` |
| `-32020` (header mismatch) | `upstream_error` | `upstream_error`; Neurouter syncs the tools soon |
| `input_required` | `upstream_input_required` | `unavailable`, `no` |
| A tool blocked by drift | `upstream_changed` (not sent) | `unavailable`, `no` |
| Timeout, too large, unreachable | `timeout`, `response_too_large`, `upstream_error` | `timeout`, `too_large`, `upstream_error` |

## Risk, review and drift

The upstream's annotations (`readOnlyHint`, `destructiveHint`, …) are hints from a server Neurouter does not
control. `annotationTrust` decides what they count for:

- **`verify`** (default): a tool is read-only only when the server says so **and** neither its name nor the first
  sentence of its description names a write. When in doubt, it's a write:
  - a destructive verb anywhere makes it a write (`get_and_delete_issue`, "Fetches an issue and then removes it");
  - a write verb after a joining word is a second action (`get_and_update_issue`, "Lists issues and sends a summary");
  - a write verb right after a leading read verb is its object and stays a read (`get_order`, "List messages").

  A tool without annotations is a write. Disagreements get the lint finding `risk_disagrees`.
- **`trust`**: the annotations are taken as they are. Only admins can choose it (audited `server.annotation_trust`).
- **`ignore`**: every tool is a destructive write.

**Servers that publish no annotations.** Their tools are destructive writes (the MCP defaults), so every call needs a
confirmation, until an overlay marks the read tools read-only. The selector is `mcp:<upstream tool name>` and the
fields are `risk.readOnly` and `risk.destructive` (setting `readOnly` also sets `write` to its opposite):

```yaml
overlay: 1
tools:
  "mcp:read_wiki_structure":
    risk: { readOnly: true, destructive: false }
```

### Sync

Neurouter takes a new snapshot every 6 hours by default (the job checks every 10 minutes), on **Sync now** (once a
minute per server), and soon after a call finds an unknown tool or a header mismatch (at most every 5 minutes).
For per-user upstreams (each member signs in), a sync that nobody started (scheduled or call-triggered) uses the
sign-in of the member who last ran **Sync now**, while they are still a member. Until someone has, the upstream card
shows the sync error. The snapshot taken when the server is imported (console, API or `neurouter.yaml`) counts as
its first sync.

**Changes made only on the server are seen at the next sync.** Until then, calls reach the tools as the server now
runs them, judged by the last snapshot. **Sync now** and `sync.interval` (default `6h`) are the controls. Each snapshot is a spec revision with its hash, so builds, pins, overlays
and diffs work as for any spec. Changes are classified:

| Class | Examples | dev / qa (following the latest build) | prod |
|---|---|---|---|
| additive | a new tool, a new optional argument | follow with `accept: additive` (default) or `all` | held for review |
| neutral | an output schema added or removed, other metadata | follow unless `accept: none` | held for review |
| needs review | description changed, required argument added or removed, argument removed or retyped, tool removed, risk raised, `x-mcp-header` changed | follow only with `accept: all` | held for review |
| needs a person | risk lowered, text flagged as instructions | never follow by themselves | held for review |

Production never follows a new build by itself. A held build is shown on the upstream card and accepted per
environment.

**Drift that raises risk is blocked at call time.** If the latest snapshot makes a tool riskier than in an
environment's pinned build (for example `readOnlyHint` dropped), calls to that tool on that environment are refused
with `upstream_changed` until someone accepts the new build.

## Policies

Cedar sees MCP tools like other tools (`resource.name`, `resource.write`, `resource.destructive`, `resource.tags`).
MCP tools also carry `resource.operation == "tools/call"`, `resource.upstream_tool` (the upstream's own name) and,
when the server gave them, `resource.upstream_read_only_hint` and `resource.upstream_destructive_hint` (guard
with `has`). See [policies.md](policies.md#entity-reference).

## Security notes

- **Network.** Every upstream request goes through the outbound network policy: no private, link-local or metadata
  addresses unless the deployment allows them, DNS pinned per connection, https only unless the environment allows
  http. Redirects are followed only to the same origin (307 and 308), and a 2024-11-05 `endpoint` event must name
  the same origin. A credential never reaches another host.
- **Tool metadata is untrusted.** Names, descriptions and schema strings are cleaned at compile time: invisible and
  format Unicode, the tag block, bidi controls, ANSI escapes and HTML comments are removed; descriptions are capped
  at 2,000 characters. Text that reads like instructions to the model gets the lint finding
  `description_suspicious`. That includes text naming Neurouter's own tools or other tools' credentials. The tool
  then needs a person to review it and never follows a sync automatically. Flagged sentences are left out of the
  search index. Replace the text with an overlay, or accept it.
- **Tokens and sessions** are sealed with the organization's key. One user's token or session is never used for
  another user, for the shared account, or in another organization.
- **Rug pulls.** Snapshots are immutable and builds are pinned. A changed tool list is seen at the next sync (see
  [Sync](#sync)). A server can still change what a tool does without changing its list; no gateway can detect that. The read-only default, policies, write switches and approvals
  limit the damage.

## Deviations and limits

- Neurouter has its own MCP wire client and OAuth discovery instead of the MCP SDK's client. The SDK client keeps
  connection state, gives no header- or status-level control, and does not yet speak 2026-07-28 as a client. The
  SDK's server is used in the tests as the fake upstream.
- OAuth states of MCP sign-ins are kept in their own table (`upstream_mcp_states`), because an import signs in
  before any environment exists. `/oauth/upstream/callback` serves both kinds.
- Not in v1: resources, prompts and sampling from upstreams; relaying upstream elicitation; stdio servers.
