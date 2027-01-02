# Neurouter

Turn an OpenAPI or GraphQL API into a governed MCP server that AI agents can actually use:

- **Compiler**: OpenAPI 3.0/3.1 (Swagger 2.0 is converted) and GraphQL (SDL or introspection) → a curated tool model, with
  overlays (rename, describe, hide, shape responses, composites) that survive spec re-imports.
- **Data plane**: one stateless MCP endpoint per server and environment (`/mcp/{server}/{env}`,
  protocol 2026-07-28 plus the 2025-11-25 path), read-only by default, prod writes confirmed by the
  user through MCP elicitation, policies, rate limits, kill switches, hash-chained audit log.
- **Code mode**: `run_script` runs short Python scripts (Pydantic Monty, sandboxed in a separate
  executor process) that call the API tools as functions, with dry runs and planned changes; time zone helpers
  (`ops.to_local`, `ops.from_local`, `ops.now_in`) convert with real DST rules. Overlay composites are scripts
  published as tools, and may call tools hidden from agents ([docs/overlays.md](docs/overlays.md#composite-tools)).
- **Ops tools**: `neurouter_begin_task`, `end_task`, `report_unmet_need`, `report_issue`,
  `explain_error`, … so agents frame their work and tell you what the API is missing.
- **Traces**: each agent run as one trace (calls, scripts with their inner calls, decisions) with a timing
  waterfall, linked from the audit log; eval traces also show the model's turns.
- **Evals**: generated agent tasks run in tool and code mode, an agent-readiness score (0–100) and
  fix suggestions as overlay patches (`npx neurouter eval`, GitHub Action).

Apache-2.0. © Neurouter contributors.

## Quickstart

```bash
npm install
npx tsx --conditions=@neurouter/source packages/cli/src/main.ts serve --config neurouter.example.yaml
# published package: npx neurouter serve --config neurouter.example.yaml
```

The example loads the Swagger Petstore against the in-process mock:

```bash
TOKEN=$(npx tsx --conditions=@neurouter/source packages/cli/src/main.ts keys create --server petstore --env dev --scopes tools:read,code:run)
claude mcp add --transport http petstore http://localhost:3000/mcp/petstore/dev --header "Authorization: Bearer $TOKEN"
```

### Connect a client

Each server and environment is a remote MCP endpoint over Streamable HTTP. People sign in with OAuth 2.1 in a browser
(no key to copy); API keys are for scripts and unattended agents. The console's **Connect** page shows the setup for
each client, and opening an endpoint URL in a browser shows a setup page you can share.

- **Claude Code**: `claude mcp add --transport http <name> <url>`, then `/mcp` to sign in.
- **Cursor**, **VS Code**: a JSON block with the URL; the client signs in when it first connects.
- **Claude** (web, desktop, mobile): Customize › Connectors › + Add › Add custom connector, paste the URL, sign in.
- **ChatGPT**: Plugins › + › Add custom MCP server, paste the URL, authentication OAuth, sign in (plans that
  allow custom MCP servers).

Claude and ChatGPT reach the server from the internet, so they need a public HTTPS URL, not `localhost`.
Details: [Connect clients](https://neurouter.com/docs/connecting-clients).

Evals without an API key (deterministic stub provider, not a real model):

```bash
NEUROUTER_EVAL_LLM=stub npx tsx --conditions=@neurouter/source packages/cli/src/main.ts eval \
  --spec examples/petstore/openapi.yaml --generate --repeats 1 --md report.md
```

With `OPENAI_API_KEY` set, the same command uses the default model `gpt-6-luna` (BYOK). Evals also run
on Anthropic (`ANTHROPIC_API_KEY`, `claude-*` models) and Gemini (`GEMINI_API_KEY`, `gemini-*` models):
pass `--models gpt-6-luna,claude-sonnet-5-5,gemini-3.5-flash-lite` to compare them; each model goes to
its provider (`provider:model` forces one). Keys can also be stored, encrypted, in the console
(Settings › Models).

Token figures in eval reports are comparable across providers: tokens of an attempt = uncached input +
cached input + output (reasoning included), summed over its turns; "tokens per multi-step task" is the
mean of that over the multi-step attempts. Cached input (OpenAI `cached_tokens`, Anthropic
`cache_read_input_tokens`, Gemini `total_cached_tokens`) is also reported on its own, and Anthropic cache
writes are counted as input. `--transcripts <file>` writes every attempt untrimmed (`--transcript-max-chars`
to cap each item).

Checks are outcome-based (0.2.2): expected values are computed at run time by running each task's reference
calls on the same mock data, only the arguments the prompt asks for are checked, answers are compared by
meaning (booleans, numbers, minor units, dates, ids), and call budgets are soft (over budget is reported as
efficiency, not failure). A suite is accepted only when every task's reference solution passes its own
checks (calibration; `--calibrate-with <model>` adds a model pass that flags disagreements for review).
`--max-run-tokens` caps a run's spend (agent, judge and fix-suggestion tokens): every attempt in flight reserves its
per-attempt token limit, so attempts running at once (`--concurrency`, default 4) cannot overshoot it. Each agent is
told its tool-call budget, which is enforced (`--no-announce-budget` turns that off), and reports list round trips
(MCP calls, LLM turns, `search_tools` calls, budget hits) before tokens. A task's `seedState` is applied to the mock
before its reference and its attempts. Per-attempt limits (turns, tool calls, tokens including cached input,
wall time, enforced during calls) can be overridden per suite or per task (`limits`). Exact values (numbers,
amounts, ids) are never passed by the equivalence judge. Reference calls (ground truth, calibration, generation)
always run on the environment's mock, in a fresh namespace, never on its real API. Running the agents against an
environment whose upstream is a real API needs `--live` (API: `live: {writes}`); write tools are refused unless
`--allow-writes`, and such a run is graded by the judge and the observed calls only (no ground truth, no mock state).
An attempt that ends without a final answer fails every judge criterion about the answer. Details, score definitions and the 0.2.1 suite converter
(`--migrate-suite`) and offline re-grade (`--regrade`): [packages/evals/README.md](packages/evals/README.md).

## Agent contract

Tool results follow one of two contracts, chosen per session:

- **Contract 2** (default for servers created from this release on): every `tools/call` result is one envelope,
  `{"ok","data","page","truncated","error","state"}` (plus an optional `hint`), as the only text item and as
  `structuredContent`. `data` is the API's payload unchanged; `page` says `count`/`total`/`has_more` on list tools,
  with `next_cursor`: pass it as `cursor` to the same tool with the same other arguments for the next page, whatever
  the upstream's paging style (cursor tokens, page/per_page, offset/limit, `starting_after`, `Link` headers) and
  for the rest of a list Neurouter cut. Cursors are signed, bound to the tool, the query arguments (not `fields`) and
  the credential, and last 1 hour; a cursor sent with other arguments answers with the call that continues it. Every tool takes `fields` (dot paths, per item on lists; the overlay `include` is the default set) and
  list tools take `limit` (the upstream page size); names the upstream already uses get an `nr_` prefix.
  `truncated` names the object fields Neurouter clipped and the `fields` call that returns them; `error` has a code, a short message,
  every invalid field with its allowed values, `retry` and `next` (the exact call to make next); `state` carries the
  environment, write mode, task and call counter (and identical-result streaks). Unknown tools answer with an
  envelope (`unknown_tool` + closest names), not a JSON-RPC error. In `run_script`, tool functions return plain data;
  `ns.list_x.page(…)` returns a `Result` (`.data`, `.items`, `.page`, `.next()`, `.pages()`) and `ns.list_x.pages(…,
  max_items=500)` the items of every page (`ops.pages(fn="ns.list_x", …)` is a deprecated alias). Tool errors raise
  typed exceptions: `NotFound` (a `LookupError`), `InvalidArgs` (`ValueError`), `Forbidden`, `WritesDisabled` and
  `ConfirmationRequired` (`PermissionError`), `Timeout` (`TimeoutError`), `RateLimited` and `UpstreamError`
  (`RuntimeError`); catch them by name, by base or as `ToolError`. `str(e)` is short (code, message, next call) and
  `ops.error(e)` returns the structured error (`code`, `message`, `retry`, `next`, `fields`, `plan`). `print()` output
  comes back as `logs` (up to 2,000 characters); a return value over 8,192 characters (`limits.code.resultChars`) is
  cut with `truncated` (`truncated.next` reads the rest) and a hint to return less; the cut data always fits.
  Inside a script, a call that hits the gateway rate limit waits for a token instead of failing (contracts 1 and
  2). Each wait is bounded by the script's remaining wall time and by `limits.code.rateLimitWaitSec` (default 30 s;
  0 fails at once). Only a wait that cannot fit raises `RateLimited` with `retry_after_ms`. The waits appear in the
  run's stats (`rateLimitWaits`, `rateLimitWaitMs`). One tool result inside a script may be up to 16 MiB (results
  over the executor's 2 MiB frame go in parts); over that, the call raises `response_too_large`.
  List results are never cut silently (tool mode). The agent's `limit` wins over the overlay `maxItems`, up to 100
  items per call. A list response gets up to 64 KB, as before, when the overlay sets no `maxBytes`. An overlay
  `maxBytes` below 24 KB is raised to 24 KB (and one above 64 KB is held to 64 KB); a `fields` projection gets
  64 KB. When the items do not fit, large nested values (objects, arrays, then long strings) are left out of every
  item before any item is dropped. Every cut sets `truncated` with the counts (`items_omitted`,
  `fields`, `omitted_bytes`) and `truncated.next`, one call for the rest: the same call with `limit` raised, with
  the left-out fields, or with only scalar fields when that returns all items, else the next cursor. When the
  API's default page stopped short and the agent set no `limit`, the hint says `limit` can go higher. `fields` is
  per item on lists even when written with the wrapper (`repositories[].name`); fields that no item has are named
  in the hint, and when none matches the default fields are returned instead of empty objects. In `run_script`, a
  list read the script left unfinished is named in the run's hint: a direct call without a page size (the first
  page only) or a `.page()`/`.pages(max_items=…)` walk that stopped while more pages exist.
  With `exposure.listFilters: true` on a server (default off), its list tools also take `where` (tool mode):
  `{field: value | {"eq"|"in"|"ne"|"gt"|"gte"|"lt"|"lte"|"contains"|"exists": …}}`, e.g.
  `"where":{"status":"failed","amount":{"gte":1000}}`. Neurouter keeps the items whose fields
  match, after the API call and before the size cut (fields are dot paths per item, as the agent sees the item;
  strings compare case-insensitively, numbers and ISO dates by value, a path through an array matches any element).
  Without `limit`, a call with `where` asks the API for its largest page. `page.filter` gives `matched`, `scanned`
  and `more_upstream` (then `page.next_cursor`, with the same `where`, filters the next page), and `unknown_fields`
  names `where` fields that no scanned item has instead of silently matching nothing. Search hits show it as
  `where?`. Code mode has no `where`: a script filters its results in Python.
  `call_tool` takes one call, `{"name","arguments"}`, or a batch, `{"calls":[{"name","arguments"},…]}` (1–10
  calls). Each call in a batch goes through the same policy pipeline and audit as a single call, with the write
  and confirm rules applied per call. Reads run concurrently and writes one at a time, in order. The answer is
  `{"results":[{"name","ok","data","page","truncated","error"},…]}` in call order (an unknown id is that item's
  `not_found` error), and a batch over 64 KB leaves out the data of its largest results, each with
  `truncated.next`. A misplaced call whose intent is clear (`{"arguments":{"name":…,"arguments":{…}}}`, the
  arguments next to `name`, `tool`/`args` for `name`/`arguments`) is run as that call and the hint says how it was
  read; anything else is `invalid_args` with one valid call in `next`.
  `search_tools` takes `query` (one operation) or `queries` (1–5 strings, one per operation; the answer is
  `{"results":[{"query",…}]}`, one group per query), e.g. `search_tools({"queries":["find a customer by email","list
  the open orders of a customer"]})`. Without `limit`, each list is cut where the scores drop (up to 8 hits; 3 per
  query with several queries); `limit` (hits per query, at most 25, or 10 with several queries) shows exactly that
  many. Each answer states `shown` and `total_matches`, and when hits were left out, `more.next` is the exact call
  that returns them. `match` is `strong`, `weak` (no hit fits the query well: then the hint names
  `neurouter_report(kind=unmet_need)` for when no tool fits) or `none`. With embeddings the weak flag uses the best
  cosine similarity of the top 3 hits against a floor calibrated per embedding model (0.86 for the default
  `granite-embedding-small-english-r2` q8; `EMBEDDINGS_WEAK_SIMILARITY` overrides it, `0` turns it off); without
  embeddings, or for a model without a calibrated floor, it uses how many of the query's words the top hits cover.
  When the top hits are the same operation for different owners (the authenticated user, a user, an organization,
  a repository, an enterprise), `near_tie` says which is which. Each hit's `similarity` is in `structuredContent`
  only, not in the text item: the one exception to "the text item is the compact `structuredContent`", kept on
  purpose because showing match scores to agents has not been tested.
  A `search_tools` result over 8,192 characters (`limits.searchResultChars`, split evenly between queries) keeps
  the full detail (`doc`, schema, example) for the top 3 hits only, then drops the last hits; `truncated` says what
  was cut and `truncated.next` is `search_tools` for one tool by name with its full detail.
  There is no task framing: Neurouter infers tasks per credential, client and MCP session (10-minute idle gap; each
  2025-era `initialize` gets its own `Mcp-Session-Id`),
  counts `state.call`/`streak` in the task row (the same on every instance), and shows `state.left` when a
  rate limit is down to 20%. One ops tool is listed, `neurouter_report(kind: done|blocked|unmet_need|tool_problem|
  decision, text)`; the v1 names still answer. Write tools take `dry_run: true` (the plan: target, effect,
  `reversible`). Outside prod a destructive call first answers `confirmation_required` with the plan and the same
  call carrying `confirm: "ct_…"` (5 minutes, single use, bound to the arguments and the credential); scripts with
  destructive calls do the same per plan. In prod your user approves through elicitation; tokens are not accepted.
- **Contract 1**: the 0.2.x shapes. Servers created before contract 2 keep it until switched.

A client picks a version with the capability `experimental["dev.neurouter/contract"] = {"versions":[2,1]}` or the
header `X-Neurouter-Contract: 2`; otherwise `exposure.contract` (server, or per environment in `neurouter.yaml`)
decides. `NEUROUTER_NEW_SERVER_CONTRACT` (default `2`) sets the contract of new servers. `exposure.outputSchema`
is `envelope` (default: the shared envelope schema with an open `data`), `none`, or `typed` (the shaped upstream
schema as `data`, validated before sending; a tool whose response does not match is re-listed without it and
reported in the inbox).

## Errors in 2xx responses

Some APIs answer HTTP 200 for failures and say so in the body: Slack's `{"ok": false, "error": "missing_scope",
"needed": "channels:read"}`. Neurouter turns such a body into an error envelope (code, message, `retry`, the upstream
body under `upstream`) and audits the call as failed. The compiler detects Slack's pattern by itself: a success
schema with a top-level boolean `ok` (in every shape, when the schema is a choice of shapes) next to a string `error`
(in the success schema or an error response), or an error response whose `ok` can only be `false` (info diagnostic
`error_body_detected`). For any other API, describe
the error in the overlay:

```yaml
overlay: 1
tools:
  "*":
    response:
      error:
        when: "status == failed"   # <path> == <value>, <path> != <value>, or <path> (present and truthy)
        code: "error.code"         # dot paths into the body ($. optional)
        message: "error.message"   # default: the code
        status: { quota_exceeded: 429 }  # optional: the API's code → the HTTP status it means
  "operationId:users_list":
    response: { error: false }     # turn off a detected rule
```

The code's wording decides how the error is reported, unless `status` names it: rate limits are `rate_limited`
(429, retry after the wait), sign-in and scope problems `upstream_auth` (401/403), missing things `not_found`,
conflicts `upstream_conflict`, server failures `upstream_error`, and everything else `upstream_rejected`. The
message names the API's code and up to three other short fields of the body (`needed: channels:read`). Rules do
not apply to the built-in mock, whose bodies are generated. Test connection reads at most 64 KB of the probed
operation's body to report such an error: an auth error there is expected, since the probe sends no credential.

## Rate limits

- **Gateway limits.** Neurouter limits calls per credential (`limits.rateLimit`) and per credential and tool
  (`limits.toolRateLimit`). When an environment sets neither, the defaults are 600/min (burst 120) per credential
  and 300/min (burst 60) per credential and tool. These are the shared `DEFAULT_LIMITS`; the limiter applies them and
  the console shows them (one source of truth since 0.3.5). An API key's own rate limit replaces the per-credential
  one.
- **Mock environment.** The built-in mock (`baseUrl: "mock:"`) has no gateway rate limit unless its limits or the API
  key set one (0.3.3).
- **Scripts.** Inside `run_script`, inner calls wait for a token (see above).
- **Upstream backoff.** A read that gets 429 or 503 from the upstream is retried when the response says when to come
  back: `Retry-After`, or `X-RateLimit-Remaining: 0` with `X-RateLimit-Reset`. It is retried at most twice, each
  wait is at most 10 s, and inside a script no wait runs past its wall time. Writes are never retried: they return
  `rate_limited` with `retry_after_ms`.
- **Upstream concurrency.** `limits.upstreamConcurrency` caps an environment's in-flight upstream calls (default: no
  cap).

## Development

| Command | What |
|---|---|
| `npm run dev` | server (tsx watch, embedded executor) + console dev server |
| `npm test` | Vitest (unit + in-process integration tests); `NEUROUTER_TEST_PG_URL=postgres://…` adds Postgres runs |
| `npm run typecheck` / `npm run lint` | TypeScript project build + test configs; ESLint incl. the data/control plane boundary |
| `npm run keys -- gen` | crypto values for `.env` |

Layout: `packages/shared` (REST contract the console imports), `packages/compiler`, `packages/evals`,
`apps/executor` (Monty pool behind a socket frame protocol), `apps/server` (`kernel/`, `dataplane/`,
`controlplane/`), `apps/web` (console), `packages/cli` (npm `neurouter`).

Local dev uses SQLite (no Docker). Production uses Postgres with pgvector.

## Deploy

- Docker: `docker build -t neurouter-core .` then `docker run -p 3000:3000 --env-file .env -e NEUROUTER_CONFIG=/app/neurouter.example.yaml neurouter-core`.
- Docker image: `ghcr.io/neurouter/core:<version>`.
- Kubernetes: the `neurouter-core` chart, `helm install neurouter oci://ghcr.io/neurouter/charts/neurouter-core --version <version> -f values.yaml`
  (source in `deploy/helm/neurouter-core`; executor as a sidecar, or a separate Deployment with a deny-all
  egress NetworkPolicy, recommended for production). On HTTP-only platforms such as Cloud Run the executor runs as its
  own service over WebSocket (`--ws`, `NEUROUTER_EXECUTOR_URL=wss://…`): see [docs/executor.md](docs/executor.md).
  Model provider keys: `openai.existingSecret`,
  `anthropic.existingSecret`, `gemini.existingSecret`.
- Prometheus `/metrics` is open by default (keep it on a private network). `NEUROUTER_METRICS_TOKEN` (Helm
  `metrics.token`, or `metrics.existingSecret` with key `NEUROUTER_METRICS_TOKEN`) makes it require
  `Authorization: Bearer <token>`; the chart's ServiceMonitor sends it. Set it on any public or multi-tenant
  deployment. (`METRICS_TOKEN` is the older name, still read.)
- Console "Report an issue" button: `NEUROUTER_ISSUE_URL` (Helm `issueUrl`) sets its target, default
  `https://github.com/neurouter/core/issues/new`; `off` hides it. The prefill carries only the version, the page's
  route template (`/servers/:id/tools`) and the browser, never names, slugs, ids or query strings.
- Policies: the Cedar engine decides every tool call. `NEUROUTER_POLICIES=off` (Helm `policies.enabled: false`)
  turns the policy step off; kill switches, scopes, the read-only default and argument validation still apply
  ([docs/policy-engine.md](docs/policy-engine.md)).
- Admin MCP: `NEUROUTER_ADMIN_MCP=read|on` (Helm `adminMcp.mode`, default `off`) lets each organization turn on an MCP
  server through which AI agents set up and run Neurouter as the signed-in user, with approvals for risky changes
  ([docs/admin-mcp.md](docs/admin-mcp.md)).
- Cloud Run demo: `deploy/cloudrun/setup.sh` and `deploy/cloudrun/deploy.sh` (reviewed and run by a human).

Console sign-in (Google, GitHub, Microsoft, any OIDC provider, one-time links): [docs/sign-in.md](docs/sign-in.md). IdP groups and claims for policies: [docs/groups-and-claims.md](docs/groups-and-claims.md). Turning policies on or off (`NEUROUTER_POLICIES`), script-run policies and policy outcomes in dry runs: [docs/policy-engine.md](docs/policy-engine.md). Policies (shorthand and Cedar, org and environment layers, revisions, CLI): [docs/policies.md](docs/policies.md).

Existing remote MCP servers as upstreams (`NEUROUTER_MCP_UPSTREAMS=on`, Helm `mcpUpstreams.enabled`; off by default): [docs/mcp-upstreams.md](docs/mcp-upstreams.md).

See [SECURITY.md](SECURITY.md) for the code-mode threat model.
