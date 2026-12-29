# Policy engine: the switch, script runs and dry-run plans

Neurouter checks every tool call against the environment's policies (pipeline step 6) with the
[Cedar](https://www.cedarpolicy.com/) engine. This page covers the on/off switch, the behaviour that used to sit
behind flags, the `scripts/run` action, the policy information in dry-run plans, and the principal attributes
policies can read.

## Turning policies on or off

Cedar is the only policy engine. One switch turns the policy step on or off:

| `NEUROUTER_POLICIES` | What happens |
|---|---|
| `on` (default) | Cedar decides every call. Shorthand rules compile to Cedar; the built-ins, the organization and environment layers, native Cedar, `defaultEffect` and approval policies all apply. An evaluation error denies the call (`nr:policy-error`). |
| `off` | The policy step is skipped. No shorthand rule, native Cedar policy, organization rule, `defaultEffect: deny` or approval policy is evaluated; the Cedar engine is not loaded. |

With policies off, these still apply:

- kill switches (tool, environment, code mode), credential scopes, the read-only default (writes off unless the
  environment enables them) and write confirmations;
- argument validation against the tool's schema;
- the built-in `no-raw-urls` guard: a path argument holding an absolute URL or `..` is refused
  (`policy_denied`, policy `no-raw-urls`), as with policies on.

Also with policies off:

- `search_tools` shows no policy marks, and dry-run plans carry no `policy`, `blocked` or `preflight` fields;
- approvals are off: a script whose writes an approval policy names runs like any other script (with its usual
  confirmations), and no approval is requested;
- policies can still be published and validated (API, console, `neurouter.yaml`). The console and the API say that
  they are not enforced (`engine.enabled: false`, `engine.notEnforced`), and a publish returns a `not_enforced`
  warning.

The server logs the state at startup (`policies on: …` or `policies off: …`). In Helm, set `policies.enabled`
(default `true`).

`NEUROUTER_POLICY_ENGINE`, `NEUROUTER_POLICY_COMPOSITES`, `NEUROUTER_POLICY_REPLAY_CHECK`,
`NEUROUTER_POLICY_PERSIST_HISTORY`, `NEUROUTER_POLICY_EMPTY_LISTS` and `NEUROUTER_CEDAR_AUTHORING` were removed.
If one of them is still set, the server logs one warning at startup and ignores it.

Where policies are stored, the organization and environment layers, native Cedar authoring, revisions and the CLI are
described in [policies.md](policies.md).

## Standard behaviour (formerly behind flags)

These fixes used to sit behind their own flags. They are now how the policy step always works:

| Behaviour | What it means |
|---|---|
| Composites are checked | A composite tool's own call is checked before its script runs: a tool kill switch on the composite's name, and policies on its name, tags and arguments. Its inner calls are checked as before. Composites get discovery marks like other tools. |
| Replayed reads are checked again | When a script's execute pass answers a read from its dry run (read reuse), the read goes through the policy step again, at execute time and with the execute pass's history. A refused replay is audited and raised in the script like any refused call. |
| Task history is persisted | The data-flow history of a task (the tools and tags of its successful calls, used by `sequence` rules) is stored in the database, so another instance, or the same one after a restart, sees it. |
| An empty list names no tool | `tools: []` or `tags: []` in a rule names no tool. A rule whose only selector is empty lists never fires, and the compiler warns about it. A `sequence.first` of empty lists names no earlier call. |

### Persisted data-flow history

- One row per (task, tool) in `task_policy_history`, holding the tool's tags; a task stores at most 5,000 tools.
  A policy only asks whether an earlier successful call used one of the listed tools or tags, so order and
  repetition are not stored.
- The history is read from the database only when the environment has a `sequence` rule (or native Cedar
  policies), and is merged with the instance's in-memory history, which stays the cache for its own calls.
- Rows are deleted when the task closes (`within: task`).
- A request with no MCP session id and no `_meta` task id is checked against the history of every open task of its
  credential in the environment (see [policies.md](policies.md#data-flow-rules-and-conversations)).
- If the history can't be read, the call is denied (`nr:policy-error`), as for any evaluation error.
- Two calls of one task that run at the same moment on two instances can still miss each other; a call sees every
  successful call that finished before it started.

### Empty lists

```yaml
- name: nothing
  deny: { tools: [] }                       # never fires (the compiler warns)
- name: by-tag
  deny: { tools: [], tags: [git] }          # applies to tools tagged git
```

A rule written as `tools: []` to mean "every tool" denies nothing. Remove the empty list instead
(`deny: { when: … }` applies to every tool).

## `Action::"scripts/run"`

Each `run_script` call is checked once, before quotas and before the script runs, as the action
`Action::"scripts/run"` on the resource `Server::"<server slug>"`. Its context:

| Key | Type | |
|---|---|---|
| `code_hash` | String | SHA-256 of the script |
| `code_bytes` | Long | Size of the script in bytes |
| `named_tools` | Set&lt;String&gt; | Tools whose function the script names |
| `mode`, `via`, `dry_run`, `env`, `origin`, `time`, `task`, `client`, `ip` | | As for tool calls |

Only native Cedar policies can name this action. Compiled YAML rules are scoped to `Action::"tools/call"`, so the
YAML shorthand has no way to target script runs (to turn code mode off, use the `code_mode` kill switch or the
environment's `codeMode` setting). Without native policies, or with policies off, nothing is evaluated.

```cedar
@id("no-large-scripts") @message("Scripts over 8 KB are not allowed.")
forbid (principal, action == Action::"scripts/run", resource)
when { context.code_bytes > 8192 };

@id("no-eval-scripts-on-prod")
forbid (principal is ApiKey, action == Action::"scripts/run", resource)
when { principal.purpose == "eval" && context.env.kind == "prod" };
```

A refusal answers `policy_denied` ("… (policy <id>) The script was not run.") and is audited as a `script_run` with
decision `denied_policy`. Composite tools are tools, not script runs: their own call is checked as a tool call.

Scope tool policies with `action in Action::"tools/call"`. An unscoped policy that reads a tool attribute
(`forbid (principal, action, resource) when { resource.destructive }`) errors on a script run, whose resource is a
server, and the error denies the run.

## Policy outcomes in dry-run plans

When the environment has policies, a dry run tells the agent what the policies said before anything executes.
Without policies, or with policies off, the answers are unchanged.

- **Each planned call** carries `policy`:
  - `{"decision": "allow"}`: it passed the policy step;
  - `{"decision": "restricted", "reason": "…"}`: it passed, but a policy may still deny it at execute time (by
    argument values, the time of day or the task's earlier calls);
  - `policies`: the ids of the policies that decided, when other than the default allow.
- **`blocked`**: the calls a policy refused during the dry run, as `{fn, policy, message}`.
- **`preflight`**: the functions the script names, by policy status: `forbidden` (denied whatever the arguments,
  with the reason), `restricted` (some calls may be denied), `approval` (calls need an approval; `when` is set when
  only some calls do, see [approvals.md](approvals.md#how-tool-search-shows-approvals)) and `allowed`.

Contract 2 (`run_script` with `mode: "dry_run"`, and the plan of `confirmation_required`):

```json
{
  "result": 3,
  "plan": [{ "tool": "update_order", "method": "PATCH", "path": "/orders/{orderId}", "args": {}, "policy": { "decision": "restricted", "reason": "notes-only" } }],
  "blocked": [{ "fn": "acme.cancel_order", "policy": "no-cancel", "message": "Cancelling orders is off." }],
  "preflight": { "forbidden": [{ "fn": "acme.cancel_order", "reason": "Cancelling orders is off." }], "restricted": [{ "fn": "acme.update_order", "reason": "notes-only" }], "allowed": ["acme.list_orders"] }
}
```

Contract 1 puts the same fields in the structured result: `planned_changes[].policy`, `blocked` and `preflight`.
A tool-mode plan (`dry_run: true` on a write) carries `plan.policy`.

## Principal attributes: `role` and `email_domain`

Users that are active members of the organization carry their account:

| Attribute | Value |
|---|---|
| `principal.role` | The organization role: `owner`, `admin` or `viewer` |
| `principal.email_domain` | The domain of the account's email, in lower case |

An API key has its owner's, on `principal.owner`. Both are set by the gateway when the credential is authenticated
(cached for 30 s), never taken from the request. They are absent for a user who is not an active member, for
customers and for external principals, so guard them with `has`:

```cedar
@id("viewers-read-only") @message("Viewers may only read.")
forbid (principal, action in Action::"tools/call", resource)
when { resource.write }
unless {
  (principal has role && principal.role != "viewer") ||
  (principal is ApiKey && principal.owner has role && principal.owner.role != "viewer")
};
```

IdP groups and claims are described in [groups-and-claims.md](groups-and-claims.md).
