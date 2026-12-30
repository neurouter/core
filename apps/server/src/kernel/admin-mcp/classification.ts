import type { AdminScopeName } from '@neurouter/shared';

/**
 * The Admin MCP classification (docs/admin-mcp.md, "Which tools exist"): every endpoint of the REST contract either
 * becomes an admin tool, with its class, scope, risk tags and approval target, or is deliberately not exposed, with
 * the reason. A contract test fails when an endpoint has no entry, so a new endpoint ships hidden and CI says so.
 *
 * Class: `R` read, `W` write, `D` destructive or hard to undo. Scope: the admin scope the tool needs (`admin:<scope>`).
 * Approval: the built-in admin policies (`policies.ts`) read the tags and the call's target:
 *  - `D` (and `risk:security`) always need a human approval on the console page;
 *  - `risk:prod-capable` needs one when the target is a prod environment or the whole organization, and the call adds
 *    power (`gated`; turning writes off or disabling a non-prod server never asks);
 *  - `risk:owner-if-prod` asks an owner when the target has prod environments (deleting such a server).
 */

export type AdminClass = 'R' | 'W' | 'D';

export type AdminTag = 'area:keys' | 'area:secrets' | 'risk:destructive' | 'risk:security' | 'risk:prod-capable' | 'risk:owner-if-prod' | 'risk:cost' | 'risk:open-world';

/** How the call's target (`context.target`) is found from its arguments. */
export type TargetRule =
  /** an environment id in this argument */
  | { kind: 'env'; arg: string }
  /** a server id in this argument: prod when any of its environments is prod */
  | { kind: 'server'; arg: string }
  /** an overlay publish or revert on this server: prod when a prod environment follows its builds (auto-promote), or `pinTo` names one */
  | { kind: 'promote'; arg: string }
  /** a new environment: prod when `kind` is prod */
  | { kind: 'newEnv' }
  /** a new server: prod when any of its environments is prod */
  | { kind: 'newServer' }
  /** an API key id: its environment */
  | { kind: 'key'; arg: string }
  /** a policy set: `scope: org` (or an org endpoint) is the organization, else the environment in `arg` */
  | { kind: 'policy'; arg: string; org?: boolean }
  /** the whole organization (counts as prod) */
  | { kind: 'org' }
  /** a suggestion: its server (publish only) */
  | { kind: 'suggestion'; arg: string };

export interface ExposedEndpoint {
  expose: true;
  /** MCP tool name (`verb_noun`). */
  tool: string;
  class: AdminClass;
  scope: AdminScopeName;
  tags?: AdminTag[];
  target?: TargetRule;
  /** For `risk:prod-capable`: whether this call adds power (default: always). */
  gated?: (args: Record<string, unknown>) => boolean;
  /** Extra condition that makes the call security-relevant (`context.target.security`). */
  security?: (args: Record<string, unknown>) => boolean;
  /** In the pinned set of `tools/list` (search exposure). */
  pinned?: boolean;
  /** Agent-facing description (replaces the contract summary). */
  description: string;
  /** Body fields removed from the tool, as dotted paths (write-only secret fields; the agent uses the secret page instead). Refused server-side too. */
  hideArgs?: string[];
  /** Why a GET is not a read, or a non-GET is a read. */
  why?: string;
  /** The answer is one object, never a list (the draft's `changes` would otherwise make it a list of changes). */
  object?: true;
  /** The default answer (overlay `response`): the fields shown unless the call asks for others with `fields`. */
  response?: { include: string[] };
  /** Profiles (API key `profile`) that include the tool. Default: by class (`observer` reads, `builder` and `operator` per area). */
  profiles?: Array<'observer' | 'operator' | 'builder'>;
}

export interface ExcludedEndpoint {
  expose: false;
  reason: string;
  /** Planned for a later release (docs list it as coming). */
  later?: boolean;
}

export type Classification = ExposedEndpoint | ExcludedEndpoint;

const truthy = (v: unknown) => v === true;
/** `args.x`, or `args.body.x` when the compiler kept the body as one argument (a union body). */
export function argOf(args: Record<string, unknown>, name: string): unknown {
  if (args[name] !== undefined) return args[name];
  const body = args.body;
  return body && typeof body === 'object' ? (body as Record<string, unknown>)[name] : undefined;
}

/**
 * Fields of an environment that decide its policies or where its credential goes. Changing one is security-relevant in
 * every environment: a policy publish, or a stored secret sent to another host (the agent could read it there).
 */
export const ENV_SECURITY_FIELDS = ['policies', 'baseUrl', 'allowedHosts', 'allowHttp', 'auth', 'headers'] as const;

/** Whether a value names a deployment variable (`env:NAME`): shared by every environment, so never sent where an agent chooses without approval. */
export function usesEnvRef(v: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (typeof v === 'string') return v.trim().toLowerCase().startsWith('env:');
  if (Array.isArray(v)) return v.some((x) => usesEnvRef(x, depth + 1));
  if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>).some((x) => usesEnvRef(x, depth + 1));
  return false;
}

/** What edit_overlay_draft answers by default (the YAML only with `fields`). */
const DRAFT_SUMMARY = ['basedOnRev', 'changeCount', 'changes', 'etag', 'validation', 'preview', 'managedBy'];

const R = (tool: string, description: string, extra: Partial<ExposedEndpoint> = {}): ExposedEndpoint => ({ expose: true, tool, class: 'R', scope: 'read', description, ...extra });
const W = (tool: string, description: string, extra: Partial<ExposedEndpoint> = {}): ExposedEndpoint => ({ expose: true, tool, class: 'W', scope: 'write', description, ...extra });
const D = (tool: string, description: string, extra: Partial<ExposedEndpoint> = {}): ExposedEndpoint => ({ expose: true, tool, class: 'D', scope: 'write', description, ...extra, tags: ['risk:destructive', ...(extra.tags ?? [])] });
const no = (reason: string, later = false): ExcludedEndpoint => ({ expose: false, reason, ...(later ? { later } : {}) });

const SIGN_IN = 'A person signing in with a browser; never an agent';
const SECRET_PAGE = 'Takes a secret value; agents use request_secret and the console page instead';
const CONSOLE_ONLY = 'Console only: the Admin MCP itself is never configured through the Admin MCP';

/**
 * Every registry key. Keep in registry order within each area. A key missing here fails `classification.test.ts`.
 */
export const CLASSIFICATION: Record<string, Classification> = {
  // ---- auth, me
  'auth.config': no(SIGN_IN),
  'auth.oidcStart': no(SIGN_IN),
  'auth.oidcCallback': no(SIGN_IN),
  'auth.providerStart': no(SIGN_IN),
  'auth.providerCallback': no(SIGN_IN),
  'auth.link': no(SIGN_IN),
  'auth.logout': no(SIGN_IN),
  'me.get': no('Covered by whoami (which also reports the scopes in effect)'),
  'me.badges': no('Console sidebar counts'),
  'me.identity': no('The sign-in identity of a person; whoami covers what an agent needs'),
  'me.entitlements': no('Covered by whoami'),

  // ---- metrics
  'metrics.overview': R('get_metrics_overview', 'Get the organization dashboard: call volume, error rate, latency, readiness, top tools and errors, recent tasks. Use it first when asked how things are going.'),
  'metrics.timeseries': R('get_metrics_timeseries', 'Get one metric (calls, errors, latency, …) as a time series, optionally for one server or environment. Use it to see when a problem started.'),
  'metrics.toolUsage': R('get_tool_usage', 'Get usage of one tool (calls, errors, latency, top callers) by its tool id from list_tools.'),

  // ---- servers
  'servers.list': R('list_servers', 'List the API servers of the organization with their environments and readiness. Start here to find a server id or slug.', { pinned: true }),
  'servers.create': W('create_server', 'Create a server from a spec preview (previewId from preview_spec) or from a spec source, with its environments. Environment auth takes secret references only (secret:NAME); set values with request_secret. A prod environment needs your approval.', { tags: ['risk:prod-capable', 'risk:open-world'], target: { kind: 'newServer' }, security: (a) => usesEnvRef([argOf(a, 'environments'), argOf(a, 'source')]) }),
  'servers.rebuild': W('rebuild_server', 'Compile the current spec and published overlay again (after a Neurouter upgrade). Returns a jobId; wait with get_job.', { target: { kind: 'server', arg: 'id' } }),
  'servers.get': R('get_server', 'Get one server: spec, build, exposure, ops tools, environments.', { pinned: true }),
  'servers.update': W('update_server', 'Change a server: exposure, ops tools, public report, status. Disabling a server that has prod environments needs your approval.', { tags: ['risk:prod-capable'], target: { kind: 'server', arg: 'id' }, gated: (a) => argOf(a, 'status') === 'disabled' }),
  'servers.delete': D('delete_server', 'Delete a server and everything in it (environments, keys, grants, history). Pass confirm = the server slug. Always needs a human approval; an owner approves when it has prod environments.', { tags: ['risk:owner-if-prod'], target: { kind: 'server', arg: 'id' } }),
  'servers.connect': R('get_connect_info', 'Get the MCP URL and ready-to-paste client configuration (Claude Code, Cursor, VS Code, …) for one environment of a server. Keys appear as the NEUROUTER_API_KEY placeholder.'),
  'opsTools.list': R('list_ops_tools', 'List the ops tools (neurouter_*) of a server with their switches and 7-day usage.'),
  'opsTools.set': W('set_ops_tools', 'Switch ops tools (neurouter_*) of a server on or off.', { target: { kind: 'server', arg: 'id' } }),

  // ---- specs, builds
  'specs.list': R('list_spec_revisions', 'List the imported spec revisions of a server, newest first.'),
  'specs.reimport': W('reimport_spec', 'Import the spec of a server again (from its URL, or pasted content). Returns a jobId; wait with get_job. The result lists added, changed and removed operations. Needs your approval when a prod environment follows the server automatically (the new tools would reach it).', { tags: ['risk:open-world', 'risk:prod-capable'], target: { kind: 'promote', arg: 'id' }, security: (a) => usesEnvRef(argOf(a, 'source')) }),
  'specs.get': R('get_spec_revision', 'Get one spec revision with its change summary.'),
  'specs.download': R('get_spec_content', 'Get the original spec text of a revision (large specs are cut at 256 KiB).'),
  'specs.diff': R('diff_spec', 'Compare two spec revisions operation by operation.'),
  'specs.preview': W('preview_spec', 'Compile a spec (URL or pasted content) without creating anything; kept 24 hours. Returns a jobId: wait with get_job, then read operation count, lint findings and proposed tool names with get_spec_preview. Nothing else changes.', { tags: ['risk:open-world'], why: 'scratch: a preview kept 24 h, no configuration changes', hideArgs: ['source.headers'], security: (a) => usesEnvRef(argOf(a, 'source')) }),
  'specs.draft': R('get_spec_preview', 'Get a spec preview: proposed slug, tools, lint findings and auth hint.', { why: 'GET of a scratch object; the console needs servers:write to see it' }),
  'specs.draftUpdate': W('update_spec_preview', 'Change a spec preview before create_server: name, slug, or overlay operations applied to its tools.', { why: 'scratch object' }),
  'specs.cancelPreview': W('discard_spec_preview', 'Discard a spec preview.', { why: 'scratch object, not destructive' }),
  // ---- MCP upstreams (docs/mcp-upstreams.md)
  'mcpUpstreams.sync': W('sync_mcp_upstream', 'Take a snapshot of an MCP server now: its tools are compared with the last build and the changes classified. Returns a jobId; wait with get_job. Environments that follow builds take what the sync settings allow; prod never changes without a review.', { tags: ['risk:open-world', 'risk:prod-capable'], target: { kind: 'promote', arg: 'id' } }),
  'mcpUpstreams.get': R('get_mcp_upstream', 'Get an MCP upstream: protocol, last sync, per-environment drift, and tools waiting for a review.'),
  'mcpUpstreams.update': W('update_mcp_upstream', 'Change how an MCP upstream syncs: interval, which changes environments take without review, transport, annotation trust, source environment. Needs your approval when it trusts the server\'s own annotations, takes every change without review, or changes the source environment.', { target: { kind: 'server', arg: 'id' }, security: (a) => argOf(a, 'annotationTrust') === 'trust' || (argOf(a, 'sync') as { accept?: unknown } | undefined)?.accept === 'all' || argOf(a, 'sourceEnvironmentId') !== undefined }),
  'mcpUpstreams.accept': W('accept_mcp_upstream_build', 'Accept a reviewed build of an MCP upstream for some environments, after a sync held it (for example, a tool whose risk rose). Always needs your approval.', { tags: ['risk:security'], target: { kind: 'server', arg: 'id' } }),
  'mcpUpstreams.authDiscovery': R('get_mcp_upstream_auth', 'Get the OAuth discovery of an MCP-upstream environment: resource, authorization server, registration and whether it changed.'),
  'mcpUpstreams.authRefresh': W('refresh_mcp_upstream_auth', 'Run the OAuth discovery of an MCP-upstream environment again. A changed authorization server is only proposed; accepting it is a separate, approved step.', { tags: ['risk:open-world'], target: { kind: 'env', arg: 'id' } }),
  'mcpUpstreams.acceptIssuer': W('accept_mcp_upstream_issuer', 'Accept a changed authorization server for an MCP-upstream environment (Neurouter registers again; users sign in again). Always needs your approval.', { tags: ['risk:security'], target: { kind: 'env', arg: 'id' } }),
  'mcpUpstreams.sharedConnect': no('Connects an account in a person\'s browser (the shared upstream sign-in); the console does it'),
  'mcpUpstreams.sharedDisconnect': D('disconnect_mcp_upstream_shared', 'End the shared OAuth connection of an MCP-upstream environment; calls stop until an admin connects again in the console. Always needs a human approval.', { tags: ['risk:security'], target: { kind: 'env', arg: 'id' } }),
  'mcpUpstreams.connections': R('list_mcp_upstream_connections', 'List who is connected to an MCP upstream (per-user and shared sign-ins, with their scopes; never tokens).'),
  'mcpUpstreams.revokeConnection': D('revoke_mcp_upstream_connection', 'Sign a member out of an MCP upstream (deletes their sign-in and sessions). Always needs a human approval.', { tags: ['risk:security'], target: { kind: 'env', arg: 'id' } }),

  'builds.list': R('list_builds', 'List the builds of a server, newest first (did a rebuild change the tools?).'),
  'builds.get': R('get_build', 'Get one build with its diagnostics, lint report and orphaned overlay keys.'),
  'builds.stubs': R('get_python_stubs', 'Get the Python stubs (.pyi) agents see in code mode for one build.'),

  // ---- tools
  'tools.list': R('list_tools', 'List the tools of a server build (default: the latest), with write marks and visibility.'),
  'tools.get': R('get_tool', 'Get one tool as the agent sees it: description, input schema, risk marks, overlay changes.', { pinned: true }),
  'tools.search': R('search_api_tools', 'Run search_tools against one server as an agent would, to check which tools a query finds.'),
  'tools.diff': R('diff_tool', 'Compare the agent-visible definition of a tool with another build.'),
  'tools.searchAll': R('search_all_tools', 'Keyword search across the latest builds of every server.'),
  'tools.byKey': R('get_tool_by_key', 'Get one tool by its stable key (it survives renames) in an environment\'s build, default the latest, with its former names.'),

  // ---- overlays
  'overlays.getDraft': R('get_overlay_draft', 'Get the overlay draft of a server as YAML, with its changes from the published overlay and validation. With selector (a tools: key such as operationId:getPetById, a composite name, or a tool name the draft sets) only that entry, parsed, with the change count. edit_overlay_draft and publish_overlay need no etag.', { object: true }),
  'overlays.updateDraft': W('edit_overlay_draft', 'Change the overlay draft of a server with patch ops (applied to the draft as it is now) or new YAML (replaces the whole draft: read it first with get_overlay_draft). Answers the changes, change count, validation and preview counts, not the YAML (fields: ["yaml"] returns it). Drafts are not served until published. A tool\'s response limits are the op field `response` ({include, exclude, redact, flatten, maxItems, maxBytes, strict}: strict makes include the most a call returns); a GraphQL tool\'s selection is `graphql` ({selection}). Composites: set_composite takes the script and calls (the tools it calls; a hidden tool listed there is callable from that composite only), remove_composite; set_lib / unset_lib set the Python code put before every composite script.', { object: true, response: { include: DRAFT_SUMMARY } }),
  'overlays.discardDraft': W('discard_overlay_draft', 'Discard the overlay draft of a server.'),
  'overlays.publish': W('publish_overlay', 'Publish the overlay draft as a new revision and build. Needs your approval when a prod environment follows the server automatically or pinTo names one.', { tags: ['risk:prod-capable'], target: { kind: 'promote', arg: 'id' } }),
  'overlays.versions': R('list_overlay_versions', 'List the published overlay revisions of a server, newest first.'),
  'overlays.getVersion': R('get_overlay_version', 'Get one published overlay revision with its YAML.'),
  'overlays.diff': R('diff_overlay', 'Compare two overlay revisions, or a revision with the draft, as YAML and per tool.'),
  'overlays.revert': W('revert_overlay', 'Publish an older overlay revision as a new revision. Same approval rule as publish_overlay.', { tags: ['risk:prod-capable'], target: { kind: 'promote', arg: 'id' } }),
  'overlays.download': R('get_overlay_yaml', 'Get overlay.yaml of a server (latest revision unless rev is given).'),
  'overlays.validate': R('validate_overlay', 'Check overlay YAML against a server without saving anything: diagnostics and the resulting tools.', { why: 'POST without side effects' }),
  'overlays.impact': R('check_overlay_impact', 'Before publish_overlay: what publishing the draft (plus extra ops) would change: renamed tools and the policies, allow-lists and kill switches that still name them, risk changes, and which environments would move to the new build and why the others would not.', { why: 'POST without side effects' }),
  'overlays.searchPreview': R('preview_overlay_search', 'Rank up to five search queries before and after the draft (plus extra ops) on a temporary build, to check a rename or description change helps agents find the tool. Limited to 30 a minute per organization.', { why: 'POST without side effects (a temporary build, deleted after)', tags: ['risk:cost'] }),
  'overlays.selectors': R('list_overlay_selectors', 'List the selectors an overlay can target in the current spec: operationIds, METHOD paths, GraphQL fields and tags.'),
  'overlays.preview': R('preview_overlay_tool', 'Preview one tool with the draft (plus extra ops) applied: what the agent sees, a shaped sample, a token estimate.', { why: 'POST without side effects' }),

  // ---- environments
  'environments.list': R('list_environments', 'List the environments of a server (dev, qa, prod and the built-in mock) with their write switches and auth (references only).', { pinned: true }),
  'environments.create': W('create_environment', 'Create an environment of a server (read-only by default). Auth takes secret references only (secret:NAME); set values with request_secret. A prod environment needs your approval, and so does a deployment variable reference (env:NAME).', { tags: ['risk:prod-capable'], target: { kind: 'newEnv' }, security: (a) => usesEnvRef([argOf(a, 'auth'), argOf(a, 'headers')]) }),
  'environments.get': R('get_environment', 'Get one environment: base URL, auth (references only), writes, limits, discovery, policies state.'),
  'environments.update': W('update_environment', 'Change an environment: base URL, auth (references only), headers, limits, discovery. Changing a prod environment needs your approval, and so does, in any environment, changing its policies or where it sends its credential (base URL, allowed hosts, plain HTTP, auth, headers).', { tags: ['risk:prod-capable'], target: { kind: 'env', arg: 'id' }, security: (a) => ENV_SECURITY_FIELDS.some((k) => argOf(a, k) !== undefined) }),
  'environments.delete': D('delete_environment', 'Delete an environment with its keys and grants. Pass confirm = the environment slug. Always needs a human approval.', { target: { kind: 'env', arg: 'id' } }),
  'environments.setWrites': W('set_environment_writes', 'Turn writes on or off for a whole environment. Turning writes on in prod needs your approval; turning them off never does.', { tags: ['risk:prod-capable'], target: { kind: 'env', arg: 'id' }, gated: (a) => truthy(argOf(a, 'enabled')) }),
  'environments.setToolWrite': W('set_tool_write', 'Allow or stop one write tool in one environment. Allowing it in prod needs your approval; stopping it never does.', { tags: ['risk:prod-capable'], target: { kind: 'env', arg: 'id' }, gated: (a) => truthy(argOf(a, 'enabled')) }),
  'environments.pinBuild': W('pin_build', 'Pin an environment to a build. Needs your approval in prod, and always when acknowledgePolicyErrors is true.', { tags: ['risk:prod-capable'], target: { kind: 'env', arg: 'id' }, security: (a) => truthy(argOf(a, 'acknowledgePolicyErrors')) }),
  'environments.setSecret': no(SECRET_PAGE),
  'environments.deleteSecret': D('delete_secret', 'Delete a stored secret of an environment. Calls that use secret:NAME fail until it is set again. Always needs a human approval.', { scope: 'secrets', tags: ['area:secrets', 'risk:destructive'], target: { kind: 'env', arg: 'id' } }),
  'environments.test': R('test_environment', 'Check an environment works: a health probe, or one real call of a read tool (writes are refused).', { why: 'POST that only reads (writes refused by the endpoint)' }),
  'environments.resetMock': W('reset_mock', 'Reseed the data of a mock environment.', { target: { kind: 'env', arg: 'id' } }),
  'environments.testDraft': W('test_preview_connection', 'Test a base URL and credential reference for a spec preview before create_server.', { why: 'scratch: tests a preview, changes nothing', tags: ['risk:open-world'] }),
  'environments.detectLogin': R('detect_login', 'Find sign-in calls in the build of an environment (candidates for per-user sign-in).'),
  'environments.customers': R('list_customers', 'List the customers who connected to an environment open to customers.'),
  'environments.customerSignOut': no('Customer access management comes in a later release', true),
  'environments.customerBlock': no('Customer access management comes in a later release', true),
  'environments.connectUpstream': no('Browser navigation to an API sign-in page; a later release links it for the user', true),
  'writeSwitches.get': R('get_write_switches', 'Get the write switches of a server: every write tool × every environment.'),

  // ---- policies
  'policies.getEnv': R('get_environment_policies', 'Get the published policy set of an environment, its validation and engine state.'),
  'policies.putEnv': W('publish_environment_policies', 'Publish a new revision of an environment policy set. Always needs a human approval; under four-eyes the result is pending until another admin approves it in the console.', { tags: ['risk:security'], target: { kind: 'policy', arg: 'id' } }),
  'policies.envRevisions': R('list_environment_policy_revisions', 'List the revisions of an environment policy set, newest first.'),
  'policies.envRevision': R('get_environment_policy_revision', 'Get one revision of an environment policy set.'),
  'policies.revertEnv': W('revert_environment_policies', 'Publish a copy of an older revision of an environment policy set. Always needs a human approval.', { tags: ['risk:security'], target: { kind: 'policy', arg: 'id' } }),
  'policies.getOrg': R('get_org_policies', 'Get the published organization policy set (applies to every environment).'),
  'policies.putOrg': W('publish_org_policies', 'Publish a new revision of the organization policy set. Always needs a human approval; under four-eyes the result is pending until another admin approves it.', { tags: ['risk:security'], target: { kind: 'org' } }),
  'policies.orgRevisions': R('list_org_policy_revisions', 'List the revisions of the organization policy set, newest first.'),
  'policies.orgRevision': R('get_org_policy_revision', 'Get one revision of the organization policy set.'),
  'policies.revertOrg': W('revert_org_policies', 'Publish a copy of an older organization policy revision. Always needs a human approval.', { tags: ['risk:security'], target: { kind: 'org' } }),
  'policies.validate': R('validate_policies', 'Validate a policy set without saving it: compiled Cedar, lint, strict validation per server build, which calls it applies to.', { why: 'POST without side effects' }),
  'policies.envDraft': R('get_environment_policy_draft', 'Get the saved draft of an environment policy set (null: none).'),
  'policies.putEnvDraft': W('save_environment_policy_draft', 'Save a draft of an environment policy set. Drafts are not enforced; publish with publish_environment_policies.'),
  'policies.deleteEnvDraft': W('discard_environment_policy_draft', 'Discard the draft of an environment policy set.'),
  'policies.orgDraft': R('get_org_policy_draft', 'Get the saved draft of the organization policy set (null: none).'),
  'policies.putOrgDraft': W('save_org_policy_draft', 'Save a draft of the organization policy set. Drafts are not enforced.'),
  'policies.deleteOrgDraft': W('discard_org_policy_draft', 'Discard the draft of the organization policy set.'),
  'policies.simulate': R('simulate_policy', 'Replay past tool calls against a candidate policy set (a draft or Cedar text) to see what it would have allowed, needed approval for, or forbidden. Returns a simulation id; read it with get_policy_simulation. Plan feature.', { why: 'POST that computes; changes no configuration (the console still needs policies:write)' }),
  'policies.simulation': R('get_policy_simulation', 'Get a policy simulation: status, progress and the result per policy.'),
  'policies.analyze': R('analyze_policy', 'Formally compare a candidate policy set with the published one (what it newly allows or forbids). Plan feature.', { why: 'POST without side effects' }),
  'policies.cedarSchema': R('get_cedar_schema', 'Get the Cedar schema of a server build: the actions, tags and attributes policies can use.'),

  // ---- keys, OAuth
  'keys.list': R('list_api_keys', 'List the API keys of the organization (never their tokens), with server, environment, scopes and last use.'),
  'keys.create': W('create_api_key', 'Create an API key bound to one server and environment. The token never reaches the chat: the result has a one-time reveal link for you to open in Neurouter. tools:write or code:run on prod needs your approval.', { scope: 'keys', tags: ['area:keys', 'risk:prod-capable'], target: { kind: 'env', arg: 'environmentId' }, gated: (a) => { const s = argOf(a, 'scopes'); return Array.isArray(s) && s.some((x) => x === 'tools:write' || x === 'code:run'); } }),
  'keys.update': W('rename_api_key', 'Rename an API key.', { scope: 'keys', tags: ['area:keys'] }),
  'keys.revoke': D('revoke_api_key', 'Revoke an API key; clients using it stop working at once. Check lastUsedAt with list_api_keys first. Always needs a human approval.', { scope: 'keys', tags: ['area:keys', 'risk:security'], target: { kind: 'key', arg: 'id' } }),
  'oauthClients.list': R('list_oauth_clients', 'List the OAuth clients (agents) that registered with Neurouter.'),
  'oauthClients.block': D('block_oauth_client', 'Block an OAuth client in the organization and revoke its tokens. Always needs a human approval.', { scope: 'keys', tags: ['area:keys', 'risk:security'], target: { kind: 'org' } }),
  'oauthClients.unblock': W('unblock_oauth_client', 'Unblock an OAuth client. Always needs a human approval.', { scope: 'keys', tags: ['area:keys', 'risk:security'], target: { kind: 'org' } }),
  'oauthGrants.list': R('list_oauth_grants', 'List what users granted OAuth clients, per environment, with last use.'),
  'oauthGrants.revoke': D('revoke_oauth_grant', 'Revoke a grant and its tokens. Always needs a human approval.', { scope: 'keys', tags: ['area:keys', 'risk:security'], target: { kind: 'org' } }),

  // ---- traces, audit
  'tasks.list': R('list_tasks', 'List agent tasks (traces), newest first, filtered by server, environment, tool, errors and time. Start here to investigate a failing tool.', { pinned: true }),
  'tasks.get': R('get_task', 'Get one task with its timeline of calls.'),
  'tasks.events': R('list_task_events', 'Page through the timeline of a long task.'),
  'calls.get': R('get_call', 'Get one tool call by its audit id: arguments (redacted), upstream status, error and policy trail.', { pinned: true }),
  'scripts.get': R('get_script_run', 'Get one code-mode script run with its phases, planned changes and inner calls.'),

  // ---- inbox
  'inbox.summary': R('get_inbox_summary', 'Get the counts of open and new needs and issues agents reported.'),
  'inbox.list': R('list_tool_inbox', 'List the needs and issues reported for one tool.'),
  'inbox.needGroups': R('list_needs', 'List groups of unmet needs agents reported (things they could not do).'),
  'inbox.needGroup': R('get_need_group', 'Get one need group with its reports.'),
  'inbox.triageNeedGroup': W('triage_need_group', 'Set the status or note of a need group.'),
  'inbox.mergeNeedGroups': W('merge_need_groups', 'Merge a need group into another.'),
  'inbox.splitNeed': W('split_need', 'Move one report into a new need group.'),
  'inbox.issues': R('list_issues', 'List the tool problems agents reported.'),
  'inbox.issue': R('get_issue', 'Get one reported issue with the failing call and its task.'),
  'inbox.triageIssue': W('triage_issue', 'Set the status or note of a reported issue.'),
  'inbox.exportNeedMarkdown': R('export_need_markdown', 'Get a need group as Markdown (to paste in a ticket).'),
  'inbox.exportIssueMarkdown': R('export_issue_markdown', 'Get an issue as Markdown (to paste in a ticket).'),

  // ---- approvals
  'approvals.get': R('get_approval', 'Get an approval request: what it covers, who may approve, the decisions so far. Agents can never approve.'),
  'approvals.decide': no('An agent never approves anything: approvals are decided by people in the console'),

  // ---- evals, readiness, suggestions
  'evals.suites': R('list_eval_suites', 'List the eval suite versions of a server.'),
  'evals.generateSuite': W('generate_eval_suite', 'Generate a draft eval suite with the configured model. Costs model tokens (roughly 20–60k for a typical API) on your model key. Returns a jobId; wait with get_job.', { tags: ['risk:cost'], target: { kind: 'server', arg: 'id' } }),
  'evals.suite': R('get_eval_suite', 'Get an eval suite with its tasks.'),
  'evals.updateTask': W('update_eval_task', 'Edit or disable a task of a draft suite.'),
  'evals.createTask': W('add_eval_task', 'Add a task to a draft suite.'),
  'evals.freezeSuite': W('freeze_eval_suite', 'Freeze a suite as the regression set (no more edits).'),
  'evals.runs': R('list_eval_runs', 'List eval runs, newest first.'),
  'evals.createRun': W('start_eval_run', 'Start an eval run of a suite against an environment (mock or non-prod). Call estimate_eval_run first with the same arguments. Costs model tokens per task attempt (plus one short claim-labelling call per attempt unless claims is false) and counts toward the eval meter; the result states the estimate (attempts and tokens, from the suite\'s last runs). stressTest: true adds attempts with a silent failure injected in the mock (a list that quietly returns half, a write that quietly does nothing) to see whether the agent notices; mock environments only, off by default. Lists are cut on OpenAPI, GraphQL and MCP-server mocks; writes are dropped only on OpenAPI mocks (the others keep no state).', { tags: ['risk:cost'] }),
  'evals.estimateRun': R('estimate_eval_run', 'Estimate an eval run before start_eval_run: same arguments, nothing starts. Returns attempts, model calls and tokens (agent, judge, claim labels, stress test) per model, from the suite\'s last runs when there are any. Tokens only, no prices. Call it before every start_eval_run and tell the person the estimate.', { why: 'POST that computes; changes nothing' }),
  'evals.compare': R('compare_eval_runs', 'Compare two eval runs of the same server task by task.'),
  'evals.run': R('get_eval_run', 'Get an eval run with its score, matrix and task results.'),
  'evals.runTasks': R('list_eval_run_tasks', 'List the task results of an eval run, filtered.'),
  'evals.taskRun': R('get_task_run', 'Get one eval attempt with its assertions, judge verdict and transcript.'),
  'evals.cancelRun': W('cancel_eval_run', 'Cancel a queued or running eval run.'),
  'readiness.get': R('get_readiness', 'Get the agent-readiness of a server (lint-only until an eval run exists).'),
  'suggestions.list': R('list_suggestions', 'List the fix suggestions of an eval run.'),
  'suggestions.search': R('search_suggestions', 'Find fix suggestions by server, tool and status.'),
  'suggestions.get': R('get_suggestion', 'Get one fix suggestion with its verify run and affected tasks.'),
  'suggestions.verify': W('verify_suggestion', 'Run the affected eval tasks, plus unseen (held-out) tasks, on a temporary build with the suggestion applied; the suggestion then reads Proven, Made it worse or Not clear yet. A held-out task that seems to break (passed every attempt before, fails every attempt after) is run 4 more times per model and mode on both builds before it counts, so verify can cost more than its first run. Costs model tokens.', { tags: ['risk:cost'] }),
  'suggestions.estimateTasks': R('estimate_suggestion_tasks', 'Estimate generate_suggestion_tasks before calling it: tokens for writing 5 test tasks for the suggestion\'s tools and for running them twice, plus maxTotalTokens: the worst case if new tasks seem to break and are run again. Tokens only, no prices.', { why: 'POST that computes; changes nothing' }),
  'suggestions.generateTasks': W('generate_suggestion_tasks', 'Write 5 test tasks for the suggestion\'s tools (when few unseen tasks use them), add them to the suite as unseen tasks, run them on the published build and on the suggestion, and update the suggestion\'s result. Call estimate_suggestion_tasks first. Costs model tokens. Returns a jobId; wait with get_job.', { tags: ['risk:cost'] }),
  'suggestions.apply': W('apply_suggestion', 'Write a suggestion into the overlay draft, or publish it (publish: true follows the publish_overlay approval rule).', { tags: ['risk:prod-capable'], target: { kind: 'suggestion', arg: 'id' }, gated: (a) => truthy(argOf(a, 'publish')) }),
  'suggestions.dismiss': W('dismiss_suggestion', 'Dismiss a fix suggestion.'),

  // ---- audit
  'audit.list': R('list_audit', 'Search the audit log: tool calls and admin changes, by server, environment, tool, decision, user, time.', { pinned: true }),
  'audit.export': no('Bulk download (up to 100k rows); list_audit pages through the same rows', true),
  'audit.verify': R('verify_audit_chain', 'Verify the audit hash chain and checkpoints. Returns a jobId; wait with get_job.', { why: 'POST that computes; changes no configuration' }),
  'audit.status': R('get_audit_status', 'Get the health of the audit writer (degraded when writes fail or back up).'),
  'audit.get': R('get_audit_event', 'Get one audit event with its policy trail and chain hashes.'),

  // ---- settings
  'settings.get': R('get_settings', 'Get the organization settings (secret values are never included).'),
  'settings.update': W('update_settings', 'Change organization settings by section. Model keys and the webhook secret are not accepted here. Changes to code mode, audit or retention need your approval.', { tags: ['risk:prod-capable'], target: { kind: 'org' }, gated: (a) => argOf(a, 'codeMode') !== undefined || argOf(a, 'audit') !== undefined || argOf(a, 'retention') !== undefined, hideArgs: ['models.anthropicKey', 'models.apiKeys', 'audit.export.webhookSecret'] }),
  'settings.identity': no('IdP group mapping decides approval eligibility; read access comes in a later release', true),
  'settings.updateIdentity': no('Changes IdP group mapping, which decides approval eligibility and Cedar groups: an escalation path'),
  'settings.testModel': no('Same as test_model_provider'),
  'modelProviders.list': R('list_model_providers', 'List the model providers (keys show as configured, never their value).'),
  'modelProviders.create': no(SECRET_PAGE, true),
  'modelProviders.update': no(SECRET_PAGE, true),
  'modelProviders.delete': no('Deleting a provider key comes in a later release', true),
  'modelProviders.test': W('test_model_provider', 'Make one tiny model call with a provider key to check it works. Costs a few tokens.', { why: 'POST that calls the model; changes no configuration', tags: ['risk:cost'] }),
  'telemetry.test': no('Comes in a later release', true),
  'killSwitches.list': R('list_kill_switches', 'List the active kill switches.'),
  'killSwitches.set': W('set_kill_switch', 'Stop everything, all writes, or code mode for the organization, a server, an environment or a tool, at once. Never needs an approval: it only takes power away.'),
  'killSwitches.clear': W('clear_kill_switch', 'Clear a kill switch. Always needs a human approval.', { tags: ['risk:security'], target: { kind: 'org' } }),
  'config.status': R('get_config_status', 'Get the neurouter.yaml sync status (which settings a file manages).'),
  'config.reload': no('Comes in a later release', true),
  'config.export': R('export_config', 'Export the current configuration as neurouter.yaml (secret references only).'),
  'config.validate': R('validate_config', 'Validate a neurouter.yaml without applying it.', { why: 'POST without side effects' }),
  'system.info': R('get_system_info', 'Get the Neurouter version, database, executor and search engine state.'),

  // ---- tenants, members, invites
  'tenants.list': no('The token is bound to one organization'),
  'tenants.switch': no('The token is bound to one organization'),
  'members.list': R('list_members', 'List the members of the organization with their roles (read only: roles are changed in the console).'),
  'members.update': no('Role changes are an escalation path: console only'),
  'members.remove': no('Member removal is console only'),
  'members.invites': R('list_invites', 'List the invites of the organization (pending first).'),
  'members.invite': no('Invites come later, behind admin:members, a human approval and the reveal page', true),
  'members.revokeInvite': no('Comes later with admin:members', true),
  'invites.preview': no(SIGN_IN),
  'invites.accept': no(SIGN_IN),

  // ---- jobs, events, public
  'jobs.get': no('Wrapped by get_job, which waits for the job'),
  'events.stream': no('Server-sent events; agents poll with get_job and list_tasks'),
  'public.report': no('Public page, no organization context'),
  'public.badge': no('Public image'),

  // ---- Admin MCP itself
  'adminMcp.get': no(CONSOLE_ONLY),
  'adminMcp.update': no(CONSOLE_ONLY),
  'adminMcp.createKey': no('Admin keys are created only in the console, never by an agent'),
  'adminMcp.revokeKey': no(CONSOLE_ONLY),
  'adminMcp.revokeGrant': no(CONSOLE_ONLY),
  'adminMcp.emergencyStop': no(CONSOLE_ONLY),
  'adminMcp.openapi': no('The document the Admin MCP is compiled from'),
  'secretRequests.create': W('request_secret', 'Ask the user to enter a secret value in Neurouter. Your client opens the page (or show the user the link); the value never passes through the chat. Repeat the call: pending answers the link again, set returns the reference secret:NAME.', { scope: 'secrets', tags: ['area:secrets'], target: { kind: 'env', arg: 'environmentId' }, pinned: true }),
  'secretRequests.get': no('The secret page itself (the user who started the request)'),
  'keyReveals.get': no('The reveal page itself (the user whose agent created the key)'),
  'keyReveals.reveal': no('Shows a token: only to the user, in the console'),
};

/**
 * Hand-written admin tools (no single endpoint behind them). They are operations of the generated document
 * (`/_admin/...`) and go through the same pipeline as every other admin tool.
 */
export const VIRTUAL_TOOLS: Record<string, ExposedEndpoint & { method: 'POST'; path: string; summary: string }> = {
  whoami: { ...R('whoami', 'Who you act as: the user, their role, the organization, your client, the scopes in effect (granted ∩ the organization ceiling) and the plan. Call it first.'), pinned: true, method: 'POST', path: '/_admin/whoami', summary: 'The user and scopes the agent acts with' },
  get_job: { ...R('get_job', 'Wait for a background job (spec import, preview, rebuild, suite generation, audit verify) for up to waitSeconds (max 25) and return its status, progress and result. Call again while it runs.'), pinned: true, method: 'POST', path: '/_admin/jobs/{id}/wait', summary: 'Wait for a job' },
  rotate_api_key: { ...W('rotate_api_key', 'Rotate an API key: create a new key with the same server, environment, scopes, profile and rate limit, and return its one-time reveal link. The old key keeps working; once the user confirms the new one is in place, revoke the old one with revoke_api_key.'), scope: 'keys', tags: ['area:keys', 'risk:prod-capable'], target: { kind: 'key', arg: 'id' }, method: 'POST', path: '/_admin/keys/{id}/rotate', summary: 'Rotate an API key' },
};

export function isExposed(c: Classification | undefined): c is ExposedEndpoint {
  return !!c && c.expose;
}

/** registry key → classification of the tool, by tool name (generated and hand-written). */
export function exposedTools(extra: Record<string, Classification> = {}): Map<string, { key: string; c: ExposedEndpoint }> {
  const out = new Map<string, { key: string; c: ExposedEndpoint }>();
  for (const [key, c] of Object.entries({ ...CLASSIFICATION, ...extra })) if (isExposed(c)) out.set(c.tool, { key, c });
  for (const [name, c] of Object.entries(VIRTUAL_TOOLS)) out.set(name, { key: `admin.${name}`, c });
  return out;
}

/** Tags the tool carries in the build (scope area, class, risk). */
export function toolTags(c: ExposedEndpoint): string[] {
  const tags = new Set<string>([`class:${c.class}`, `scope:${c.scope}`, ...(c.tags ?? [])]);
  if (c.class === 'D') tags.add('risk:destructive');
  if (c.scope === 'keys') tags.add('area:keys');
  if (c.scope === 'secrets') tags.add('area:secrets');
  return [...tags].sort();
}
