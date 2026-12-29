# Approvals

Some writes need a person to agree to them first: refunds over a limit, changes in production, deleting records.
Neurouter asks for the approval wherever the agent makes the write:

- **In a script** (code mode): Neurouter pauses the script before its first write and asks for one approval of the
  whole batch: every write the script will make, with its arguments and how many times. Once someone approves, the
  agent resumes the script. It makes exactly the approved writes and nothing else.
- **In a direct tool call** (tool mode, `call_tool`, or a direct call in code mode): Neurouter asks for an approval of
  that one call. Once someone approves, the agent repeats the same call and it runs, once. See
  [One-call approvals](#one-call-approvals-direct-tool-calls).

This page covers writing approval policies, what the agent and the approver see, and what is checked when the script
resumes or the call is repeated.

A batch approval is not all-or-nothing. The writes run one by one, and a write that fails does not undo the writes
before it. The result lists what was `done`, what `failed`, and what was `not_run`.

## Requirements

- Policies on (`NEUROUTER_POLICIES=on`, the default). See [Policies off](#policies-off) for what happens without it.
- Native Cedar policies ([policies.md](policies.md)).
- For batch approvals: code mode, and an executor that can suspend scripts (executor 0.2.0 or later). This works
  with the embedded executor (the default) and with a remote executor of the same version. A remote executor that
  is too old is refused with "cannot suspend scripts", and nothing runs.
- One-call approvals need no executor: they work in every exposure.
- Tools of an [MCP upstream](mcp-upstreams.md) work like any other tool. Their writes can wait for approval, and the
  approved call is sent to the upstream once. A write retried after the upstream ended its session (404) is the
  same approved call, not a second one.

## Writing approval policies

An approval policy is a `forbid` with an `@approval` annotation. It does not refuse the call: it asks for an approval.

```cedar
@id("big-refunds")
@approval("group:finance")
@ttl("PT2H")
@message("Refunds over 100 EUR need a finance approval.")
forbid (principal, action == Action::"create_refund", resource)
when { context.args has amount && context.args.amount.greaterThan(decimal("100.0")) };
```

| Annotation | Values | Default |
|---|---|---|
| `@approval` | `group:<IdP group>`, `role:admin` (admins and owners), `role:owner` | (required) |
| `@quorum` | `1` to `99`: distinct approvers needed | `1` |
| `@ttl` | ISO-8601 duration, at most 24 hours (`PT30M`, `PT2H`, `P1D`) | `PT30M` |
| `@assurance` | `human` (the console page), `client` (the user confirms in the MCP client), `step_up` | `human` |
| `@self_approve` | `"true"` lets the user who started the run approve it | `"false"` |
| `@approval_when` | When the approval applies, in plain words, for tool search (one line, up to 160 characters) | (none) |

`@approval` goes only on a `forbid`. The other annotations need `@approval` on the same policy. An invalid value is a
validation error when you save, and a stored set with one does not load (fail closed).

### How tool search shows approvals

Tool search marks a tool that an approval policy may match (`policy.status: "approval"`), before the agent calls it:

- **Needs approval**: every call needs one. The policy's condition holds whatever the arguments (for example it only
  reads the tool's tags). Search says `Needs approval (the call returns an approval link): <message>`.
- **May need approval**: only some calls do. The condition reads something search can't know yet, such as the
  arguments, the time or the task's earlier calls. The hit carries `conditional: true` and `when`, and search says
  `May need approval <when> (the call then returns an approval link): <message>`. `when` is the policy's
  `@approval_when`, or `depending on the call's arguments or context` when the policy has none.

For the example above, `create_refund` shows "May need approval depending on the call's arguments or context". With
`@approval_when("only for refunds over 100 EUR")` it shows "May need approval only for refunds over 100 EUR". The
annotation changes only the label: the call itself is decided as before.

### Outcome order: forbid > approval > permit

Neurouter evaluates two policy sets for each environment:

- the *full* set (everything);
- the *hard* set (the full set without its approval policies).

The outcome of a call is:

1. **forbid** if the hard set denies it. A plain `forbid` always wins over an approval policy.
2. **approval** if only approval policies deny it.
3. **permit** otherwise.

An approval satisfies only the policies recorded on it. A write that another approval policy matches still needs
that other approval.

### Production confirmation

`writes.confirm: elicit` (production) works as before: the user confirms the plan in the MCP client. It is the
built-in approval `nr:prod-confirm` with `client` assurance. If a script also needs a `human` batch approval, that
approval covers the confirmation: the approver sees the whole plan.

## What the agent sees

The agent calls `run_script` with `mode: "execute"` (the default). In an environment with approval policies:

1. **Static pre-check.** Every function the script calls must be named literally. If the script picks a function by
   a computed name (`getattr(acme, name)`, `ops.parallel(calls)`, `_nr.call(fn=name)`), it is refused with
   "name the function literally". A script that is invalid anyway (a syntax, validation or type error, such as
   `ops.parallel([lambda: …])`) gets that error instead: the script is type-checked first, and nothing is called.
   Neurouter checks each write the script names against the hard set, without arguments. A write that is forbidden
   whatever its arguments fails fast, and nothing runs.
2. **Dry run.** The script runs with every write simulated. Reads are real. The executor takes a snapshot of the run
   at its first write. The dry run continues to the end, so the plan lists every write and how many times it runs.
   If no write needs an approval, the script runs as usual.
3. **`approval_pending`.** The agent gets an error with code `approval_pending` (`retry: after_wait`). The details
   are:
   - `approval`: `approval_id`, `status`, `link`, `expires_at`, `writes`, `assurance`, and `policies` (the policies
     that asked for the approval);
   - `plan`: the writes, each with its arguments and count.

   Where they are depends on the [agent contract](../README.md#agent-contract). In contract 2 they are in the
   envelope's `data` (`data.approval`, `data.plan`), next to `error`, as for every error that carries a payload.
   In contract 1 they are top-level keys of `structuredContent`, next to `error` (`structuredContent.approval`,
   `structuredContent.plan`). The `next` calls (contract 2: `error.next`) are `neurouter_approval_status(approval_id)`
   and `run_script(resume=approval_id)`. Nothing has been written yet.
4. **The link.** If the MCP client supports URL elicitation, Neurouter asks it to open the approval page (`-32042`).
   When the client retries the same call, it gets the same pending approval, or the resumed run once the batch is
   approved. Every client also gets the link in the tool result, to pass to its user.
5. **Resume.** The agent calls `run_script(resume=approval_id)` with the same credential. While the approval is
   pending, the answer is `approval_pending` again. `neurouter_approval_status` reports the state without side
   effects.

The resumed run starts at the first write. The reads before it are not made again. The script sees the same clock
and random seed as in the dry run.

The wall-time limit pauses while the approval is pending: the resumed run gets the time the dry run had left at its
first write. The CPU budget carries over in the snapshot.

The result is the script's return value plus `batch` (contract 2: `data.batch`; contract 1: `structuredContent.batch`):

```json
{
  "result": 2,
  "batch": {
    "approval_id": "…",
    "done": [{ "tool": "update_order", "args": { "order_id": "order_1" } }],
    "failed": [],
    "not_run": [{ "tool": "update_order", "args": { "order_id": "order_2" } }],
    "undo": { "note": "Suggested only: …", "writes": [ … ] }
  }
}
```

`undo` lists the reversible writes the batch made. It is only a suggestion: undoing is a new script, which needs its
own approval and never runs automatically.

### What is refused

| Case | Answer |
|---|---|
| A write outside the approved plan, or more times than approved | The write raises `ConfirmationRequired` in the script, which can catch it. The batch is marked `deviated`. |
| A write that uses the result of an earlier write in the same script (dependent writes) | Refused at the dry run: split the script. |
| More than 8 MiB of script state at the first write | Refused (`limit_exceeded`): keep less in variables before the first write. |
| Another credential resuming | `not_found`: the approval id says nothing to it. |
| An expired, declined, or already resumed approval | `confirmation_declined`, with the reason. |
| A different executor or Monty build than the one that took the snapshot | Refused (version pin). Run the script again. |
| A policy or build change since the dry run | Every planned write is checked again before the resume. A new forbid, or an approval policy the approval does not cover, refuses the batch and nothing is written. |
| Inside the run | Every call, including the first resumed write, is checked against the hard set again. |

Outside scripts (a direct tool call, `call_tool`), a write that an approval policy matches asks for a
[one-call approval](#one-call-approvals-direct-tool-calls). A read that an approval policy matches is refused:
approvals apply to writes.

## One-call approvals (direct tool calls)

An agent that connects in tool mode has no `run_script`. So when it calls a write directly and an approval policy
matches, Neurouter asks for an approval of exactly that call, a batch of one:

1. The call answers `approval_pending` (`retry: after_wait`), with the same details as a batch: `approval` (with the
   `link`) and `plan` (the one write). Nothing is written. A client that supports URL elicitation is asked to open
   the approval page (`-32042`). The `next` calls are `neurouter_approval_status(approval_id)` and the same call
   again.
2. An eligible member approves it on `/approvals/<id>`, as for a batch (the same eligibility, self-approval rule,
   plan hash and audit chain).
3. The agent repeats the call, with the same arguments and the same credential. While the approval is pending, it
   gets the same `approval_pending`. Once it is approved, the call runs.

`neurouter_approval_status` is listed in every exposure when the environment has approval policies. Once a one-call
approval is approved, its `next` is the call itself. `run_script(resume=…)` does not take a one-call approval: it
points back to the call.

The security properties are the batch's:

- **Out of band.** Only a console member can approve, never the agent's credential, and not the user who owns the
  credential unless every policy allows `@self_approve`.
- **Bound to the exact call.** The approval covers the tool and its arguments, as validated and canonicalized
  (`argsHash`), for one credential in one environment. Other arguments are another approval. Another credential
  never sees it (`not_found`), and its repeat of the call asks for its own approval. The call is sealed like a
  suspended script (AES-256-GCM, bound to the approval, credential, principal, environment, plan and expiry): a
  changed or moved record fails to open and closes the approval.
- **Single use.** The repeat claims the approval atomically, just before the call is made. A second repeat, or two
  at once, finds it used and asks for a new approval.
- **Hard forbids still apply.** The repeat goes through every pipeline step again. The policies of now decide with
  only the approved approval policies satisfied: a plain `forbid` (added since, or one that depends on the arguments,
  the time or the task's earlier calls) refuses it, and so does an approval policy the approval does not cover.

A declined or expired approval never runs. The next repeat of the call asks for a new one.

`@assurance("client")` only: the user approves the call in the MCP client (elicitation), as production confirmation
does. Nothing is stored.

Approval policies on a composite tool's own call can't wait for an approval and are refused
(`nr:approval-unavailable`). So are direct writes on a deployment without approvals.

## What the approver sees

The link opens `/approvals/<id>` in the console. Any signed-in member of the organization can open it. The page
shows:

- who asked, from which client, in which environment;
- each write with its arguments, how many times it runs, and whether it can be undone;
- the policies that asked for the approval;
- the decisions so far.

**Approve batch** and **Decline** show only for an eligible approver:

- `role:admin` and `role:owner` use the member's role in the organization.
- `group:<g>` uses the member's IdP groups ([groups-and-claims.md](groups-and-claims.md)). If the groups are unknown
  (no recent sign-in), the member is not eligible until they sign in again.
- The user who started the run may not approve it: that is the OAuth user, or the owner of the API key. A policy can
  allow it with `@self_approve("true")`; every policy of the batch must allow it.
- A decision carries the plan hash the approver saw. If the plan changed, the decision is refused.

One decline ends the approval. The approval completes when every policy has its quorum.

## Records and audit

Each approval keeps a record hash:

- It starts as a hash of the request: the plan hash, the policies, who asked, and when.
- Each decision moves it to `sha256(previous hash + decision)`.
- Each step is also an audit event (`approvals.request`, `approvals.approve`, `approvals.decline`). The event carries
  the previous and the new record hash, so the approval and the hash-chained audit log vouch for each other.

The suspended script is stored sealed: AES-256-GCM, under a key derived from the keyring. Its associated data binds it
to all of these:

- the approval and the run;
- the organization and the environment;
- the code, inputs and plan hashes;
- the credential and the principal;
- the build;
- the Monty and executor versions;
- the expiry.

Monty does not authenticate snapshots itself, so a changed byte, a swapped snapshot, or a resume under another
credential fails to open.

## Policies off

With `NEUROUTER_POLICIES=off` the policy step is skipped, approval policies included: no approval is requested,
and writes run with their usual write confirmations (the read-only default, `writes.confirm`, confirm
tokens) only. `neurouter_approval_status` is not listed, because no environment has approval policies in effect.

## Not in core

These have extension points (`extensions.approvals`) and are refused in core, which fails closed:

- `@quorum` above 1 (`maxQuorum`);
- `@assurance("step_up")` (`stepUp`);
- delivering links by Slack or email (`deliver`);
- an approvals inbox.

## Database

Migration `0024_batch_approvals` adds `script_suspensions` (the sealed snapshot and its status) and `approvals` (the
plan, the policies, the decisions and the record hash). Rolling it back drops both tables, and pending approvals are
lost.
