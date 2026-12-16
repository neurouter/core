# Policy engine: flags, script runs and dry-run plans

Neurouter checks every tool call against the environment's policies (pipeline step 6). This page covers the
runtime switches of the policy engine, the fixes that ship behind them, the `scripts/run` action, the policy
information in dry-run plans, and the principal attributes policies can read.

## Engines

`NEUROUTER_POLICY_ENGINE` selects the evaluator:

| Value | Decides | Notes |
|---|---|---|
| `legacy` (default) | The YAML evaluator | The Cedar engine is not loaded. |
| `shadow` | The YAML evaluator | Cedar runs beside it; disagreements are logged and counted (`neurouter_policy_shadow_mismatch_total`). |
| `cedar` | Cedar | YAML rules compile to Cedar. An evaluation error denies the call (`nr:policy-error`). |

Where policies are stored, the organization and environment layers, native Cedar authoring, revisions and the CLI are
described in [policies.md](policies.md). Native Cedar and `defaultEffect: deny` are enforced only by `cedar`.

## Fix flags

Four known problems of the YAML policies are fixed behind their own flags. Each fix is implemented by both
evaluators, so `shadow` still compares like with like, and each can be set explicitly in any engine mode
(`true`/`false`). When a flag is unset:

- the three fixes that can only **add** denies are **on** with `NEUROUTER_POLICY_ENGINE=cedar` and off otherwise;
- the fix that **removes** denies (empty lists) is **off** in every mode.

So a deployment that changes no setting behaves exactly as before.

| Flag | Unset | What changes when on |
|---|---|---|
| `NEUROUTER_POLICY_COMPOSITES` | on in `cedar` | A composite tool's own call is checked before its script runs: a tool kill switch on the composite's name, and policies on its name, tags and arguments. Before, only its inner calls were checked, so a rule or kill switch naming a composite never applied. Composites also get discovery marks. |
| `NEUROUTER_POLICY_REPLAY_CHECK` | on in `cedar` | When a script's execute pass answers a read from its dry run (read reuse), the read goes through the policy step again, at execute time and with the execute pass's history. Before, the dry run's decision was reused. A refused replay is audited and raised in the script like any refused call. |
| `NEUROUTER_POLICY_PERSIST_HISTORY` | on in `cedar` | The data-flow history of a task (the tools and tags of its successful calls, used by `sequence` rules) is stored in the database. Another instance, or the same one after a restart, sees it. Before, it lived in one process's memory and held the last 200 calls. |
| `NEUROUTER_POLICY_EMPTY_LISTS` | off | `tools: []` or `tags: []` in a rule names no tool. Before, an empty list was no constraint, so a rule with `tools: []` and nothing else denied every call. |

### Persisted data-flow history

- One row per (task, tool) in `task_policy_history`, holding the tool's tags; a task stores at most 5,000 tools.
  A policy only asks whether an earlier successful call used one of the listed tools or tags, so order and
  repetition are not stored.
- The history is read from the database only when the environment has a `sequence` rule (or native Cedar
  policies), and is merged with the instance's in-memory history, which stays the cache for its own calls.
- Rows are deleted when the task closes (`within: task`).
- If the history can't be read, the call is denied (`nr:policy-error`), as for any evaluation error.
- Two calls of one task that run at the same moment on two instances can still miss each other; a call sees every
  successful call that finished before it started.

### Empty lists

With `NEUROUTER_POLICY_EMPTY_LISTS=true`:

```yaml
- name: nothing
  deny: { tools: [] }                       # never fires (the compiler warns)
- name: by-tag
  deny: { tools: [], tags: [git] }          # applies to tools tagged git, as before
```

Check existing rules before turning it on: a rule written as `tools: []` to mean "every tool" stops denying.
Remove the empty list (`deny: { when: … }` applies to every tool).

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
environment's `codeMode` setting). With the `legacy` engine, or without native policies, nothing is evaluated.

```cedar
@id("no-large-scripts") @message("Scripts over 8 KB are not allowed.")
forbid (principal, action == Action::"scripts/run", resource)
when { context.code_bytes > 8192 };

@id("no-eval-scripts-on-prod")
forbid (principal is ApiKey, action == Action::"scripts/run", resource)
when { principal.purpose == "eval" && context.env.kind == "prod" };
```

A refusal answers `policy_denied` ("… (policy <id>) The script was not run.") and is audited as a `script_run` with
decision `denied_policy`. Composite tools are tools, not script runs: their own call is checked as a tool call
(`NEUROUTER_POLICY_COMPOSITES`).

Scope tool policies with `action in Action::"tools/call"`. An unscoped policy that reads a tool attribute
(`forbid (principal, action, resource) when { resource.destructive }`) errors on a script run, whose resource is a
server, and the error denies the run.

## Policy outcomes in dry-run plans

When the environment has policies, a dry run tells the agent what the policies said before anything executes.
Without policies the answers are unchanged.

- **Each planned call** carries `policy`:
  - `{"decision": "allow"}`: it passed the policy step;
  - `{"decision": "restricted", "reason": "…"}`: it passed, but a policy may still deny it at execute time (by
    argument values, the time of day or the task's earlier calls);
  - `policies`: the ids of the policies that decided (Cedar), when other than the default allow.
- **`blocked`**: the calls a policy refused during the dry run, as `{fn, policy, message}`.
- **`preflight`**: the functions the script names, by policy status: `forbidden` (denied whatever the arguments,
  with the reason), `restricted` (some calls may be denied) and `allowed`.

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
