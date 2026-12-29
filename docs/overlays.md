# Overlays

An overlay changes how a server's tools look to agents without changing the API spec: rename a tool, rewrite its
description, hide it or its arguments, correct its risk flags, add examples, shape its responses, and define composite
tools and profiles. The overlay is YAML (`overlay: 1`). It is applied on every build, so it survives spec
re-imports. This page covers editing overlays in the console, what a publish checks, and how fast a published change
reaches agents.

```yaml
overlay: 1
tools:
  "operationId:getPetById":
    name: get_pet
    description: Look up one pet by its id.
  "DELETE /pet/{petId}":
    risk: { destructive: true }
  "tag:store":
    hidden: true
```

A selector names the tools an entry applies to: `operationId:<id>`, `"METHOD /path"`, `graphql:<Type>.<field>`,
`tag:<tag>`, or `"*"` for every tool. Several entries can match one tool; more specific selectors win.

## Composite tools

A composite is one tool backed by a short Python script that calls the server's other tools. Agents see it like any
other tool; its script runs in code mode with the composite's arguments as variables, and every call it makes goes
through the same checks as an agent's own call.

```yaml
overlay: 1
tools:
  operationId:getCustomer:
    hidden: true            # agents can't see or call it
lib: |
  def customer_label(c):
      return c["name"] + " <" + c["email"] + ">"
composites:
  order_customer:
    description: Show who placed an order and when, in the shop's time zone.
    inputSchema: { type: object, properties: { order_id: { type: string } }, required: [order_id] }
    calls: [get_order, get_customer]
    script: |
      o = shop.get_order(order_id=order_id)
      c = shop.get_customer(customer_id=o["customerId"])
      return {"customer": customer_label(c), "placed": ops.to_local(o["createdAt"], "Europe/Berlin")}
```

Fields: `description` and `script` (required), `title`, `inputSchema` (JSON Schema of the arguments), `write` (the
composite changes data; default `false`), `tags`, `pinned` and `calls`. Tools are functions of the server's namespace
(the slug, `-` as `_`), called with keyword arguments.

### Calling hidden tools: `calls`

`calls` lists the tools the script calls, by tool name. A tool listed there may be hidden: inside that composite's
script it is a function like any other. Everywhere else a hidden tool stays unknown: tools/list, search, `call_tool`,
`run_script`, other composites and direct calls answer as for a tool that does not exist, and a failed composite does
not offer it as a next call. When a call of such a tool fails inside the composite, the agent gets the error code
in terms of the composite ("A step of order_customer failed (policy_denied)"), without the tool's name, message,
fields or error id; the details are in the audit log. `neurouter_explain_error` and `neurouter_get_examples` treat
hidden tools as unknown, and calls of hidden tools leave no traffic examples. One exception: when a composite's
write needs the user's confirmation, the dry-run plan shown to the user names the tool it will call.
- **Approvals.** A composite can't wait for an approval: a write an approval policy matches is refused inside a
  composite (for a tool the agent can see, it can make the write directly or with `run_script`, which can wait).

- **Optional for visible tools.** A visible tool the principal may call works from a composite whether or not `calls`
  lists it. `calls` is needed only for hidden tools (and for tools outside a key's profile, below).
- **Profiles.** A key with a profile sees only the profile's tools. When the profile includes the composite, the tools
  the composite's `calls` lists are callable from that composite, even when the profile leaves them out.
- **Checks still apply.** Each inner call is checked as the agent's own call would be: the `tools:read` /
  `tools:write` scopes, the environment's writes switch and write allow-list, kill switches, policies (a policy on the
  hidden tool still refuses it), approvals, rate limits and audit. Each inner call is audited as a tool call of the
  script run, and the run's `script_run` audit row records `composite` (and `lib_hash` when there is a lib).
- **Publish checks.** Each name in `calls` must be a tool of the server and not a composite: an unknown name, the
  composite itself or another composite is an error. A write tool listed on a composite without `write: true` is an
  error too, so a composite that agents see as read-only can't write through a hidden tool. Warnings: the script calls
  a tool its `calls` leaves out (when `calls` is set), calls a hidden tool that `calls` does not list, or calls a
  function the server does not have.

### Shared code: `lib`

`lib` is Python put before every composite script, for helper functions and constants several composites use. It
runs in the same scope as the script, so its functions can call tools, `ops` helpers and the script's variables. It
follows the script rules of contract 1 (no imports, classes, `global`, `getattr`/`hasattr`; at most 16 KiB and 400
lines, the same limits as a script, each counted on its own), must not `return` at the top level and must not end in
a line continuation (`\`). Publish refuses a lib that breaks the rules. When a
composite fails, an error in the lib says `lib line N`; an error in the script keeps the script's line numbers. A lib
function that calls a hidden tool works only in composites whose `calls` lists that tool; publish warns for each
composite whose script reaches such a lib call (through the functions it calls, or the lib's top-level code) without
listing the tool.

### Time zones in scripts

Scripts have no `datetime` or `zoneinfo`; these helpers convert times with the gateway's IANA time zone data (real
DST rules). They work in `run_script` and in composites, in both agent contracts, and do not count as tool calls
(they have their own limit, below).

| Helper | Returns |
|---|---|
| `ops.to_local(iso, tz)` | The instant as local time in `tz`, ISO-8601 with the offset in effect then: `ops.to_local("2026-03-29T01:30:00Z", "Europe/Berlin")` → `"2026-03-29T03:30:00+02:00"`. `iso` normally ends in `Z` or an offset; a time with neither is taken as UTC. |
| `ops.from_local(local, tz)` | A wall-clock time in `tz` as a UTC instant: `ops.from_local("2026-07-01T12:00:00", "America/New_York")` → `"2026-07-01T16:00:00Z"`. A time that happens twice (clocks going back) is the earlier one; a time that is skipped (clocks going forward) moves forward by the gap. |
| `ops.now_in(tz="UTC")` | The run's start time (the same fixed clock as `ops.now()`) as local time in `tz`. |

`tz` is an IANA name such as `Europe/Berlin`, `America/New_York` or `UTC` (case does not matter). An unknown name,
or a UTC offset such as `+02:00` (not a zone: use `Etc/GMT-2` for a fixed +02:00), raises `ValueError` saying so.
Years 1000–9999 are supported, in and out. Each run may convert at most 5,000 times in all (a list counts each item);
past that the run stops with a limit error. `iso` / `local` may be a list, which converts each item in one call (up to 1,000). Arguments can be
positional or keywords (`iso=`, `local=`, `tz=`).

### Editing composites

The overlay page's **Composites** tab lists the draft's composites and adds, edits and removes them: title,
description, input schema, write flag, tags, pinned, the script, and a `calls` picker that lists the server's tools,
hidden ones marked "hidden". The **Shared code (lib)** editor on the same tab sets `lib`. These edits are patch ops
on the draft like the tool page's: `set_composite` (name and the whole composite), `remove_composite`, `set_lib`
(`value`) and `unset_lib`. The Admin MCP's `edit_overlay_draft` takes the same ops.

## Editing in the console

Every server has one shared draft. Edits from the tool page, the YAML editor and eval suggestions all go into it,
and it is saved as you type. Nothing reaches agents until someone publishes the draft.

### The tool page

Open a tool and choose **Overlay**. The form edits this tool's entry: name, title, description, hidden, pinned,
deprecated, tags, risk flags, arguments (rename, hide, defaults, descriptions), examples, response shaping (see
[Response shaping](#response-shaping)) and, on GraphQL tools, the selection. Each
field shows whether the draft changes it, and a reset button puts back the spec's value.

- **Name:** must be snake_case, unique among the server's tools, and not one of Neurouter's own tool names
  (`search_tools`, `call_tool`, `run_script`, or anything starting with `neurouter_`). The form also warns when the
  current name is still named elsewhere: policies, a write allow-list or a kill switch (see [Renames](#renames)).
- **Risk:** read-only and write are coupled: marking a tool read-only makes it not a write tool, and the other way
  round.
- **Arguments:** an argument that is required and has no default cannot be hidden.

The **Preview** tab shows the tool as agents will see it after the draft is published: the `tools/list` entry, token
counts, a shaped sample response, and the search effect. For the search effect, type up to five things an agent might
ask for. The preview shows where this tool ranks for each query before and after the draft, and the top five results
after. It uses the same search agents use, on a temporary build of the draft, with embeddings when the embedding
model is ready (it says "keyword only" when it is not). Each organization can run 30 search previews a minute; past
that the API answers `429 rate_limited` with `Retry-After`.

After a publish, the tool page follows the tool to its new build, even when the publish renamed it. A link to
`/servers/<server>/tools/by-key/<key>` always opens the tool's current version (`key` is the tool's stable key, which
a rename does not change). The page lists the tool's earlier names ("formerly …").

### The YAML editor

The server's **Overlay** page has the whole draft as YAML, with completion for the overlay format and for the
server's selectors (its operationIds, paths, GraphQL fields and tags), and validation as you type: problems are
underlined and listed with their line. Saving needs the draft not to have changed since you loaded it. If someone
else saved in between, the editor shows both versions and you keep yours or take theirs.

When someone else edits the draft while you have it open, the page shows who and when.

## Response shaping

`response` decides what agents receive from a tool:

```yaml
tools:
  "operationId:listPeople":
    response:
      include: [id, name, address.city]   # the fields agents get
      strict: true                        # ... and the most they can ask for
      exclude: [personalId]               # never returned
      redact: [notes]                     # value replaced with {"$redacted": "overlay"}
      flatten: { "[].address.city": city }  # moved up under a new name
      maxItems: 50
      maxBytes: 65536
```

Paths are dot paths on the response (`address.city`). `[]` means every item of a list (`[].id`, `items[].id`), and a
plain key that meets a list applies to each item in `include`, `exclude` and `redact` (`flatten` needs the `[]`):
on a tool that returns a list of people, `personalId` and `[].personalId` are the same path, and `data.personalId`
reaches into the items of a `data` list. No indexes, filters or wildcards. Shaping runs include, exclude, flatten,
the item cap, redact, then the byte cap. Redact also runs before flatten, so a redact path may name a field as the
response has it or as flatten renames it, and a value flatten moves stays redacted.

When several entries match a tool (`"*"`, `tag:`, a specific selector), `exclude` and `redact` add up: a specific
entry cannot bring back what a broader one removes. `include`, `flatten`, `strict`, `maxItems` and `maxBytes` take the
most specific entry's value.

A response that cannot be shaped (an internal error) is withheld: the call answers `internal_error`, never the raw
response.

**Include is the default view.** Without `strict`, an agent that passes `fields` can ask for fields outside `include`
(they are still subject to `exclude` and `redact`), `where` can filter on them, and eval reference calls see whole
objects.

**Strict makes include a ceiling.** With `strict: true` and a non-empty `include`:

- `fields` outside `include` are not returned; the hint says so, for example
  `fields: personalId not available: the overlay limits this tool to id, name.` (lists: "this tool's items");
  when none of the fields is inside, the include fields are returned.
- `where` on a field outside `include` is refused with `invalid_args`, before the API is called:
  `where: personalId is outside the fields the overlay allows for list_people (id, name, address.city). Filter on those fields only; nothing was called.`
  The decision reads only the overlay (include per item, with flattened names), never the data, so it says nothing
  about whether items have a value there.
- Scripts get values with `include` applied (as they always did), and their `fields` hint names the limit.
- Eval reference calls (ground truth) keep `include`.
- On GraphQL tools, the document built for `fields` selects only what is inside `include` (page info and counts
  stay); when nothing is inside, the tool's own document is sent and the response is shaped as usual.
- `tools/list` describes `fields` as "Only these are available" instead of "Default".

`strict` without `include` limits nothing; validation warns about it.

**GraphQL never fetches excluded fields.** `exclude`d and `redact`ed paths are left out of the document a GraphQL tool
sends, the default one and the one an agent's `fields` narrow, with or without `strict`. The response is still shaped
after the call, so the overlay applies twice. `graphql.selection` replaces a GraphQL tool's default selection set.

**Path warnings.** Validation and publish warn (they never fail) when a path is not in the tool's response schema: a
typo, or a list path under the wrong prefix. GraphQL tools are checked against the result's type in the API schema
(an agent's `fields` can reach past the default selection). The warning suggests a path when it finds one, for
example `response.exclude "personalId" is not in the response schema of list_people; did you mean "data[].personalId"?`,
or names the fields there. Redact paths may also name fields flatten creates. Tools without a response schema, and
free-form objects, are not checked. For a selector
that matches several tools (`"*"`, `tag:`), a path warns only when it matches none of them.

In the console, the tool page's **Response** section edits all of this: field quick picks, include / exclude /
redact path lists, the strict switch (it needs an include, here or in a broader `"*"` / `tag:` rule, and says
which), flatten pairs, the item and byte caps, and the
GraphQL selection for GraphQL tools. The path warnings of the draft show under it. Through the
[Admin MCP](admin-mcp.md), `edit_overlay_draft` sets the same with patch ops, for example
`{"op": "set", "selector": "operationId:listPeople", "field": "response", "value": {"include": ["id", "name"], "strict": true}}`
(a `set` replaces the whole `response`), or `"field": "graphql", "value": {"selection": "{ id name }"}`.

## Publishing

**Publish** turns the draft into a new overlay revision and builds it. The publish dialog shows what will happen
before you confirm:

- **Environments:** which environments move to the new build, and why the others don't: a prod environment without
  auto-promote stays on its build until you promote it (or name it in `pinTo` through the API); an environment whose policies
  fail on the new build keeps its build too (see
  [When a server is rebuilt](policies.md#when-a-server-is-rebuilt)).
- **Renames** and what still names the old name (below).
- **Risk changes** and what they do. Turning a write tool into a read tool on an environment that moves and is prod
  needs a tick: write confirmation, dry runs and "writes off" stop applying to that tool there.

After the publish, the dialog shows the result, a link to run evals on the new build, and **Undo**, which reverts to
the revision before. Undoing the first publish goes back to no overlay (`toRev: 0`).

### Renames

A rename keeps the tool's stable key, so the console, evals and usage history follow it. But some settings name tools
by name, and a rename would leave them pointing at nothing:

| What names the tool | What happens after a rename if it is not updated | Blocks the publish |
|---|---|---|
| A shorthand policy rule (`deny: { tools: [...] }`, also in sequences) | The rule stops denying the tool (fail open) | yes |
| A native Cedar `Action::"<name>"` in an environment that moves | The policies fail validation on the new build, so the environment keeps its old build | yes |
| A write allow-list (`writes.tools`) | Writes to the tool are refused | yes |
| A tool kill switch (`<server>/<env>/<name>`) | The switch stops applying (fail open) | yes |
| A Cedar string comparison (`resource.name == "<name>"`) | Depends on the policy: check it by hand | no, warning |
| The server's pinned tools | The tool is no longer pinned | no, warning |
| An overlay profile | The profile no longer lists the tool | no, warning |

A publish with a blocking reference is refused (`422 overlay_rename_referenced`) unless you tick **Also update these
references** (`fixReferences: true` in the API). Then the publish also:

- adds the new name next to the old one in shorthand rules, write allow-lists and kill switches. The old name stays,
  so there is no moment when neither matches; the policy editor later flags it as an unknown tool, and you can remove
  it;
- adds `Action::"new"` next to `Action::"old"` in the native Cedar of environments that move:
  `action == Action::"old"` becomes `action in [Action::"old", Action::"new"]`, and a list gets the new name added. A
  `forbid` then holds whichever build the environment runs (before it moves, after it moves, or after a rollback).
  The changed policies are validated against the new build before anything is published. Validation accepts a former
  name of a tool only in a policy that also names its current name, so a policy that names only the old name still
  fails on the new build. You can remove the old name once no environment runs a build that has it; keeping it is
  harmless. If the old name is used another way (for example `action != Action::"old"`), the reference is not
  updated for you;
- updates overlay profiles in the draft itself.

The reference updates and the publish succeed or fail together: if the publish fails after some references were
updated, those updates are undone.

An organization-level shorthand rule matches tools by name on every server. If another server already has a tool with
the new name, adding it to the rule would deny that tool too, so the reference is not updated for you: change the
rule or pick another name.

Policies and environments managed by `neurouter.yaml` cannot be updated from the console: change them in the file
first. A Cedar rule in an environment that stays on its build (prod without auto-promote) is not changed; that
environment's promotion is held back by the policy check until the rule names the new tool.

### Two people publishing

A publish carries the revision its draft was based on. If another publish happened in between (a revert, a published
suggestion, a config sync), the publish is refused with `409 overlay_conflict`, and the console asks you to review
the newer revision first. Nothing is overwritten silently. This also holds when two publishes based on the same
revision arrive at the same moment, on one replica or several: one wins, the other gets `409 overlay_conflict`.

### Revert and suggestions keep the draft

Reverting to an older revision publishes it as a new revision. Your draft is kept and rebased onto the new revision
(`keepDraft: false` through the API drops it). A revert that renames tools back updates the references the same way as
**Also update these references**, and needs no acknowledgement for risk changes. Publishing an eval suggestion applies only the
suggestion's change on top of the published overlay; the draft is kept too.

## Overlays managed by neurouter.yaml

A server whose `neurouter.yaml` entry names an overlay file (`overlay: overlays/petstore.yaml`) is managed by code.
The console shows a "Managed by code" banner with the file and line. Publish, revert and publishing suggestions are
refused (`409 config_managed`); **Export draft** downloads the full draft or a patch of the changed entries for you to
commit.

Config sync publishes the overlay file only when **the file changed** since the last sync. It never republishes the
file just because the published overlay differs. If a revision was published another way (for example before this
rule existed), config sync reports `overlay_drift` and the console shows it; the next change to the file replaces it.
The first sync of a server whose published overlay came from the console takes it over, and is audited as
`overlay.file_takeover`.

## How fast a publish reaches agents

A published change is live on every replica within about two seconds:

- Each replica drops its cached configuration when it gets the change signal (Postgres `LISTEN/NOTIFY`). If a replica
  missed the signal (its connection dropped), it drops its whole cache when the connection comes back, and every
  cached entry is also checked against the database every two seconds.
- Clients with a listen stream get one `notifications/tools/list_changed` per change. Clients of the 2026-07-28
  protocol may cache `tools/list` for ten seconds.
- Search covers the new build right away: vectors of unchanged tools are reused, and up to 20 changed tools are
  embedded before the build goes live (more are embedded in the background, with keyword search meanwhile).

The impact check (`POST /api/servers/:id/overlay/impact`) names the policy rules that still name a tool only to
members who can read policies (`policies:read`); for others it says that a policy names the tool.

## API

| Endpoint | What it does |
|---|---|
| `GET/PATCH/DELETE /api/servers/:id/overlay/draft` | The shared draft (`If-Match` with its ETag to save); `managedBy` and `fileDrift` for file-managed servers |
| `POST /api/servers/:id/overlay/impact` | What publishing the draft (plus unsaved `ops`) would change: renames and their references, risk changes, environments, acknowledgements needed |
| `POST /api/servers/:id/overlay/publish` | Publish the draft. Body: `message`, `expectedRev`, `acknowledge`, `fixReferences`, `pinTo` |
| `POST /api/servers/:id/overlay/revert` | Publish an older revision. Body: `toRev` (`0`: no overlay), `expectedRev`, `keepDraft` |
| `POST /api/servers/:id/overlay/search-preview` | Search ranks before and after the draft for up to five queries |
| `GET /api/servers/:id/overlay/selectors` | The server's selectors (editor completion) |
| `GET /api/servers/:id/overlay/versions` | Revisions, with the environments that run each one |
| `GET /api/servers/:id/tools/by-key?key=` | A tool by its stable key (latest build, or `environmentId` / `buildId`) |

A publish answers with the new revision and build, every environment and whether it moved (`reason`: `prod_manual`,
`not_selected`, `policy_blocked`), warnings, the references it fixed, and what happened to the draft.

## Audit

Every publish writes an admin audit event with the revision before and after, the overlay changes (up to 200), the
renames (`key`, `from`, `to`), the risk changes, the acknowledgements, the fixed references and the environments:

- `overlay.publish`: a console or API publish;
- `overlay.revert`: a revert (with `toRev`);
- `overlay.suggestion_apply`: a published eval suggestion (with `suggestionId`);
- `overlay.file_sync`, `overlay.file_takeover`: config sync;
- `overlay.draft_discard`: a discarded draft.

Saving the draft is not audited, and neither are validation, previews, impact checks or search previews: none of them
changes what agents see.
