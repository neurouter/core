# Policies

Policies decide which tool calls an agent may make. Neurouter checks every call (direct tool calls and each call
inside a script) before it reaches your API. A denied call never reaches the upstream; the agent gets the policy's
message and the policy's id.

You can write policies two ways:

- **Shorthand rules**, a short YAML form for the common cases (block tools, block by tag, block outside business
  hours, block an argument pattern, block a tool after another one in the same task).
- **Native [Cedar](https://www.cedarpolicy.com/)** for everything else (decisions on the caller, its IdP groups and
  claims, typed tool arguments, environment kind, and so on).

Shorthand rules compile to Cedar. Both kinds can live in the same policy set: the shorthand rules come first, then
the native policies.

A native `forbid` with `@approval` asks for an approval instead of refusing (a batch approval for a script, a one-call
approval for a direct tool call): see [approvals.md](approvals.md). Its `@approval_when("...")` says in plain words
which calls need the approval ("only for refunds over 100 EUR"). Tool search shows it on tools that only sometimes
need one.

## Layers

Each call is checked against one set made of three layers:

| Layer | Ids | Who writes it | Applies to |
|---|---|---|---|
| Built-in | `nr:…` | Neurouter | every call (`nr:no-raw-urls`: path arguments never carry absolute URLs or `..`) |
| Organization | `org:…` | admins and owners | every environment of every server in the organization |
| Environment | `env:…` | admins and owners | one environment of one server |

Cedar's rule is that **a matching `forbid` always wins**. So an environment `permit` can never undo an organization
`forbid`, and nothing undoes a built-in. When several `forbid` policies match, the one reported to the agent is the
first in this order: built-ins, then organization shorthand rules, organization Cedar, environment shorthand rules,
environment Cedar (each in the order written).

Write organization rules so that they fit every server: they must not name a per-tool action
(`Action::"delete_pet"`; `Action::"tools/call"` and `Action::"scripts/run"` are fine), because that action doesn't exist on other servers and validation would fail there. Use
`action in Action::"tools/call"` with resource attributes (`resource.destructive`, `resource.tags`,
`resource.name`) instead. Argument types differ between servers too, so organization rules should read arguments
as text through call tags (`context.call.getTag("account_id")`), not through `context.args`.

### Default effect

Each environment has a `defaultEffect`, which is what it answers when no policy matches:

- `allow` (the default): every call is allowed unless a `forbid` matches. Shorthand rules are all `forbid`s. A
  `permit` in such an environment does nothing (validation warns about it).
- `deny`: every call is denied (`nr:default-deny`) unless a `permit` matches and no `forbid` does. Use this for
  "only these tools" environments. Organization `permit` policies count only in these environments.

The organization layer has no default effect.

## Shorthand and Cedar side by side

Each shorthand rule compiles to one Cedar `forbid`. The compiled text is shown in the console, returned by
`POST /api/policies/validate` and printed by `neurouter policy compile`.

| Shorthand (YAML) | Cedar |
|---|---|
| `- name: no-deletes`<br>`  deny: { tools: [delete_pet], tags: [admin] }`<br>`  message: Deletes need a ticket.` | `@id("env:no-deletes") @message("Deletes need a ticket.")`<br>`forbid (principal, action in Action::"tools/call", resource)`<br>`when { ["delete_pet"].contains(resource.name) \|\| resource.tags.containsAny(["admin"]) };` |
| `- name: business-hours`<br>`  deny:`<br>`    tools: [place_order]`<br>`    when: { outsideHours: 08:00-18:00 Europe/Helsinki }` | `@id("env:business-hours")`<br>`forbid (principal, action in Action::"tools/call", resource)`<br>`when { ["place_order"].contains(resource.name) }`<br>`when { !(context.time.local["Europe/Helsinki"] >= 480 && context.time.local["Europe/Helsinki"] < 1080) };` |
| `- name: no-urls`<br>`  deny:`<br>`    tools: [find_pets_by_tags]`<br>`    when: { argMatches: { tags: '^https?://' } }` | `@id("env:no-urls")`<br>`forbid (principal, action in Action::"tools/call", resource)`<br>`when { ["find_pets_by_tags"].contains(resource.name) }`<br>`when { context.derived.re_0 };`<br>(the regular expression runs in the gateway; Cedar sees its result) |
| `- name: no-signup-after-pii`<br>`  deny:`<br>`    sequence:`<br>`      first: { tags: [pii] }`<br>`      then: { tools: [create_user] }` | `@id("env:no-signup-after-pii")`<br>`forbid (principal, action in Action::"tools/call", resource)`<br>`when { ["create_user"].contains(resource.name) }`<br>`when { context.task.ok_tags.containsAny(["pii"]) };` |

What only native Cedar can say, for example:

```cedar
// Refunds over 500 need the finance group (typed arguments of one tool)
@id("big-refunds") @message("Refunds over 500 need someone in finance.")
forbid (principal, action == Action::"create_refund", resource)
when { context.args has amount && context.args.amount.greaterThan(decimal("500.0")) }
unless { principal in Group::"oidc:finance" };

// Production writes only from API keys made for production use
@id("prod-writes")
forbid (principal, action in Action::"tools/call", resource)
when { resource.write && context.env.kind == "prod" }
unless { principal is ApiKey && principal has profile && principal.profile == "prod-writer" };
```

### Ids and messages

- In native Cedar, `@id("name")` names a policy. Neurouter adds the layer prefix (`env:name`, `org:name`); writing
  the prefix of the same layer yourself is accepted, another layer's prefix is an error. Policies without `@id` get
  `policy1`, `policy2`, … by position. Two policies of a layer can't share an id.
- `@message("…")` is what the agent reads when the policy denies a call. Without it the message is
  `Blocked by the "<id>" policy.`
- The agent sees the deciding policy as `(policy <name>)`: the rule name for shorthand rules (`no-deletes`), the
  layered id for native Cedar (`env:big-refunds`).
- Policy templates (`?principal`, `?resource`) are not supported.

## Entity reference

The schema is generated per server build: one action per visible tool, with that tool's arguments typed. Download it
with `GET /api/servers/:id/builds/:buildId/cedar-schema` (any member can) to use in an editor or with the CLI.

| Name | What it is |
|---|---|
| `principal` | `User` (OAuth token or console), `Customer` (someone who signed in with the API's own sign-in), `ApiKey` (with `owner: User`), or `External` (a token from an external issuer). `User`, `Customer` and `External` are `in` their `Group`s. |
| `principal.claims.<name>` | Mapped IdP claims (see [groups and claims](groups-and-claims.md)). |
| `Group::"<issuer>:<group>"` | An IdP group, e.g. `Group::"oidc:finance"`. |
| `action` | `Action::"tools/call"` is the group of every tool; `Action::"<tool name>"` is one tool. |
| `resource` | The `Tool`: `name`, `kind`, `tags`, `read_only`, `write`, `destructive`, `idempotent`, `open_world`, `deprecated`, `pinned`, `method`, `path_template`, `operation`, `path_args`. It is `in` its `Server` (`slug`). |
| `resource.upstream_tool`, `resource.upstream_read_only_hint`, `resource.upstream_destructive_hint` | Tools of an [MCP upstream](mcp-upstreams.md): the upstream's own tool name, and its `readOnlyHint` and `destructiveHint` annotations when it sent them (guard with `has`). `operation` is `"tools/call"`. `read_only`, `write` and `destructive` are Neurouter's verdict (`annotationTrust`), not the upstream's claim. |
| `context.args` | The call's arguments, typed per tool (agent-visible names). JSON Schema `integer` is `Long` (`context.args.count > 10`); `number` is `decimal`, compared with its methods (`context.args.amount.greaterThan(decimal("500.0"))`, also `lessThan`, `greaterThanOrEqual`, `lessThanOrEqual`; `>` and `<` don't apply to decimals). `string` is `String`, `boolean` is `Bool`, an array is a `Set`, an object a record. Optional arguments need `context.args has <name>` first. |
| `context.call` | The arguments as text tags: `context.call.hasTag("x") && context.call.getTag("x") == "…"`. Use these in organization rules. |
| `context.env` | `{ slug, kind }` of the environment (`kind`: `dev`, `qa`, `prod`). |
| `context.mode`, `context.via`, `context.dry_run`, `context.origin` | Tool call or script (`tool`, `code`), how the call came in, whether it is a dry run, `live` or `eval` traffic. |
| `context.time` | `now` (datetime), `utc_minute` (minute of the UTC day), `local["<IANA zone>"]` (minute of the local day; only zones a shorthand rule of the set names). |
| `context.task` | Calls earlier in the task: `present`, `ok_tools`, `ok_tags`, `calls`. |
| `context.client`, `context.ip` | Asserted by the agent's client: don't grant access on them (validation warns on a `permit` that reads them). |
| `principal.role`, `principal.email_domain` | The member's organization role and email domain (guard with `has`); see [policy-engine.md](policy-engine.md#principal-attributes-role-and-email_domain). |
| `Action::"scripts/run"` | A `run_script` call, checked once before the script runs; native Cedar only. See [policy-engine.md](policy-engine.md#actionscriptsrun). Organization rules may name it. |

## Data-flow rules and conversations

A data-flow rule (`sequence`, or Cedar on `context.task`) looks at the calls made earlier in the same task. A task is
one conversation of an agent:

- **MCP session.** Neurouter gives every 2025-era `initialize` its own session id (`Mcp-Session-Id`), and clients
  send it on every later request. Each session is its own task, so two conversations on one key don't share history.
  The server stays stateless: the id only keys the task. A client may also send its own `Mcp-Session-Id`.
- **`_meta` task id.** A request whose `_meta["dev.neurouter/task-id"]` names an open task of the same credential
  belongs to that task (every result carries the id).
- **Neither.** A request with no session id and no task id can't say which conversation it belongs to. It is put in
  an inferred task as before (per credential and client, 10-minute idle gap), but data-flow rules check it against
  the history of **every** open task of the credential in the environment that was active in the last 10 minutes
  (any client, any session). This fails closed: a call may be denied for a read made in another conversation on
  the same key, and is never allowed because the client dropped its session id. To keep conversations apart, send
  the session id the server issues, or the task id; `neurouter_end_task` closes a task and its history.

What a client can and cannot do:

- Dropping the session id, or changing the client name, never shortens the history a rule sees.
- Starting a new conversation (a new `initialize`, or a session id of its own) starts a new task with an empty
  history. That is what a conversation is: the agent's context starts empty too. A client that controls its own
  transport can always do this, so a data-flow rule protects an agent's conversation (for example from a prompt
  injection that reads data and then writes it out), not against the credential's holder. Limit what the
  credential may do at all with plain rules and scopes.

Search marks a tool that a data-flow, argument or time rule may deny as `restricted`, with every such rule:
`May be blocked by policy: <rule>; <rule>` (up to 200 characters, then how many more). The mark does not mean the
call is blocked now: in a fresh task, a "no write after a read" rule allows the write.

Approval policies mark a tool `approval`: "Needs approval" when every call needs one, "May need approval <when>"
when only some calls do (`conditional: true`, with `when` from `@approval_when`). See
[how tool search shows approvals](approvals.md#how-tool-search-shows-approvals).

## Fail-closed semantics

- A call is allowed only when the engine answers `allow`. If the engine can't evaluate the set (an internal error,
  a stored set that no longer parses), the call is denied (`nr:policy-error`).
- When a user's IdP groups are unknown, a call whose answer depends on the groups is denied, so a
  `forbid … unless { principal in Group::… }` denies. Policies that name no group decide as usual (see
  [groups and claims](groups-and-claims.md)).
- An argument number a policy compares that can't be represented exactly is refused as an invalid argument, not
  rounded.
- An invalid set is never published: saving runs the checks below and refuses (HTTP 422) on any error.

## Saving and validation

Every save validates the layer before it is published:

1. Shorthand rules compile; native text parses (size and nesting limits are checked first).
2. Lint: errors for organization rules naming a per-tool action, ids with another layer's prefix, duplicate ids,
   templates. Warnings for a `permit` that has no effect, organization rules reading `context.args`, a `permit` on
   agent-asserted context, a `forbid` of everything, and shorthand rules naming tools or tags no build has.
3. Strict Cedar validation against the schema of every build the layer applies to: the environment's pinned build,
   or for the organization layer every build pinned by an active environment. Errors name the build and the policy.
4. For each policy, **applies to N tools**: how many visible tools its scope can match (shorthand: by tool names
   and tags; Cedar: by actions). Conditions aren't evaluated, so this is an upper bound.

`POST /api/policies/validate` runs the same checks without saving (any member can call it).

### When a server is rebuilt

When a new build is made (a spec re-import, an overlay publish), the published organization and environment layers
are validated against it. Environments that follow builds automatically (dev, qa, mock, and prod with auto-promote)
whose policies fail on the new build **keep their current build**. The console's Policies tab shows "Policies need
attention" with the errors, the check is stored on the build, and an audit event `policy.promotion_blocked` is
written. Pinning that build by hand (`PUT /api/environments/:id/build`) is refused with 422 unless the request says
`acknowledgePolicyErrors: true`, which is audited as `policy.pin_acknowledged`.

### When an overlay renames a tool

Shorthand rules, native Cedar `Action::"<name>"` ids, write allow-lists and kill switches name tools by name. An
overlay publish that renames a tool one of them still names is refused (`422 overlay_rename_referenced`) unless it
also updates them: shorthand rules get the new name next to the old one, and Cedar action ids are replaced, validated
against the new build first. File-managed policy sets must be changed in `neurouter.yaml`. See
[Renames](overlays.md#renames).

## Revisions and audit

Each set (the organization's, and one per environment) is a chain of immutable revisions. A revert publishes a copy
of an older revision as a new one, validated again against today's builds. Each publish and revert writes an admin
audit event (`policy.publish`, `policy.revert`) with the rules added, removed and changed, and the Cedar text before
and after; then running gateways reload the environment's policies.

Upgrading creates revision 1 of every environment's set from its existing `policies` (source `migration`).
`environments.policies` stays as a read-only mirror of the published shorthand rules for one release.

## Authoring

Shorthand rules, native Cedar, organization rules and `defaultEffect: deny` can all be published through the API,
the console and `neurouter.yaml`; no setting gates them.

### API

| Endpoint | Capability |
|---|---|
| `GET /api/environments/:id/policies`, `GET /api/policies/org` | `policies:read` (every member) |
| `GET …/policies/revisions`, `GET …/policies/revisions/:rev` | `policies:read` |
| `PUT /api/environments/:id/policies`, `PUT /api/policies/org` | `policies:write` (admins, owners) |
| `POST /api/environments/:id/policies/revert`, `POST /api/policies/org/revert` | `policies:write` |
| `POST /api/policies/validate` | `policies:read` |
| `GET /api/servers/:id/builds/:buildId/cedar-schema` | `policies:read` |
| `GET …/policies/draft` (environment or `/api/policies/org/draft`) | `policies:read` |
| `PUT …/policies/draft`, `DELETE …/policies/draft` | `policies:write` |
| `POST /api/policies/simulations`, `GET /api/policies/simulations/:id` | `policies:write` (needs a host simulator) |
| `POST /api/policies/analyze` | `policies:read` (needs a host analyzer) |

A `PUT` body has `shorthand`, `cedar`, `defaultEffect` and a `message`; fields you leave out keep their published
value. Send `basedOnRev` to get 409 instead of overwriting someone else's publish. `PATCH /api/environments/:id`
with `policies` still works and publishes a new revision of the environment's set.

These are console endpoints: they take a console session, not an API key (an API key is an MCP credential and gets
401 there).

**Drafts.** Each set has at most one draft: work in progress that is not enforced. A `PUT …/draft` body is like a
publish body (fields left out keep the draft's value, or the published one); `basedOnRev` records the revision the
draft started from, and the draft reads `stale: true` once another revision is published. Publishing content equal
to the draft removes the draft. Drafts of a file-managed set are refused like a publish.

**Publish responses.** A publish or revert answers `{ status: "published", revision, set, warnings }`. With a
publish gate (below) it may answer `{ status: "pending", pending: { id, message, url }, set, warnings }` instead:
nothing was published yet. `PATCH /api/environments/:id` with `policies` can't express that and answers 409
`publish_pending`.

### neurouter.yaml

```yaml
org:
  policies:
    rules:                       # shorthand rules for every environment
      - name: no-destructive
        deny: { tags: [destructive] }
    cedar: { path: policies/org.cedar }   # or { inline: "…" }

servers:
  - slug: payments
    spec: { path: payments.yaml }
    environments:
      - slug: prod
        kind: prod
        baseUrl: https://payments.example.com
        defaultEffect: allow     # or deny
        policies:
          - name: no-refunds
            deny: { tools: [create_refund] }
        cedar: { path: policies/payments-prod.cedar }
```

Paths are relative to the file. On each load, a layer whose content changed gets a new revision (source `file`);
unchanged layers write nothing. Sets from the file are read-only in the console and the API (409
`config_managed`). A layer that doesn't validate is reported as an error of the load and keeps its last revision.

### CLI

```sh
neurouter compile --spec openapi.yaml --out tools.json
neurouter policy validate --tools tools.json --rules rules.yaml --cedar policies.cedar
neurouter policy compile --rules rules.yaml
neurouter policy test --tools tools.json --rules rules.yaml --cedar policies.cedar --cases cases.yaml
```

`validate` and `compile` also take `--schema` (a schema downloaded from the API, as Cedar text or the JSON
response) instead of `--tools`, `--scope org`, and `--default-effect deny`. `test` runs a table of calls through the
same engine the gateway uses and exits 1 if any decision differs:

```yaml
cases:
  - name: pet 1 is private
    tool: get_pet_by_id
    args: { pet_id: 1 }
    expect: deny
    policy: env:pet-one
  - name: finance can refund
    tool: create_refund
    args: { amount: 900 }
    principal: { type: user, groups: [oidc:finance] }
    expect: allow
```

Add `--org-rules` / `--org-cedar` to test with an organization layer.

## Host policy tools

A hosted build can add tools around policies through `extensions.policies` (each also gated by the organization's
plan through `entitlements.policies`). Core does the policy work that needs its data (resolving a candidate,
building the layered sets and Cedar schemas, validation, publishing) and calls the host for the rest. Without a host
the endpoints answer 404 `feature_unavailable`; a plan that excludes a tool gets 403 `plan_required`.
`GET /api/me` lists what is available under `features.policyTools`.

| Hook | What core gives it |
|---|---|
| `editorUrl` | The console shows **Edit** on each layer, linking to it with `scope`, `environmentId` and `org`. |
| `simulate`, `simulation` | The candidate layer content (a draft, a revision or given content) and the environments it applies to. The host replays recorded calls and reports what would change. |
| `analyze` | Per environment (at most 25 for the organization layer): the evaluated policy set before and after, and the build's Cedar schema. |
| `publishGate` | Each console, API and revert publish, after validation: author, base revision, content before and after, diff and hash. Answering `{ pending }` holds the change; the host publishes it later with `approval: { id, approvedBy }`, which must name someone other than the author. A gate that fails publishes nothing (503 `publish_gate_unavailable`). `neurouter.yaml` publishes are not gated. |

For replay, the server package exports `PolicyReplayer`: it decides a recorded call with the same request builder
as the gateway, and treats arguments or identity the record doesn't hold as unknowns (Cedar partial evaluation), so
a call whose answer depends on them comes back `uncertain` rather than guessed. Redacted and truncated arguments are
unknown; identity is known only from the `principal_attrs` audit snapshot (see
[groups and claims](groups-and-claims.md#in-the-audit-log)).

## Turning policies off

The Cedar engine enforces the whole set: built-ins, both layers' shorthand and native Cedar, and the default effect.
`NEUROUTER_POLICIES=off` (Helm `policies.enabled: false`) turns the policy step off for the whole server: stored sets
are still validated and published, and the console and the API say they are not enforced. Kill switches, scopes, the
read-only default, argument validation and the built-in `no-raw-urls` guard still apply. See
[policy-engine.md](policy-engine.md#turning-policies-on-or-off).

## Rolling back

To go back to the previous release, roll back migration `0023_policy_sets`. It drops `policy_sets`,
`policy_revisions`, `policy_drafts` and `builds.policy_check`; `environments.policies` keeps the last published
shorthand rules, so environments keep their rules. Organization rules and native Cedar are lost.
