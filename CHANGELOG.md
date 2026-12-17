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

### Fixed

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
