# Admin MCP

The Admin MCP lets an AI agent set up and run Neurouter for you. The agent connects to an MCP server that Neurouter
serves for your organization, and gets tools for what the console does: import an API, add environments, publish
overlays and policies, create API keys, read traces, run evals.

The agent always acts **as the person who connected it**, with that person's role. Risky changes wait for a person
to approve them in Neurouter. The agent never sees a secret value or a new key's token. Each call is in the audit log,
with the agent's identity.

The Admin MCP is off unless the deployment allows it, and each organization turns it on itself.

## Turn it on

1. **The deployment** (operators): set `NEUROUTER_ADMIN_MCP`:
   - `off` (default): there is no Admin MCP. Settings → Agents is hidden, and `/mcp/_admin` answers 404.
   - `read`: organizations can turn it on, but agents can only read. Write scopes are ignored.
   - `on`: organizations can turn it on and allow writes.
2. **The organization** (an admin or owner): open **Settings → Agents** and turn on **Admin MCP**. It starts
   read-only. To let agents change things, tick the scopes agents may get ([Scopes](#scopes)). The ticked scopes
   are the most any agent in the organization can get. Each user can still grant less.

Turning it off revokes every agent token at once. Admin keys stop working until it is on again.

## Connect an agent

Settings → Agents shows the MCP URL:

| Deployment | URL |
| --- | --- |
| One organization | `https://<neurouter>/mcp/_admin` |
| Several organizations | `https://<neurouter>/mcp/<organization>/_admin` |

Add the URL to your MCP client. On first use, the client signs you in with OAuth:

1. Neurouter asks you to sign in (if you aren't signed in yet).
2. The consent page says, in red, that the agent will act as you in this organization, and lists the scopes. Scopes
   beyond your role or the organization's limit are shown but can't be ticked.
3. The client gets a token that lasts 15 minutes and renews itself for 30 days.

You must be a member of the organization. The token works only on the Admin MCP: it is refused on the gateway's
`/mcp/<server>/<env>` endpoints, and gateway tokens are refused on the Admin MCP.

**Headless agents** (CI, scripts) that can't sign in with OAuth use an admin key. Create one in Settings → Agents →
**Create admin key**. Pick its scopes and expiry (7, 30 or 90 days), copy the token once, and send it as
`Authorization: Bearer <token>`. An admin key acts as the person who created it, with that person's role at the time
of each call.

Settings → Agents lists the admin keys and the connected agents (OAuth grants). From there you can revoke a key or
disconnect an agent.

The Admin MCP serves the same MCP protocol versions as the rest of Neurouter (2026-07-28 and 2025-11-25).

## Scopes

| Scope | What the agent can do |
| --- | --- |
| `admin:read` | Read servers, environments, policies, keys (never their tokens), audit, traces, evals and settings. Always included. |
| `admin:write` | Change servers, specs, overlays, environments, policies, evals and settings. Risky changes need an approval. |
| `admin:keys` | Create, rename, rotate and revoke API keys, block OAuth clients and revoke grants. New tokens are shown only to you. |
| `admin:secrets` | Ask you to enter a secret in Neurouter, and delete stored secrets. The agent never sees a value. |

The scopes in effect are the ones granted, limited by the organization's ticked scopes and by the deployment mode.
On top of that, every call goes through the same role check as the console:

- a viewer's agent can only read, whatever its scopes;
- an admin's agent can't do what only owners can do.

When the agent calls a tool its scopes don't allow, the call fails with a message that names the scope it needs. An
OAuth client can then ask you for the missing scope (`insufficient_scope`).

## What the agent can do

The tools come from the console's own API. Each endpoint the console uses is either a tool or deliberately left out,
with a reason. There are about 160 tools. `tools/list` shows only the tools your scopes and role allow. The common
ones are always listed (`whoami`, `list_servers`, `get_server`, `list_environments`, `get_tool`, `list_tasks`,
`get_call`, `list_audit`, `request_secret`, `get_job`). The agent finds the rest with search.

| Area | Examples |
| --- | --- |
| Servers and specs | `create_server`, `preview_spec`, `reimport_spec`, `rebuild_server`, `diff_spec`, `delete_server` |
| Tools and overlays | `list_tools`, `search_all_tools`, `edit_overlay_draft`, `check_overlay_impact`, `preview_overlay_search`, `publish_overlay`, `revert_overlay` |
| MCP upstreams | `sync_mcp_upstream`, `get_mcp_upstream`, `update_mcp_upstream`, `accept_mcp_upstream_build`, `get_mcp_upstream_auth`, `list_mcp_upstream_connections` |
| Environments | `create_environment`, `update_environment`, `set_environment_writes`, `set_tool_write`, `pin_build`, `test_environment` |
| Policies | `save_environment_policy_draft`, `validate_policies`, `simulate_policy`, `analyze_policy`, `publish_environment_policies`, `publish_org_policies` |
| Keys and access | `list_api_keys`, `create_api_key`, `rotate_api_key`, `revoke_api_key`, `block_oauth_client`, `revoke_oauth_grant` |
| Traces and audit | `list_tasks`, `get_task`, `get_call`, `get_script_run`, `list_audit`, `verify_audit_chain` |
| Inbox and evals | `list_needs`, `triage_issue`, `generate_eval_suite`, `estimate_eval_run`, `start_eval_run`, `compare_eval_runs`, `verify_suggestion`, `generate_suggestion_tasks`, `apply_suggestion` |
| Settings | `get_settings`, `update_settings`, `set_kill_switch`, `list_members` (read-only), `get_config_status` |
| Helpers | `whoami` (who the agent acts as, and its scopes), `get_job` (wait for an import, rebuild or eval) |

Long jobs (spec imports, rebuilds, suite generation) return a job id. The agent waits for it with `get_job`.

### Overlay drafts

- `get_overlay_draft` answers the whole draft: its YAML, the changes from the published overlay, validation and
  preview counts. With `selector` it answers one entry only, parsed: a `tools:` key (`operationId:getPetById`,
  `GET /pets/{id}`), a composite name, or the name a `tools:` entry gives its tool. The answer is
  `{entry: {selector, kind, value}, etag, changeCount, basedOnRev}`. `kind` is `tool` or `composite`, or null when
  the draft has no such entry.
- `edit_overlay_draft` answers a summary: `changeCount`, `changes`, `etag`, `validation`, `preview`, `basedOnRev` and
  `managedBy`, without the YAML. `fields: ["yaml"]` returns the YAML. Fields that match nothing return the summary
  and a hint that lists the fields there are.
- `publish_overlay` answers the new revision and build, which environments moved to it, and the warnings. It never
  includes the YAML.
- The agent passes no etag. Neurouter sends the current draft's etag with each edit and publish, so patch ops apply
  to the draft as it is now.

Starting an eval run needs no approval. The tool's description says that runs use your organization's model
provider and cost tokens.

### Secrets: entered by you, never seen by the agent

When an environment needs a credential, the agent calls `request_secret` with the environment and a name. Neurouter
answers with a link to a page in the console. Clients that support URL elicitation open the page for you; with
others, the agent shows you the link. On that page, signed in as yourself, you type the value. Neurouter stores it
encrypted, and the agent gets only the reference `secret:<NAME>` to use in the environment's auth or headers. The
agent repeats `request_secret` to check: `pending` until you save it, then `set`.

The page shows the URL Neurouter sends the value to; check it is the API you expect. The link works for 15 minutes,
only for the user whose agent asked. With several organizations it names its organization (`?org=`), so it opens in
the right one whichever organization your console tab is on.

### New API keys: shown to you, not to the agent

When the agent creates or rotates an API key, the result has no token. It has a link to a reveal page, valid for 15
minutes. You open it, signed in as yourself, and Neurouter shows the token **once**. Until then the token is stored
encrypted and bound to that page, that key and your account. After it is shown, the stored copy is erased. If the
link expires or the token is lost, ask the agent to rotate the key.

## What the agent can't do

These limits hold whatever the scopes, the role and the organization's policies say:

- **Approve anything.** Approvals happen on the console page, in a person's browser session. The agent's token can't
  reach them, and there is no approval tool.
- **Turn off approvals or four-eyes.** The rules that ask for approvals of agent changes are built in
  ([Safety model](#safety-model)) and can't be edited.
- **Change members, invites or sign-in settings.** Members and invites are read-only. Identity-provider group mapping
  isn't available.
- **Change the Admin MCP itself.** Its switch, scopes, keys, rules and emergency stop are console-only. Neither the
  Admin MCP's own server and environment nor their policies, keys or kill switches can be read or changed through
  it, by id in any spelling. A call that names them answers "The Admin MCP can't read or change its own
  configuration". Each call also reaches only the console endpoint of its own tool.
- **Create keys broader than its user.** Keys follow the console's rules for the user's role. Admin keys can only be
  created in the console.
- **See secret values.** Secret fields are left out of tool inputs, and secret-like values are removed from results.
  The audit log doesn't record them either.
- **Run code.** Code mode is off for the Admin MCP. Every action is a separate, audited tool call.

The agent's feedback tools (`report_issue`, `unmet_need`) are off on the Admin MCP, so agent feedback doesn't land in
your inbox.

## Safety model

**Every call runs as the user.** Neurouter sends each tool call through the console API with the user's identity and
role. The checks are the console's own, so the agent can do exactly what the user could do in the console, minus the
limits above.

**Built-in rules.** The Admin MCP has its own policy layer, shown read-only in Settings → Agents. Your organization's
gateway policies don't apply to admin tools. The built-in rules:

| Rule | What it does |
| --- | --- |
| `admin-scope-write`, `admin-scope-keys`, `admin-scope-secrets` | Refuse a call the scopes in effect don't cover. |
| `admin-destructive` | A change that can't be undone (deleting a server, environment, key or secret) needs an approval. |
| `admin-security` | A change to who can do what needs an approval: rotating or revoking keys (creating one needs it only for `tools:write` or `code:run` on a production environment), OAuth clients and grants, policies (also through `update_environment`), overriding policy errors, accepting an MCP upstream's held build or new authorization server, ending its sign-ins, trusting its annotations, and, in any environment, changing where its credential goes (base URL, allowed hosts, plain HTTP, auth, headers) or naming a deployment variable (`env:NAME`, also in a spec source). |
| `admin-prod` | A change that adds power in a production environment or across the organization needs an approval: for example, turning on writes in prod, publishing an overlay or re-importing a spec that a prod environment follows, or changing code mode, audit or retention settings. |
| `admin-owner` | Deleting a server that has production environments needs an owner's approval. |

Changes that only take power away, such as setting a kill switch, never need an approval.

**Approvals in tool search.** Search marks the tools that may need an approval, before the agent calls them. A
destructive tool says "Needs approval", because every call needs one. A tool that needs one only for some targets
says "May need approval" and when: `publish_overlay` says "only when it changes production (a prod environment, or
a server a prod environment follows)". The built-in rules carry that text in `@approval_when`. When the organization
has no prod environment, a tool that changes an existing server or environment can't change production, so search
doesn't mark it for `admin-prod`. Creating a server or an environment can still create a prod one, so those tools
keep the mark. The call itself always checks its target, and a target it can't find counts as production.

Approvals work as for any agent ([approvals.md](approvals.md), one-call approvals): the call answers
`approval_pending` with a link, an admin approves on the console page, and the agent repeats the same call. The
user whose agent asked may approve it themselves in their browser, never with the agent's token. Approvals expire
after 15 minutes.

With policies off (`NEUROUTER_POLICIES=off`), approvals can't be enforced. The Admin MCP then refuses every write,
and reads keep working.

**Audit.** Every admin change made through the Admin MCP is in the audit log with `via: admin_mcp`, the user, the
admin key or OAuth client, the client's name and version, and the agent's task. Each tool call is also traced like
any agent call.

**Rate limits.** Per credential: 120 reads and 30 writes per minute. Per organization: 600 calls per minute. Operators
change them with `ADMIN_MCP_READS_PER_MINUTE`, `ADMIN_MCP_WRITES_PER_MINUTE` and `ADMIN_MCP_ORG_PER_MINUTE`. Hosted
plans may set their own limits.

**Emergency stop.** Settings → Agents → **Stop all agent changes** refuses every write through the Admin MCP of the
organization at once. Reads keep working. Allow changes again from the same place. Turning the Admin MCP off goes
further: it revokes every token.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `NEUROUTER_ADMIN_MCP` | `off` | `off`, `read` or `on` ([Turn it on](#turn-it-on)). |
| `ADMIN_MCP_ACCESS_TOKEN_TTL_SEC` | `900` | Lifetime of an Admin MCP access token (at most 3600). Refresh tokens follow `OAUTH_REFRESH_TOKEN_TTL_DAYS`. |
| `ADMIN_MCP_READS_PER_MINUTE` | `120` | Reads per minute per credential. |
| `ADMIN_MCP_WRITES_PER_MINUTE` | `30` | Writes per minute per credential. |
| `ADMIN_MCP_ORG_PER_MINUTE` | `600` | Calls per minute per organization. |

The console API is also published as an OpenAPI 3.1 document at `/api/openapi.json`, for signed-in users. The Admin
MCP's tools are compiled from it.
