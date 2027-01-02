# Changelog

## Unreleased

### Added

- **Script workers without network.** On Linux the executor starts each Monty worker in its own user and network
  namespace: no network interfaces, so code that escaped the interpreter can't reach the network, a cloud metadata
  server or the executor's memory. `NEUROUTER_EXECUTOR_NETWORK_ISOLATION`: `auto` (default; falls back with a
  warning where unprivileged user namespaces are blocked), `required` (refuse scripts
  instead: health says why and runs fail with `executor_unavailable`) or `off`. The executor self-tests the
  namespace at startup and checks its workers. `/readyz`, the console and `executor.workerNetwork` in the settings
  API show whether workers are isolated. Details: [docs/executor.md](docs/executor.md#worker-network-isolation).

- **WebSocket transport for the code-mode executor**, for platforms that route only HTTP (Cloud Run). The executor
  takes `--ws [host]:port` (it answers `GET /healthz` too), and the server connects with `NEUROUTER_EXECUTOR_MODE=remote`
  and `NEUROUTER_EXECUTOR_URL=ws://…` or `wss://…`. Same frame protocol and limits as TCP: one connection per server
  process, runs multiplexed by run id. The connection opens on demand and closes after `NEUROUTER_EXECUTOR_IDLE_SEC`
  (default 60) without a run, so the executor can scale to zero; a dropped connection fails its in-flight runs and the
  next run reconnects; connections older than 50 minutes are replaced between runs.
  `NEUROUTER_EXECUTOR_AUTH=gcp-id-token` also sends a Google ID token on the upgrade (a private Cloud Run service with
  IAM invoker); the executor token in `hello` is still required. The console shows the executor as
  `remote (WebSocket)`, and the settings and system info APIs return `executor.transport`. Setup, including a
  no-egress Cloud Run layout: [docs/executor.md](docs/executor.md).

### Fixed

- **Overlay `exclude` and `redact` apply a plain key to each item of a list**, as `include` already did:
  `exclude: [personalId]` on a tool that returns a list removes the field from every item (it used to do nothing
  without `[].personalId`), in responses and in the output schema. This change can only remove more data.
- **`include` on a list that mixes `[].x` and plain `y` paths keeps both** (the plain ones were dropped). This
  returns more fields than before for such overlays: the ones the overlay always named.
- **`exclude` and `redact` add up across the selectors that match a tool.** A tool-specific `exclude` used to replace
  the `"*"` or `tag:` one, so `"*": {exclude: [body]}` plus a tool's own `exclude` returned `body` again. `include`,
  `flatten` and the limits still take the most specific value.
- **`redact` also runs before `flatten`**, so a value that flatten moves stays redacted; a redact path may name a field
  as the response has it or as flatten renames it.
- **A response that cannot be shaped is withheld** (an `internal_error`), instead of being returned raw past the
  overlay.
- **GraphQL tools never select `exclude`d or `redact`ed paths**, also in their default document (no `fields`).
- **Search says when an approval applies only to some calls.** Tool search marked every tool an approval policy might
  match with the same "Some calls need an approval". On an organization with only dev environments, Admin MCP search
  showed `publish_overlay` as needing approval ("This change affects production"), but the call published right away.
  Now a tool that every call needs an approval for says "Needs approval". A tool that needs one only with some
  arguments or targets says "May need approval <when>", and the search hit has `conditional: true` and `when` (a
  dry run's `preflight.approval` entries carry `when` too).

  Admin MCP search treats a tool that changes an existing server or environment as not prod when the organization
  has no prod environment, so `admin-prod` doesn't mark it. The call still checks its real target.
- **Admin MCP: overlay draft answers no longer repeat the whole YAML.** `edit_overlay_draft` answers the changes,
  change count, etag, validation and preview counts; `fields: ["yaml"]` returns the YAML. Fields that match nothing
  now return that summary and list the fields there are, instead of the whole draft. `get_overlay_draft`'s description
  no longer asks the agent to pass the etag.
- **Admin MCP: `edit_overlay_draft` and `publish_overlay` work.** Both answered 412 ("If-Match with the draft ETag is
  required"), because agent tools can't send headers. The Admin MCP now uses the current draft's ETag when the call
  brings none: patch ops apply to the draft as it is now, and a publish is still guarded by `expectedRev`.
- **Search no longer marks tools as possibly blocked by a rule whose condition reads only known context.** Cedar's
  partial evaluation left `context.<field>` unresolved whenever the context also held unknown values, so, for
  example, every Admin MCP write tool showed "needs the admin:write scope" to agents that have it. Policy marks now
  settle such conditions; anything that still depends on the arguments, the task or the time stays marked.
- docs/admin-mcp.md: creating an API key needs an approval only for `tools:write` or `code:run` on production.

### Breaking

- **Cedar is the only policy engine.** The legacy YAML evaluator and shadow mode are removed. YAML shorthand rules
  stay as an authoring format and compile to Cedar ([docs/policy-engine.md](docs/policy-engine.md)).
- **`NEUROUTER_POLICY_ENGINE` is removed.** It is ignored, with one warning at startup. The new switch is
  `NEUROUTER_POLICIES=on|off` (default `on`; Helm `policies.enabled`). `off` skips the policy step, approvals
  included. Kill switches, scopes, the read-only default, argument validation and the built-in `no-raw-urls` guard
  still apply. With policies off, search marks and the dry-run `policy`, `blocked` and `preflight` fields are absent.
  The server logs at startup whether policies are on or off.
- **The policy fix flags are removed, and their fixes are always on:** `NEUROUTER_POLICY_COMPOSITES`,
  `NEUROUTER_POLICY_REPLAY_CHECK`, `NEUROUTER_POLICY_PERSIST_HISTORY` and `NEUROUTER_POLICY_EMPTY_LISTS`. If they are
  set, they are ignored, with the same startup warning. As a result:
  - a composite tool's own call is checked (its kill switch, and policies on its name, tags and arguments), and
    composites get search marks;
  - a read a script replays from its dry run is checked again;
  - a task's data-flow history is stored in the database;
  - an empty `tools: []` or `tags: []` names no tool. A rule that used `tools: []` to mean "every tool" stops denying.
- **`NEUROUTER_CEDAR_AUTHORING` and `features.cedarAuthoring` are removed.** Native Cedar, the organization layer and
  `defaultEffect: deny` can always be published (API, console, `neurouter.yaml`); `cedar_authoring_disabled` is gone.
- **API:**
  - `PolicySetView.engine` is `{ enabled, notEnforced }` (was `{ mode, notEnforced }`), and `PolicySetView.cedarAuthoring` is gone;
  - `Me.features.policies` (boolean) replaces `features.cedarAuthoring` and `features.policyEngine`;
  - `policy_trail` entries no longer carry `shadow`.
- **Metrics:** `neurouter_policy_shadow_mismatch_total` and `neurouter_policy_shadow_evaluations_total` are removed.
- The `nr:approval-needs-cedar` refusal is gone (it existed only for the legacy and shadow engines).

### Added

- **Response limits for overlays** ([docs/overlays.md](docs/overlays.md#response-shaping)):
  - `response.strict: true` makes `include` the most a call returns, not only the default view: `fields` outside it
    are reported as not available, `where` on a field outside it is refused (`invalid_args`, decided from the overlay
    before the API is called), scripts and eval
    reference calls keep it, and GraphQL `fields` documents stay inside it. Off by default; without `include` it does
    nothing and validation warns.
  - GraphQL: a document built for `fields` never selects `exclude`d or `redact`ed paths (the response is still
    shaped after the call).
  - Validate and publish warn (never fail) when an `include`, `exclude`, `redact` or `flatten` path is not in the
    tool's response schema (GraphQL tools: the result's type in the API schema), with a suggestion (for example
    `data[].personalId`).
  - `graphql` (the selection of a GraphQL tool) is a patch-op field, so the console and the Admin MCP
    (`edit_overlay_draft`) can set it.
  - The tool page's **Response** section edits include, exclude and redact paths, strict, flatten, the item and byte
    caps and the GraphQL selection, and shows the path warnings.
- **Composites can call hidden tools** ([docs/overlays.md](docs/overlays.md#composite-tools)). A composite lists the
  tools its script calls in `calls`; a hidden tool listed there is a function of that composite's script only. It stays
  unknown to tools/list, search, `call_tool`, `run_script`, other composites and direct calls, and a key's profile that
  admits the composite admits what it calls. Inner calls keep scopes, writes, kill switches, policies, approvals,
  rate limits and audit (the script run's audit row names the composite). An inner call of a hidden tool that fails
  is reported as a failed step of the composite (its code only); `neurouter_explain_error` and
  `neurouter_get_examples` treat hidden tools as unknown. A composite can't wait for an approval. Publish checks the names: an unknown tool, a
  composite, or a write tool on a composite without `write: true` is an error; a script that calls a tool `calls`
  leaves out, or a hidden tool without listing it, is a warning.
- **Shared composite code: overlay `lib`.** Python (up to 16 KiB) put before every composite script, for helper
  functions and constants. It is checked with the script rules at publish; errors in it say `lib line N`, errors in a
  script keep the script's own line numbers. Patch ops `set_lib` / `unset_lib` (also in the Admin MCP's
  `edit_overlay_draft`), and `lib` change records.
- **Time zone helpers in scripts:** `ops.to_local(iso, tz)`, `ops.from_local(local, tz)` and `ops.now_in(tz)` convert
  between UTC and local time in an IANA zone with real DST rules (a list converts many in one call). They work in
  `run_script` and composites, in both contracts, and are not counted as tool calls (at most 5,000 conversions a run).
- **Console: a Composites tab on the overlay page** to add, edit and remove composites (script editor, input schema,
  write flag, tags, a `calls` picker that includes hidden tools) and edit the shared `lib`. Edits go through the
  draft like other overlay edits.

- **`@approval_when("...")` on approval policies**: when the approval applies, in plain words. Tool search shows it
  on tools that need an approval only for some calls ("May need approval only for refunds over 100 EUR"). The
  built-in Admin MCP rules carry it ([docs/approvals.md](docs/approvals.md#how-tool-search-shows-approvals)).
- **`get_overlay_draft` takes `selector`** (Admin MCP; console API `GET /api/servers/:id/overlay/draft?selector=`):
  one `tools:` entry or composite of the draft, parsed, with the etag and change count, instead of the whole YAML.
- **`x-neurouter-list: false` on an OpenAPI operation**: its answer is one object, never a page of its array (the
  overlay draft's `changes` made the draft tools answer as a list of changes, so `fields` read each change).
- **Overlay editor in the console** ([docs/overlays.md](docs/overlays.md)):
  - the tool page's **Overlay** tab edits every overlay field of the tool (name, description, hidden, risk, arguments,
    examples, response shaping), with "changed" marks and reset to the spec value; the tool list filters tools the
    draft changes;
  - a YAML editor (CodeMirror, loaded on demand) with completion for the overlay format and the server's selectors,
    validation as you type and a three-way view when someone else saved first;
  - the **Preview** tab adds the search effect: where the tool ranks for up to five queries before and after the
    draft, on a temporary build, with embeddings when the model is ready;
  - the publish dialog shows renamed tools and what still names them, risk changes and their effects, and which
    environments move to the new build and why the others don't; Undo after publishing;
  - the tool page follows the tool after a publish, also across renames (`/servers/<server>/tools/by-key/<key>`), and
    shows its former names; the versions table shows where each revision runs;
  - servers whose overlay is managed by `neurouter.yaml` show "Managed by code" and offer **Export draft** instead of
    Publish.
- **A rename that policies, write allow-lists or kill switches still name is refused**
  (`422 overlay_rename_referenced`), or fixed together with the publish (`fixReferences: true`): shorthand rules,
  allow-lists, kill switches and native Cedar `Action::"…"` ids get the new name next to the old one
  (`action in [Action::"old", Action::"new"]`, validated against the new build), so a forbid holds on the old build
  and the new one. Policy validation accepts a tool's former name only next to its current name.
- **Turning a write tool into a read tool on a prod environment that moves needs an acknowledgement**
  (`422 overlay_ack_required`, `acknowledge: ["risk_write_off:<key>"]`).
- **Concurrent publishes are refused:** publish and revert take `expectedRev`; a publish based on an older revision
  answers `409 overlay_conflict`. A publish without `expectedRev` from a saved draft checks the draft's base revision.
  Two publishes based on the same revision at the same moment, also on different replicas, give one winner and one
  `409 overlay_conflict`.
- Reference updates (`fixReferences`) are undone when the publish fails. An organization shorthand rule is not updated
  for a rename to a name another server's tool already has (the rule would deny that tool too).
- Revert takes `toRev: 0` (no overlay), so the first publish can be undone too.
- Search previews are limited to 30 a minute per organization (`429 rate_limited`).
- The overlay impact check shows which policy rules name a tool only to members with `policies:read`.
- Overlay validation, previews, impact checks, search previews and draft saves are not written to the audit log.
- API: `POST /api/servers/:id/overlay/impact`, `POST /api/servers/:id/overlay/search-preview`,
  `GET /api/servers/:id/overlay/selectors`, `GET /api/servers/:id/tools/by-key`; `ToolDetail.formerNames`;
  `OverlayRevisionRow.environments`; `OverlayDraft.managedBy` and `fileDrift`; publish results list every
  environment (`moved`, `reason`), warnings, fixed references and the draft's state.
- Overlay audit events: `overlay.publish`, `overlay.revert`, `overlay.suggestion_apply`, `overlay.file_sync`,
  `overlay.file_takeover`, `overlay.draft_discard`, with the changes, renames, risk changes and environments.
- Console live updates: SSE topic `overlays` with `overlay.published` and `overlay.draft_changed`.
- Overlay field `deprecated` in patch operations; overlay revision sources `api` and `mcp`.
- Compiler: an overlay name that collides with another tool's is an error (`overlay_name_collision`, with the
  selector's line; names the spec itself repeats are still suffixed with a `name_collision` warning), and so is a
  reserved name (`overlay_name_reserved`: `search_tools`, `call_tool`, `run_script`, `neurouter_*`).
- **MCP servers as upstreams** ([docs/mcp-upstreams.md](docs/mcp-upstreams.md)), off by default:
  `NEUROUTER_MCP_UPSTREAMS=on` (Helm `mcpUpstreams.enabled: true`). Neurouter can now sit in front of an existing
  remote MCP server. Its tools get the same scopes, policies, write switches, approvals, search, code mode, audit and
  traces as OpenAPI and GraphQL tools.
  - Every current protocol version: 2026-07-28 (stateless), 2025-11-25, 2025-06-18 and 2025-03-26 over streamable
    HTTP (sessions kept per user and conversation in the database), and the deprecated HTTP+SSE transport
    (2024-11-05). stdio servers are not supported.
  - Upstream auth: none, bearer, header, basic, query, `oauth_client_credentials` with the token URL discovered from
    the server, and the new `mcp_oauth`. It works per user or with one shared admin account, with RFC 9728 and
    RFC 8414/OIDC discovery, client ID metadata documents (`/oauth/client-metadata.json`), dynamic or pre-registered
    clients, PKCE, `resource`, the `iss` check, refresh and step-up. Forwarding the caller's own token is opt-in, and
    only when its audience names the upstream.
  - Import by URL in the console (**New → MCP server**), the API (`source: { mcp: { url } }`) or `neurouter.yaml`
    (`mcp:` instead of `spec:`). Tool sync every 6 hours, with changes classified. dev and qa follow additive
    changes; production waits for review. A tool whose risk rose since an environment's build is blocked on that
    environment until someone accepts it. Annotation trust is `verify` by default, and a tool without annotations
    is a write.
  - Tool metadata is cleaned of hidden characters. Text that reads like instructions to the model is flagged for
    review (lint `description_suspicious`) and left out of the search index. Server instructions are never passed
    to agents.
  - API: `/api/servers/:id/sync`, `/api/servers/:id/upstream` (+ `/accept`),
    `/api/environments/:id/upstream-auth` (+ `/refresh`, `/accept-issuer`), `/shared-connection`,
    `/upstream-connections`.
  - New problem code `feature_disabled` (422); error codes `upstream_tool_error`, `upstream_input_required` and
    `upstream_changed`. New Cedar attributes `resource.upstream_tool`, `resource.upstream_read_only_hint` and
    `resource.upstream_destructive_hint`.
  - CLI: `neurouter mcp inspect <url>`, `neurouter mcp snapshot <url>`, `neurouter compile --mcp-url <url>`.
  - Database migration `0027_mcp_upstreams`, which adds tables for authorization servers, OAuth clients, sign-in
    states and sessions, and widens the server-kind, spec-format and tool-kind enums.
- `oauth_client_credentials.tokenUrl` is optional for MCP servers (discovered); it is still required otherwise.
- **Admin MCP** ([docs/admin-mcp.md](docs/admin-mcp.md)): an MCP server per organization (`/mcp/_admin`, or
  `/mcp/<organization>/_admin` with several organizations) through which an AI agent sets up and runs Neurouter as the
  user who connected it. About 160 tools, generated from the console API (an OpenAPI 3.1 document compiled by
  Neurouter's own compiler); every console endpoint is a tool or deliberately excluded, and a test fails when a new
  endpoint lands without a decision.
  - Off unless the deployment allows it (`NEUROUTER_ADMIN_MCP=off|read|on`, default `off`); each organization turns
    it on in **Settings → Agents**, read-only at first.
  - Scopes `admin:read`, `admin:write`, `admin:keys`, `admin:secrets`, limited by the user's role and the
    organization's ceiling. OAuth sign-in with a red admin consent page and 15-minute tokens
    (`ADMIN_MCP_ACCESS_TOKEN_TTL_SEC`); admin keys for headless agents.
  - Built-in approval rules: destructive, security-relevant and production changes need a person's approval on the
    console page; deleting a server with production environments needs an owner. The agent can't approve, edit
    members, invites or sign-in settings, change the Admin MCP or its rules, or see secret values.
  - Secrets are entered by the user on a console page (`request_secret`, URL elicitation); new API key tokens are
    shown once to the user on a reveal page, never to the agent.
  - Audit records `via: admin_mcp` with the key or OAuth client and the client's name; rate limits per credential and
    organization (`ADMIN_MCP_READS_PER_MINUTE`, `ADMIN_MCP_WRITES_PER_MINUTE`, `ADMIN_MCP_ORG_PER_MINUTE`); an
    emergency stop for every admin write.
  - API: `/api/admin-mcp` (settings, admin keys, grants, emergency stop), `/api/secret-requests`,
    `/api/key-reveals`, and `/api/openapi.json` (signed-in users). `Me.features.adminMcp`. `Via` gains `admin_mcp`.
  - Console: Settings → Agents, and the `/agent/secret/<id>` and `/agent/reveal/<id>` pages.
  - Extensions: `adminApi` (host endpoints as admin tools, plan rate limits).

- Batch approvals for code mode ([docs/approvals.md](docs/approvals.md)). A native Cedar `forbid` with `@approval`
  (`@quorum`, `@ttl`, `@assurance`, `@self_approve`) asks for an approval instead of refusing:
  - the script is dry-run, then paused at its first write;
  - the agent gets `approval_pending` with an approval link (also by URL elicitation where the client supports it);
  - an eligible member approves the whole plan on the console page `/approvals/<id>`;
  - the agent resumes with `run_script(resume=…)`.

  Resumed runs make exactly the approved writes and report `done`, `failed` and `not_run`. A batch approval is not
  all-or-nothing. Needs policies on (`NEUROUTER_POLICIES=on`, the default).
- `neurouter_approval_status` ops tool, listed in code mode when an environment has approval policies.
- `extensions.approvals` (feature `approvals`): quorum above 1, step-up assurance and link delivery for hosted builds.
- Executor 0.2.0: snapshots at a host-requested checkpoint, and resuming from a snapshot (`snapshot_part` frames).

### Changed

- **A published overlay change reaches every replica within about two seconds** (was up to 30 s, or until restart):
  - a configuration load that a change signal overtook is no longer cached;
  - a replica whose `LISTEN` connection came back drops its configuration and credential caches (signals may have
    been missed);
  - cached configuration is checked against the database every 2 s, so a missed signal costs at most that;
  - change signals drop only the environment or server they name.
- **Each MCP client gets one `notifications/tools/list_changed` per change** (it got one per replica), and clients of
  the 2026-07-28 protocol may cache `tools/list` for 10 s (was 60 s).
- **Search covers a new build at once:** vectors of unchanged tools are reused by content hash, and up to 20 changed
  tools are embedded before the build goes live (keyword search stayed in use until the next background pass, up to
  two minutes).
- **Revert keeps the draft**, rebased onto the new revision (`keepDraft: false` drops it), and so does publishing an
  eval suggestion, which now applies only the suggestion's change on top of the published overlay (it published the
  whole draft).
- **Config sync publishes an overlay file only when the file changed** since the last sync, not whenever the
  published overlay differs. A revision published another way is reported as `overlay_drift`; the first sync of a
  server with a console overlay takes it over (`overlay.file_takeover`).
- Publishing a suggestion on a file-managed server is refused (`409 config_managed`), like publish and revert.
- Temporary builds (search previews, publish checks) older than an hour are deleted by a background job.
- Contract 2: the error codes include `approval_pending`.
- **A direct write that an approval policy matches asks for a one-call approval** instead of being refused
  ([docs/approvals.md](docs/approvals.md#one-call-approvals-direct-tool-calls)). In tool mode (no `run_script`), with
  `call_tool`, or a direct call in code mode, the call answers `approval_pending` with the approval link; once a
  member approves it, the agent repeats the same call and it runs once. The approval is bound to the tool, its
  arguments and the credential, is single use, and the policies of now decide again (a plain `forbid` still wins).
  `neurouter_approval_status` is listed in every exposure when an environment has approval policies. The refusal
  `nr:approval-in-scripts-only` is gone; `nr:approval-unavailable` remains for a composite tool's own call and for
  deployments without approvals.
- **Each 2025-era `initialize` gets an `Mcp-Session-Id`**, and tasks are keyed by MCP session in both contracts
  (contract 1 too). Separate conversations on one key no longer share data-flow history. A request with no session
  id and no `_meta` task id is checked against the data-flow history of every open task of its credential in the
  environment (fail closed), so dropping the session id never escapes a data-flow rule
  ([docs/policies.md](docs/policies.md#data-flow-rules-and-conversations)).
- Search marks: a `restricted` tool reads `May be blocked by policy: <rule>; <rule>`, naming every rule that may
  apply (up to 200 characters), instead of the first rule's message alone, which read as a current block.
- Search ranking: a word a tool name repeats counts once (`get_topups_topup`), and the HTTP verb a write's name starts
  with is matched by intent words (`create a customer` → `post_customers`, `remove` → `delete_…`, `update` → `put_…`).
  A forbidden create tool the query asks for this way keeps its place in the results (marked forbidden), instead of
  falling below the update tools.

### Fixed

- Applying a suggestion to the draft counted the suggestion's operations as the draft's changes and recorded no
  change list; the draft's changes are now computed against the published overlay.
- A path argument of `.` or `..` is refused (`invalid_args`). Percent-encoded, either was still a dot segment that
  moved an upstream request to another path of the API.
- Per-user sign-in (`oauth_passthrough`) with Slack: a user-scope install answers the user token under
  `authed_user`, with no top-level `access_token`, and the connection was refused ("token endpoint answered 200").
  The user token is now read from `authed_user` when the top level has none, and stored and refreshed like any other.
- Logs carry a `severity` (`DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`) next to the numeric `level`, so log
  collectors that read it, such as Google Cloud Logging, can filter warnings and errors.
- Batch approvals: a script that names a function by a computed value and is invalid anyway (for example
  `ops.parallel([lambda: …])`) gets its real syntax, validation or type error, not the approval-policy refusal.
- `neurouter_begin_task` in an MCP session keeps the new task in that session.
- **Unknown IdP groups no longer deny calls that no group policy governs.** When a set named a group and also had a
  policy scoped to `principal is ApiKey` (even for another tool), every call from a key whose owner had no sign-in
  record was denied, and the denial named the unrelated policy. Such calls are now decided with the principal known
  and each relevant named group tried both ways: only answers that depend on the groups are denied (fail closed),
  citing a group policy. Discovery marks, the batch-approval pre-check and the policy simulator follow the same rule.
- Docs: the native Cedar examples compare `number` arguments with `.greaterThan(decimal("…"))` (they failed strict
  validation with `>`), and every `cedar` block in `docs/` is now validated in the test suite. `approvals.md` says
  where the `approval_pending` details are in each contract.

### Database

- Migration `0028_admin_mcp`: `resource_kind` on `oauth_consents`, `oauth_codes` and `oauth_tokens`; the
  `secret_requests` and `key_reveals` tables. Down revokes admin tokens, grants and keys first.
- Migration `0026_overlay_editing`: `overlay_revisions.source` accepts `api` and `mcp` (SQLite rebuilds the table);
  `overlay_revisions.approval_id`, `approved_by`; `servers.overlay_file_hash`; indexes on `tools (server_id, key,
  build_id)` and `tool_embeddings (tenant_id, model_id, text_hash)`.
- Migration `0024_batch_approvals`: `script_suspensions` and `approvals`.
