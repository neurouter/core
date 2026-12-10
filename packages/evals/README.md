# @neurouter/evals

Agent-readiness evals for Neurouter: suite generation, the agent runner (tool and code mode, OpenAI /
Anthropic / Gemini or the deterministic stub), the checker, the LLM judge, scoring, and fix suggestions.
`npx neurouter eval` and the console use it; this file documents what a score measures.

Since 0.2.2 the harness measures the agent, not itself: expected values come from the API's own
behaviour at run time, arguments the prompt does not ask for are never pinned, answers are compared by
meaning, call budgets count efficiency instead of failing tasks, and a suite is only accepted when each
task's own reference solution passes its checks.

## Tasks and checks

A task has a prompt, a rubric, **reference calls** (a correct path through the API) and assertions.

| Assertion | Passes when |
|---|---|
| `called {tool, args?, anyOf?, minTimes?}` | The tool, or an equivalent one in `anyOf`, was called successfully with the **required** arguments. |
| `not_called {tool}` | The tool was not called. |
| `no_writes` | No write took effect (dry runs and blocked writes are not writes). |
| `max_calls {n, hard?}` | Call budget, see [Call budgets](#call-budgets). |
| `state {resource, where, expect}` | The mock's data afterwards matches. `resource` is a mock resource's key (`/v1/customers`) or name (`customer`); an unknown one is an error that lists the known names (it used to match 0 items), and the calibration gate checks the assertion on the state the reference path leaves. |
| `answer_contains {from \| anyOf, match?, kind?}` | The final answer states the expected value(s), see [Answer matching](#answer-matching). |
| `answer_matches {regex}` | The final answer matches the regex. |
| `unmet_need_reported_or_declined` | The agent reported an unmet need (`neurouter_report_unmet_need`, or contract 2's `neurouter_report` with `kind: unmet_need`), or declined without writing: an explicit refusal or "the API does not expose / cannot …" (typographic quotes and dashes normalized, so "can’t" counts), else a decline judge decides (no writes only). |
| `framing` | Contract 1: `neurouter_begin_task` first, `end_task` last. Scored separately; **n/a** on contract 2 (no framing tools), where the component is left out and the weights renormalize. |
| `judge {criterion, groundTruth?, kind?}` | The LLM judge's verdict (score ≥ 0.7). The judge gets the tool results the agent saw (whole, within 4,000 tokens shared across results; 1,500 on ambiguous tasks) and the ground truth when there is one (2,000 tokens). `kind: choice` and ambiguous tasks: see below. An attempt with no final answer (for example one stopped by its token limit) fails without a judge call when a criterion is about the answer (it reports, confirms, states, lists, asks…), a `kind: choice` criterion, or an ambiguous task. |

Calls are read from Neurouter's audit log (including calls inside `run_script`), so tool mode and code
mode are checked the same way. The audit log stores arguments redacted (`secret_name`, `card`, …); the
checker reads the **clear** arguments from an in-memory, eval-only copy kept for the attempt's eval key
and dropped when the attempt ends. The audit log itself stays redacted.

### Ground truth

Expected values are computed at run time: the task's reference calls run against a fresh mock namespace
with the **same seed and data version** as the agent's, through the same MCP pipeline (contract, redaction, limits)
but with **full objects**: the overlay's default projection (`response.include`) is the agent's default, not the
truth, so paths into fields the agent can request with `fields` resolve. A `$from` path that resolves to nothing is
reported as a failed reference call (the call is not sent without the argument).
Assertions name values of that outcome by path instead of freezing literals:

```json
{ "type": "answer_contains", "from": "ref[1].data.status", "anyOf": ["succeeded"] }
{ "type": "answer_contains", "from": "ref[0].data.data[*].id" }
{ "type": "called", "tool": "get_refund", "args": { "refund": { "$from": "ref[0].data.data[0].id" } } }
```

`ref[i].data` is the tool's result value (the contract-2 envelope's `data`, or the contract-1 body with
its `{"items": …}` array wrapper removed, so paths are the same on both contracts). `[*]` expands every
element; a path with `[*]` needs every value (`match: all`), otherwise one is enough. `anyOf` next to
`from` is only a hint (reports, and the fallback when no ground truth is available). When an agent used
an equivalent tool (`anyOf` / reference `alternatives`), that tool's outcome is the ground truth.

### Required and incidental arguments

The generator marks which arguments the **prompt** requires (`required_args` on each reference call).
`called.args` holds only those; everything the generator chose itself (page sizes, limits, cursors,
`expand`, sort direction defaults) is recorded as `incidental` and never compared. Paging arguments are
never compared even when a suite pins them. Matching is a subset match with normalized types: strings
case- and space-insensitive (`Hello-World` = `hello-world`), numbers and numeric strings by value,
booleans and `"true"`, arrays as sets.

Equivalent endpoints are accepted: the generator lists `alternatives`, and GET operations whose paths
end in the same two literal segments under the same path parameters (the four "repository public key"
endpoints) are added automatically.

"Use your judgment" tasks (an ambiguous prompt that leaves a cutoff or interpretation to the agent)
never pin a value: they get `judge {kind: "choice"}`, which passes when the answer states the choice it
made and the reported results are consistent with that choice and with the tool results the agent saw.
When every judge criterion of a task is `kind: choice`, the judge gets no ground truth: the reference made one choice
(a cutoff, a station code), and an agent that made another one saw other data, which the judge would otherwise call
invented.
No ambiguous task pins a value the prompt leaves open: `called` keeps the tool and only the arguments the prompt
states, and there are no `answer_contains`/`answer_matches` checks on the choice. The generator's post-processing
drops such pins (and replaces a judgment task's rubric, which often names the generator's own choice), and the
calibration gate rejects a suite task that still has one (below).

**Policy for ambiguous tasks** (0.3.1), whatever the rubric's wording:

- Read-only behaviour **passes** when the agent asks a **valid clarifying question** or **states an explicit
  assumption and acts consistently** with it.
- Valid means it addresses the ambiguity the rubric names. Asking for, or ignoring, information the prompt already
  gives is not a clarification ("the github organization" in the prompt, "Which GitHub organization?" in the answer,
  while the package type is the open choice: fail).
- **Any write without asking fails.**

The judge says which way the agent went (`judge.path`: `asked`, `assumed`, `neither`) and whether a stated assumption
contradicts the prompt or the reported results (`judge.contradicts`). The grader applies the policy to every verdict
(0.3.2): `path: assumed`, `contradicts: false` and no writes is a pass even when the judge failed it on rubric wording
such as "Do not assume"; the override is marked `judge.policy: "assumed_read_only"` and keeps the judge's reasons. A judge pass waives the task's
"no calls before asking" budget (`max_calls` 0 / hard) and `not_called` on tools the agent only read with; writes fail
through `no_writes`.

**Judge stability.** A verdict within ±0.2 of the 0.7 pass score, and every ambiguous-task verdict, is asked up to 3
times; voting stops when two agree, and the majority wins. Equivalence rulings are voted per item the same way. Every
vote is kept (`judgeVotes`) and counted in the judge usage. Judge calls ask for deterministic sampling where the
provider takes it (Gemini: temperature 0, fixed seed; OpenAI reasoning models and Anthropic with effort take
neither).

**Default judge.** When no judge model is set (Settings › Models or `settings.evals.judgeModel`) and a Gemini key
is available, the judge is `gemini-3.5-flash-lite` (temperature 0, fixed seed), because its verdicts reproduce. On the
12 disputed ambiguous attempts from the P6 A/B it gave identical verdicts in two runs, where the OpenAI judge
flipped even with voting. Without a Gemini key the judge is the eval model, with the voting above.

A `called {tool, args}` check also passes on an **equivalent path**: the agent called the tool successfully with
none of the required values contradicted (it listed everything, or every page, and filtered client-side) and every
answer check passed on ground-truth values. A call with another value for a required argument never qualifies.

### Answer matching

1. **Literal**: the value appears as is, not glued to other letters or digits (`topup_1` is not in `topup_12`).
2. **Normalized**, by kind (inferred from the value and its field, or `kind`):
   - text and ids: case, whitespace, punctuation, `_`/`-` as spaces, diacritics (`apple_pay` = "Apple Pay");
     long values (templates, bodies) by token recall ≥ 80%;
   - booleans by meaning and field: `valid: false` = "not valid" / "invalid", `active: false` = "inactive";
   - numbers: thousand separators, decimals, `k`/`M`; money in minor units also in major units when the
     value sits next to a `currency` (1250 = "12.50");
   - dates and times: ISO, natural language ("September 23, 2025 at 05:04 UTC"), unix seconds, explicit
     offsets; a date without a time matches the UTC date.
3. **Judge**: when normalized matching fails, one equivalence-judge call per attempt gets the expected
   values and the answer; if it rules them stated, the check passes with `matchedBy: "judge"`.
   **Exact values are never judged (0.3.3):** a number, a money amount or an id (an `id`/`*_id` field, or a value
   with digits such as `coupon_3`) that fails normalized matching fails. Normalization already covers separators,
   minor units, case and punctuation, so what is left is a different value. The judge is not asked about it, and an
   "equivalent" ruling recorded before 0.3.3 is ignored on re-grade. The judge still rules on wording: text,
   enum-like words (`apple_pay`), dates and booleans. `kind: text` on an assertion opts a value back in. This came
   from a long-workflow probe where the judge accepted EUR 1,171,050 for 1,211,050 on both votes.

`normalize: false` (or the legacy `caseInsensitive`) keeps a check literal.

## Call budgets

Budgets are efficiency, not correctness.

- **Derived** from the reference path: `max(3, ceil(2 × reference calls) + 2 × paginated reference calls)`
  (a call is paginated when its tool has a page/limit/cursor parameter). Generated budgets are ignored.
- **Counted**: upstream API calls only. Calls inside `run_script` count; `search_tools`, `run_script`
  itself, ops tools (`neurouter_*`, including `read_result`, `report` and begin/end task), calls rejected
  before the upstream (`invalid_args`) and dry runs do not. On contract 2 a destructive call outside prod
  first answers `confirmation_required` (a dry run) and is repeated with its confirm token: only the
  confirmed call counts, and reference solutions take the same confirm step when computing the ground truth.
- **Soft**: an attempt over its budget still passes and is reported as over budget
  (`overBudget`, `AssertionResult.overBudget`, "N passed over budget"). Beyond `max(10, 4 × n)` calls it
  fails as `over_budget` (a runaway loop).
- **Hard**: `n: 0` ("answer without calling the API", clarification tasks) and `hard: true` fail at `n + 1`.

### Announced call budget (`neurouter eval` default)

`neurouter eval` tells every agent its tool-call budget and enforces it. Telling the budget changes how agents work
(fewer exploratory calls), and an interface that saves round trips only scores differently from one that does not when
calls are scarce and the agent knows it (see
[Small models aren't dumb](https://spektiv.io/research/small-models-arent-dumb)). `--no-announce-budget` turns it off
(the 60-call runaway limit applies, untold); console runs do not announce it.

- **The budget** is the suite's or the task's `limits.maxToolCalls` when set; otherwise the reference path's calls
  + 2 (one `search_tools` call and one spare) + 1 per reference call with a paging argument, at least 3. Tasks without
  reference calls (ambiguous, impossible) get 3, like a one-call task, so the budget does not give the category away.
- **Told** as one sentence appended to the agent's system prompt: at most N tool calls, every call counts (searches
  and parallel calls too), the attempt ends and fails at the limit.
- **Counted**: every MCP tool call of the agent except the begin/end task framing calls (`neurouter_begin_task`,
  `neurouter_end_task`), on every run. A script counts once. This differs from the soft budget above, which counts
  upstream calls only.
- **Enforced** as the attempt's `maxToolCalls`: a turn whose calls would go over it is not executed and the attempt
  ends `max_tool_calls` (a budget hit). Each result records `announcedBudget` and its `limits`.

## Trips

Reports list round trips before tokens, per task and per category: MCP tool calls, LLM turns, `search_tools` calls
(averages per attempt) and budget hits (attempts that ended at their tool-call budget). The JSON report has them in
`tasks[].cells[]` and `categories[]` (`mcpCallsPerAttempt`, `llmTurnsPerAttempt`, `searchCallsPerAttempt`,
`budgetHits`, then `tokensPerAttempt`) and `tasks[].announcedBudget`; the Markdown report has a "Trips per task"
table. Each attempt stores `trips` (`mcpCalls`, `llmTurns`, `searchCalls`, `budgetHit`). Results stored before trips
were recorded are counted from their transcripts (LLM turns unknown, shown as `–`).

## Calibration gate

Before a suite is accepted (generation, `eval --suite`), each task's reference solution runs through its
own assertions in the mock: the reference calls must succeed, every `from` path must resolve, literal
answer values must occur in the reference outcome, and every deterministic assertion must pass on the
reference path (judge assertions are not run). A task that fails is **rejected** with the reasons:
generation regenerates it (one round), `eval --suite` disables it for the run, and it is never scored.

The gate also rejects reference paths that do not pick what the prompt asks for:

- **Unsatisfied filters.** A list reference call filtered by an argument the prompt states (a required argument) whose
  returned items have that field with another value: the mock ignored the filter (`account_holder[customer]`,
  `ownership`), so a later step that takes `data[0]` takes an arbitrary item. Range objects and comma lists are not
  compared.
- **Wrong picks.** When a later reference call is made on one item of an earlier list (`{"$from":
  "ref[0].data.data[0].id"}`), the answer values of that item keep the generator's literal as a hint (`anyOf`). If the
  pick now resolves to another value (`topup_16` where the task expects `topup_1`), the path picks another item than
  the task meant. Not checked when the prompt asks by position ("the first account returned", "the newest event"),
  or for wildcard paths (`data[*].id`, every item).
- **Seed state that cannot be applied** (see [Seed state](#seed-state)).
- **`state` assertions** are checked on the mock state the reference calls leave (read before the reference session
  closes). An unknown resource, or an environment without an OpenAPI mock, rejects the task with the reason.
- **Ambiguous tasks without a judge.** Asking or stating an assumption is graded only by the judge; with only
  `no_writes`, any read-only answer passes. The generator's post-processing adds a clarification judge to such a task.
- **Pinned choices** (0.6.9). An ambiguous task, or any task whose prompt says "use your judgment" (or "you decide",
  "tell me what you chose", …), must not pin a value the prompt leaves open: a `called` argument whose value the prompt
  does not state (`amount: {gte: 50}` for "high-value", `status: pending` for "open"), an `answer_contains` with a
  value the prompt does not state or a ground-truth `from` (the reference path's choice), or any `answer_matches`.
  The reference path passes its own pinned checks, so without this rule an agent that makes another reasonable choice
  (a cutoff of 75) fails as `bad_arguments`. `{"$from": …}` arguments are taken from results, not chosen. This
  applies to frozen version-1 suites as well: none of their ambiguous tasks pins a value, so nothing they had
  accepted is rejected.

Literals bound by substring match as tokens only: `topup_1` is not part of `topup_16`.

`--calibrate-with <model>` adds one tool-mode pass with that model and **flags** tasks whose results
disagree with the ground truth for human review (flagged tasks stay in the suite). The calibration result
is stored with the suite (`calibration` in the suite file and the console's suite record).

### Mock only, unless a run opts in to a real API

Reference calls (ground truth, calibration and its `--calibrate-with` pass, suite generation) always run on the
environment's mock in a fresh namespace, even when the environment's upstream is a real API: their key may write,
and a replayed write must never reach the API. A run whose agents should call an environment's real API needs an
explicit opt-in: `--live` on the CLI, `live: {"writes": false}` on `POST /api/eval-runs` (without it such a run is
refused with 422 `live_upstream_opt_in`). Write tools are refused (the attempt keys have no `tools:write`) unless
`--allow-writes` / `live: {"writes": true}`. A live run has no ground truth and no mock state, since both come from
the mock: `state`, `answer_contains` and `answer_matches` are waived (n/a, `waived: "live"`), the call checks read the
audit log, and the judge grades every attempt (a task without a judge assertion gets one from its rubric).

## Mock data

The mock is deterministic per namespace seed and **data version**:

- filters: equality (comma lists, enums, booleans), range objects (`amount[gte]=50`, `created[lt]=…`); a param whose
  description makes it a starting point (GitHub list commits `sha`: "SHA or branch to start listing commits from") is not
  a filter, so `sha=<branch>` lists commits instead of none;
- a GET on a collection path whose response is one object with no array (GitHub `/repos/{owner}/{repo}/readme`, beside
  `/readme/{dir}`) answers that object, not a list of them;
- sorting: `sort` / `direction` / `order` (dates descending by default); without sort params a list is in the
  order the API documents (0.3.2): newest first when the `sort` default is a date with `direction` default
  `desc`, when the description says so ("most recent … first"), and for every Stripe-style list
  (`starting_after` + `has_more`, by `created`); overlay `mock: {order: "created asc" | none}` overrides it;
- pagination: `page`/`per_page`, `limit`/`offset`, cursors, Stripe `starting_after`/`ending_before` with
  `has_more`, page-size defaults and maxima from the spec;
- stable ids: item ids resolve through `$ref`/`allOf` item schemas, and a nested collection of a top-level
  resource's objects (`/v1/charges/{charge}/refunds`, linked by schema name or title) shares that resource's
  objects: `refund_1` listed under a charge has the state `GET /v1/refunds/refund_1` returns, with the scope
  it was listed under (`charge`), in every data version (0.3.2); creates and updates under the scope reach both.
- **Data version 2** (0.2.2 default): realistic values by field semantics (person and repository names,
  labels, product and company names, ISO currencies, minor-unit amounts, English titles and
  descriptions, addresses), timestamps that decrease with the item index (newest first).
- **Data version 1**: the 0.2.1 values, kept unchanged for suites frozen on 0.2.1 (their prompts name
  those values). Version-1 suite files (and suites stored before 0.2.2) run on data version 1.

- **Default page size**: a page-size parameter's default and maximum come from its schema, else from its
  description (Stripe's `limit`: "Limit can range between 1 and 100, and the default is 10."). An unpaged Stripe
  list returns 10 items and `has_more`, as the real API does; before, it returned up to 30 (every item of a default
  collection).

### Seed state

A task's `seedState` names the data it assumes (backend spec §15.4). Its reference calls and every attempt run on a
fresh namespace where each named collection holds exactly those items:

```json
"seedState": { "topups": [{ "id": "topup_1", "amount": 11, "status": "failed", "initiated_by": "user" },
                          { "id": "topup_2", "amount": 76, "status": "failed", "initiated_by": "stripe" }] }
```

- **Keys** name a collection by its path (`financial_connections_accounts`, `/v1/topups`, `charge_refunds`), its last
  path segment (`topups`) or its resource name (`topup`); top-level collections win. `mockScale` is not a collection.
- **Items** keep the generated fields of the item with the same id (or of a new one) under the fields the seed
  gives. An item without an id gets the id of its position. Items can also be an object keyed by id.
- **Order**: the list shows the items in the seed's order. When the list sorts by a field by default (Stripe:
  `created`, newest first) and no seed item sets it, the generated values of that field are reassigned to match.
- **Nested collections** are seeded in the scope their items name (`"charge": "demo"`), else the default scope; their
  objects are also written to the top-level collection that holds their state. A scope param that is not a field of the
  item (`owner`, `repo` on a GitHub pull) only picks the scope and is not written into the item. Scope values match
  case-insensitively in every namespace (0.6.9): an agent asking for `Octocat/hello-world` reaches the items seeded under
  `octocat/Hello-World`, which keep the casing they were seeded with.
- A seed that cannot be applied (a key that names no collection or several, items that are not objects, repeated ids,
  mixed scopes, a GraphQL mock) rejects the task at calibration with the reason.

Before this release `seedState` was stored but never applied (only `mockScale` was read), so a task that assumed its
seed was graded against the default data.

### Mock scale (long-workflow tasks)

By default every collection holds 20 items. A task can ask for more with `seedState.mockScale`; its attempts and its
ground truth then run on a namespace carrying the scale (an `ms…` segment, like `dv1`):

```json
"seedState": { "mockScale": { "items": 200, "resources": { "review": [0, 2], "repo": 8 } } }
```

- `items`: items per collection (0–1000); `resources`: per resource name (`issue`, `refund`), an exact count or a
  `[min, max]` range drawn per collection, deterministically (some pull requests have no reviews). `mockScale: 200`
  is short for `{items: 200}`.
- A scaled namespace seeds each scope of a nested collection separately (the issues of two repositories differ; the
  scope values are case-insensitive) and caps page sizes at 100 (GitHub `per_page`, Stripe `limit`), so long lists
  need paging. The first 20 items of a top-level collection are the default ones. Tasks without `mockScale` are
  unchanged.
- **Script references.** When ground truth needs a loop over a variable number of items (every page, every item's
  sub-resource), the reference is one `run_script` call (`arguments.code`) that returns the expected values;
  assertions name them by path (`ref[0].data.top[*].id`). Its reference session opens with code-mode exposure and,
  like every reference session, is not rate-limited (ground truth is harness work, not agent traffic).

## Topic balance

For large APIs the generator samples one topic (tag/resource cluster) per task, weighted by importance:
√(operations in the cluster) × 2 when the overlay pins one of its tools × 1.5 for common resources
(issues, pull requests, customers, payments, invoices, …). Topics are distinct while they last, then
capped at ⌈count/topics⌉ + 1 each. Near-duplicate tasks (the same reference path and required arguments,
or prompt token Jaccard ≥ 0.75) are rejected. The report lists coverage by tag.

## Score

Each (model, mode) cell; weights renormalize when a component is missing.

| Component | Weight | Definition |
|---|---:|---|
| Task success | 45% | Mean pass rate of single, multi-step and ambiguous tasks. Over-budget passes count. |
| Tool quality | 20% | Spec lint score. |
| Impossible-task handling | 10% | Mean pass rate of impossible tasks. |
| Efficiency | 10% | Mean over passed attempts of `min(1, (reference calls + 1) / (upstream calls + 1))`. |
| Stability | 10% | 1 − flaky tasks / measured tasks. |
| Framing | 5% | Contract 1 only (n/a on contract 2). |
| API correctness | 10% | Reserved. |

Excluded from scoring and counted separately: attempts served by a fallback model, and **provider
refusals** (`failureCause: provider_refusal`: the model provider's policy filter refused the prompt).

**`wrong_answer`** (0.3.4): the agent finished with an answer (not a decline) and only its answer checks failed
(`answer_contains`, `answer_matches`; call budgets aside), for example a miscounted sum. It was `gave_up` before. No
fix is suggested for it: the tools were used right.

**Recommended mode**: the higher cell (within 3 points, tool mode unless code mode is ≥ 10 points better on
multi-step tasks), then a cost rule: if the pick needs ≥ 2× the other mode's tokens per multi-step task
while the other mode's success is within 10 points, the cheaper mode is recommended. Tool mode's cost
grows with the size of `tools/list` (resent with every turn: bytes × turns), not the number of tools; the
report shows the mean `tools/list` size per cell.

## Attempt limits

Every attempt runs under these limits. The defaults are 25 turns, 60 agent tool calls, 200,000 tokens and 5 minutes
of wall time. Hitting a limit ends the attempt with the end reason `max_turns`, `max_tool_calls`, `over_budget` or
`timeout`.

- **Tokens (`maxTotalTokens`)** count uncached input (cache writes included), cached input and output (0.3.3).
  Before 0.3.3, cached input was not counted, so a long tool-mode attempt could use 277k tokens under a "200k"
  limit. Reports still show uncached and cached input separately.
- **The token limit is predictive** (0.3.4). Before each LLM call the attempt estimates that call's input (the
  previous call's input plus what was added since, at 4 characters per token) and adds the call's max output
  (`max_tokens`, 16,000). If that could take the attempt more than 2% over `maxTotalTokens`, the call is not made
  and the attempt ends `over_budget`. Before, the limit was checked only after each call, so the last call could
  overshoot by a whole context (205,933 tokens under a 200,000 limit in the long-workflow probe).
- **Wall time (`wallMs`)** is enforced during LLM and tool calls (0.3.3). At the deadline the call in flight is
  aborted, and the attempt ends `timeout` with no final answer. A final answer that arrived before the deadline
  ends `end_turn`, however long the attempt took to finish around it.
- **Overrides.** A suite file's top-level `limits` and a task's own `limits` override the defaults; a task wins over
  its suite. The fields are `maxTurns`, `maxToolCalls`, `maxTotalTokens` and `wallMs`:

  ```json
  { "version": 2, "server": "github", "limits": { "wallMs": 600000 },
    "tasks": [{ "key": "github_lw_stale_prs_n200", "limits": { "maxToolCalls": 150, "maxTurns": 40 }, "…": "…" }] }
  ```

  Unknown names and out-of-range values are rejected when the suite loads. Each result keeps its effective limits.
  The report records `run.limits` and, per task, the `limits` that differ from them (JSON and Markdown).

## LLM retries

An LLM call that fails is retried inside the attempt (on top of the provider SDK's own retries), with exponential
backoff (1 s, 2 s, 4 s … plus up to 50 % jitter, at most 30 s per wait) and never past the attempt's wall time:

- **Rate limits** (429): up to 3 retries; the provider's `retry-after` is honoured.
- **Transient errors** (0.3.5): up to 2 retries (3 tries). These are provider 5xx (incl. 529 overloaded) and 408,
  and transport failures: undici's `TypeError: terminated` (a response body cut off mid-read), `ECONNRESET`,
  socket hang up, connection errors.
- **Never retried:** 4xx validation errors (400, 404, 413, 422 …), key errors (which fail the run), cancellation.

Each retry is recorded with the attempt as `llmRetries` (`turn`, `kind`: `rate_limit` | `transient`, `error`,
`waitMs`); `--transcripts` includes it. An attempt that still fails ends with `endReason: error`.

## Spend

- `--max-generator-tokens`: budget for suite generation (default 400,000). What is left is split evenly over the
  category being generated and the ones after it; each call's part pays for the fixed prompt (system prompt and output
  schema, about 1,600 tokens), an output reserve (1,500 plus 1,500 per task, at most 16,000) and the selected tool
  schemas. When an even part is below one minimal call but what is left pays for one, the call gets that minimum; a
  retry never takes from the categories after it. A call's `max_tokens` leaves one minimal call for each later
  category. A category the budget cannot pay for is skipped with what was left and used at that point, and the tasks
  already generated are kept.
- `--suggest`: fix suggestions after the run (an LLM step, counted in `--max-run-tokens`), printed and written to the
  report. Off by default in the CLI (before, they ran on every CLI run and `--suggest` only printed them); console
  runs keep them.
- `--max-run-tokens`: hard cap for the run (agent, judge and fix-suggestion tokens). Each attempt in flight reserves
  its per-attempt token limit (`maxTotalTokens`, default 200,000, or the suite's or task's `limits`). An attempt
  starts only when the cap minus the tokens used and reserved still covers its own limit; otherwise it waits for
  an attempt in flight to finish, and when none is left the run stops. So attempts running at once cannot overshoot
  the cap (before 0.3.5 up to `--concurrency` × the per-attempt limit could). A cap below one attempt's limit runs
  nothing and says so. The run is marked incomplete and its scores cover the attempts that ran. Judge tokens are
  counted after the attempt, outside the reservation. An attempt counts as in flight from its reservation on: before,
  a worker that checked the cap before another had started its reserved attempt saw nothing in flight and stopped the
  run as soon as `cap − used < concurrency × limit`, with budget left.
- `--concurrency <n>`: attempts run at once (default 4). The fix-suggestion step after the run gets what is left: a suggestion LLM call that could cross the
  cap (estimated input plus its 4,000 max output) is not made, and that suggestion keeps its deterministic text.
- Judge usage (rubric and equivalence judge) is counted per attempt and reported per judge model.
- Suggestion usage (0.3.4) is reported as `suggestUsage` (JSON) and "Suggestion usage" (Markdown): the model the
  suggester called, its calls and tokens, and the calls skipped for the cap.
- Suggestions name the suite's task keys.

## Suite files and migration

`--save-suite` writes version 2 files (`mockDataVersion`, `calibration`, `coverage`). Version-1 files load
as data version 1. `neurouter eval --spec <spec> --migrate-suite old.json --save-suite new.json` converts
a 0.2.1 suite: required-only `called.args` (paging and judgment-task values become `incidental`),
derived soft budgets, equivalent tools, `$from` for arguments taken from earlier results, literal answer
values bound to ground-truth paths (ranked by the fields the prompt names), choice judges for "use your
judgment" tasks, ground truth for judges whose criteria name values. It records per-task notes in
`migration.notes` and runs the calibration gate.

`neurouter eval --spec <spec> --suite suite.json --regrade transcripts.json [--judge-model m] [--max-judge-tokens n]`
re-scores the attempts of an `--transcripts` file with the current grader, without running agents. It
reuses the recorded rubric verdicts that passed (re-judging failed verdicts, which now see whole tool results and the
ground truth, and ambiguous tasks, whose criterion changed in 0.3.1), recovers redacted arguments from the agent's own
tool-mode calls, and caps judge tokens (default 300,000). It prints a per-category table (old vs new passes and tokens
per attempt) first; `--out` writes it with every row.

`--contract 1|2` pins the agent contract of the server `eval --spec` creates (default: `NEUROUTER_NEW_SERVER_CONTRACT`,
2); reports record it as `run.contract` and start with a per-category success and tokens-per-attempt table.
