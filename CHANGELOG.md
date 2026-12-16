# Changelog

## Unreleased

### Added

- Batch approvals for code mode ([docs/approvals.md](docs/approvals.md)). A native Cedar `forbid` with `@approval`
  (`@quorum`, `@ttl`, `@assurance`, `@self_approve`) asks for an approval instead of refusing:
  - the script is dry-run, then paused at its first write;
  - the agent gets `approval_pending` with an approval link (also by URL elicitation where the client supports it);
  - an eligible member approves the whole plan on the console page `/approvals/<id>`;
  - the agent resumes with `run_script(resume=…)`.

  Resumed runs make exactly the approved writes and report `done`, `failed` and `not_run`. A batch approval is not
  all-or-nothing. Needs `NEUROUTER_POLICY_ENGINE=cedar`.
- `neurouter_approval_status` ops tool, listed in code mode when an environment has approval policies.
- `extensions.approvals` (feature `approvals`): quorum above 1, step-up assurance and link delivery for hosted builds.
- Executor 0.2.0: snapshots at a host-requested checkpoint, and resuming from a snapshot (`snapshot_part` frames).

### Changed

- In `legacy` and `shadow`, an environment whose stored policies hold `@approval` rules refuses its writes, which fails
  closed.
- Contract 2: the error codes include `approval_pending`.

### Database

- Migration `0024_batch_approvals`: `script_suspensions` and `approvals`.
