# Changelog

## Unreleased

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

- Migration `0024_batch_approvals`: `script_suspensions` and `approvals`.
