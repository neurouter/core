import * as z from 'zod';
import { OverlaySource } from '../domain/enums.js';
import { Diagnostic } from '../domain/tool-model.js';
import { OverlayChange, OverlayPatchOp } from '../overlay/schema.js';
import { CursorQuery, Id, IdParams, IsoDateTime, Page, Ref, TokenEstimate } from './common.js';
import { endpoint } from './endpoint.js';
import { BuildRow } from './specs.js';

/* ------------------------------------------------------------------ overlays (§14.6) */

export const OverlayRevisionRow = z.object({
  id: Id,
  rev: z.number().int().min(1),
  hash: z.string(),
  message: z.string(),
  source: OverlaySource,
  basedOnRev: z.number().int().nullable(),
  createdBy: Ref.nullable(),
  createdAt: IsoDateTime,
  /** Number of tools whose agent-visible definition this revision changed. */
  toolChanges: z.number().int().nonnegative(),
  /** Slugs of the environments that run this revision now (matched by overlay content, newest revision first). */
  environments: z.array(z.string()).default([]),
});
export type OverlayRevisionRow = z.infer<typeof OverlayRevisionRow>;

export const OverlayRevisionDetail = OverlayRevisionRow.extend({ yaml: z.string() });
export type OverlayRevisionDetail = z.infer<typeof OverlayRevisionDetail>;

export const OverlayValidation = z.object({ ok: z.boolean(), diagnostics: z.array(Diagnostic) });
export type OverlayValidation = z.infer<typeof OverlayValidation>;

export const OverlayPreviewCounts = z.object({ toolCount: z.number().int(), visibleCount: z.number().int(), lintScore: z.number().int().min(0).max(100) });
export type OverlayPreviewCounts = z.infer<typeof OverlayPreviewCounts>;

/** Where a file-managed overlay is defined: the `neurouter.yaml` entry and the overlay file it names. */
export const OverlayManagedBy = z.object({ kind: z.literal('file'), path: z.string(), line: z.number().int().nullable(), overlayPath: z.string().nullable() });
export type OverlayManagedBy = z.infer<typeof OverlayManagedBy>;

/** One entry of the draft: where it is (`tools` key or composite name) and its value; `kind: null` when the draft has none. */
export const OverlayDraftEntry = z.object({
  selector: z.string(),
  kind: z.enum(['tool', 'composite']).nullable(),
  value: z.unknown().nullable(),
});
export type OverlayDraftEntry = z.infer<typeof OverlayDraftEntry>;

/** The server's overlay draft. Empty draft = the published YAML (`changeCount: 0`). `etag` is also the `ETag` header. */
export const OverlayDraft = z.object({
  yaml: z.string(),
  basedOnRev: z.number().int().nullable(),
  changeCount: z.number().int().nonnegative(),
  changes: z.array(OverlayChange),
  etag: z.string(),
  validation: OverlayValidation,
  preview: OverlayPreviewCounts,
  /** True when the overlay is file-managed (publish disabled; download and commit instead). Kept one release; read `managedBy`. */
  fileManaged: z.boolean(),
  /** The file that manages the overlay (publish and revert refused; export the draft and commit it), or null. */
  managedBy: OverlayManagedBy.nullable().default(null),
  /**
   * File-managed only: the published revision differs from the overlay file (e.g. published by another path before
   * this check existed). Config sync does not revert it; the next change to the file replaces it.
   */
  fileDrift: z.object({ publishedRev: z.number().int().nullable() }).nullable().default(null),
  updatedAt: IsoDateTime.nullable(),
  updatedBy: Ref.nullable(),
  /** With `?selector=`: that entry of the draft, parsed (`OverlayDraftEntry`). */
  entry: OverlayDraftEntry.optional(),
});
export type OverlayDraft = z.infer<typeof OverlayDraft>;

/**
 * `GET /api/servers/:id/overlay/draft?selector=`: one entry of the draft. `selector` is a key of the overlay's `tools:`
 * (`operationId:getPet`, `GET /pets/{id}`, …), a composite name, or the name a `tools:` entry gives its tool.
 */
export const OverlayDraftQuery = z.object({
  selector: z.string().trim().min(1).max(500).optional().describe('Only this entry of the draft: a tools: key (operationId:getPetById, GET /pets/{id}), a composite name, or a tool name the draft sets.'),
});
export type OverlayDraftQuery = z.infer<typeof OverlayDraftQuery>;

/** Structured ops (comment-preserving AST edits) or a full YAML replacement. Requires `If-Match: <etag>`. */
export const OverlayDraftPatch = z.union([z.object({ ops: z.array(OverlayPatchOp).min(1).max(200) }), z.object({ yaml: z.string().max(2 * 1024 * 1024) })]);
export type OverlayDraftPatch = z.infer<typeof OverlayDraftPatch>;

export const OverlayPublish = z.object({
  message: z.string().min(1).max(500),
  /** Environment ids to pin the new build to; default: the server's dev/qa environments (prod never by default). */
  pinTo: z.array(Id).optional(),
  /**
   * The published revision the draft was based on (0: none yet). A publish from another path in between (revert,
   * suggestion, config sync) answers 409 `overlay_conflict` instead of overwriting it. Absent: not checked.
   */
  expectedRev: z.number().int().min(0).nullable().optional(),
  /** Ids of the impact warnings the author consents to (`OverlayImpact.acknowledgements`); 422 `overlay_ack_required` otherwise. */
  acknowledge: z.array(z.string().max(200)).max(200).optional(),
  /**
   * Also update what still names a renamed tool (shorthand policies, native Cedar `Action::` ids, write allow-lists,
   * kill switches, pinned tools, overlay profiles), published together with the overlay or not at all. Without it, a
   * rename that is still referenced answers 422 `overlay_rename_referenced`.
   */
  fixReferences: z.boolean().optional(),
});
export type OverlayPublish = z.infer<typeof OverlayPublish>;

/** Why an environment did not move to the new build. */
export const EnvironmentNotMovedReason = z.enum(['prod_manual', 'policy_blocked', 'not_selected']);
export const OverlayEnvironmentOutcome = z.object({ id: Id, slug: z.string(), kind: z.string(), moved: z.boolean(), reason: EnvironmentNotMovedReason.optional() });
export type OverlayEnvironmentOutcome = z.infer<typeof OverlayEnvironmentOutcome>;

export const OverlayPublishResult = z.object({
  revision: OverlayRevisionRow,
  build: BuildRow,
  pinnedEnvironments: z.array(z.object({ id: Id, slug: z.string() })),
  /** Every environment of the server: whether it runs the new build now, and why not. */
  environments: z.array(OverlayEnvironmentOutcome).default([]),
  /** Non-blocking findings of the publish (orphaned selectors, string references to a renamed tool, …). */
  warnings: z.array(Diagnostic).default([]),
  /** References updated with `fixReferences` (one line each). */
  fixed: z.array(z.string()).default([]),
  /** The draft after a revert or a suggestion publish: kept and rebased onto the new revision. */
  draft: z.object({ kept: z.boolean(), basedOnRev: z.number().int().nullable() }).nullable().default(null),
});
export type OverlayPublishResult = z.infer<typeof OverlayPublishResult>;

export const OverlayRevert = z.object({
  /** The revision to publish again; 0: no overlay at all (undoes the first publish). */
  toRev: z.number().int().min(0),
  message: z.string().min(1).max(500).optional(),
  /** The published revision the revert is based on (409 `overlay_conflict` when another publish came first). */
  expectedRev: z.number().int().min(0).nullable().optional(),
  /** Keep the current draft and rebase it onto the new revision (default true); false discards it. */
  keepDraft: z.boolean().optional(),
});
export type OverlayRevert = z.infer<typeof OverlayRevert>;

/** `rev` number or `draft`. */
export const OverlayRevRef = z.union([z.literal('draft'), z.coerce.number().int().min(0)]);
export const OverlayDiffQuery = z.object({ from: OverlayRevRef, to: OverlayRevRef });
export type OverlayDiffQuery = z.infer<typeof OverlayDiffQuery>;

export const OverlayDiff = z.object({ fromYaml: z.string(), toYaml: z.string(), toolChanges: z.array(z.object({ toolName: z.string(), fields: z.array(z.string()) })) });
export type OverlayDiff = z.infer<typeof OverlayDiff>;

export const OverlayDownloadQuery = z.object({ rev: z.coerce.number().int().min(1).optional() });

export const OverlayValidateBody = z.object({ serverId: Id, yaml: z.string().max(2 * 1024 * 1024) });
export const OverlayValidateResult = OverlayValidation.extend({ preview: OverlayPreviewCounts.nullable() });
export type OverlayValidateResult = z.infer<typeof OverlayValidateResult>;

/** What the agent sees for one tool: the exact `tools/list` entry and the Python stub. */
export const AgentView = z.object({ mcp: z.record(z.string(), z.unknown()), python: z.string() });
export type AgentView = z.infer<typeof AgentView>;

export const OverlayToolPreviewBody = z.object({ toolName: z.string().min(1), ops: z.array(OverlayPatchOp).max(50).optional() });
export type OverlayToolPreviewBody = z.infer<typeof OverlayToolPreviewBody>;

/** Effective definition with draft (+ ops) applied, a shaped sample and token estimates (A43: bytes / 4). */
export const OverlayToolPreview = z.object({
  agentView: AgentView,
  sample: z.object({ before: z.unknown(), after: z.unknown(), source: z.enum(['mock', 'example']) }),
  tokens: z.object({ definition: TokenEstimate, sampleBefore: TokenEstimate, sampleAfter: TokenEstimate, estimated: z.literal(true) }),
  diagnostics: z.array(Diagnostic),
});
export type OverlayToolPreview = z.infer<typeof OverlayToolPreview>;

/* ------------------------------------------------------------------ impact, search preview, selectors (overlay editor) */

export const OverlayImpactBody = z.object({ ops: z.array(OverlayPatchOp).max(200).optional(), pinTo: z.array(Id).optional() });
export type OverlayImpactBody = z.infer<typeof OverlayImpactBody>;

/** What still names a renamed tool. `blocking`: the publish is refused until it is fixed (`fixReferences`). */
export const RenameReference = z.object({
  kind: z.enum(['policy_shorthand', 'policy_cedar_action', 'policy_cedar_string', 'write_allowlist', 'kill_switch', 'exposure_pinned', 'overlay_profile']),
  blocking: z.boolean(),
  /** One line naming where (`env dev · rule no-delete`, `kill switch petstore/dev/delete_pet`). */
  detail: z.string(),
  environment: z.object({ id: Id, slug: z.string() }).nullable(),
  /** `fixReferences` can update it. */
  fixable: z.boolean(),
});
export type RenameReference = z.infer<typeof RenameReference>;

export const OverlayRename = z.object({ key: z.string(), from: z.string(), to: z.string(), references: z.array(RenameReference) });
export type OverlayRename = z.infer<typeof OverlayRename>;

export const OverlayRiskChange = z.object({
  key: z.string(),
  name: z.string(),
  field: z.enum(['readOnly', 'write', 'destructive', 'idempotent', 'openWorld']),
  from: z.boolean(),
  to: z.boolean(),
  /** One line per effect (policies whose outcome can change, write confirmation, dry runs). */
  effects: z.array(z.string()),
  /** Set when the change needs explicit consent: pass it in `OverlayPublish.acknowledge`. */
  acknowledgement: z.string().nullable(),
});
export type OverlayRiskChange = z.infer<typeof OverlayRiskChange>;

export const OverlayImpact = z.object({
  renames: z.array(OverlayRename),
  riskChanges: z.array(OverlayRiskChange),
  /** Every environment: whether it would move to the published build, and why not. */
  environments: z.array(OverlayEnvironmentOutcome),
  counts: z.object({ before: OverlayPreviewCounts, after: OverlayPreviewCounts }),
  /** A blocking reference exists (publish needs `fixReferences`, or the reference fixed first). */
  blocking: z.boolean(),
  /** Acknowledgement ids a publish must carry. */
  acknowledgements: z.array(z.string()),
  diagnostics: z.array(Diagnostic),
});
export type OverlayImpact = z.infer<typeof OverlayImpact>;

export const OverlaySearchPreviewBody = z.object({
  queries: z.array(z.string().trim().min(1).max(500)).min(1).max(5),
  /** Extra ops on top of the draft (unsaved form edits). */
  ops: z.array(OverlayPatchOp).max(50).optional(),
  /** The tool whose rank is reported (its stable key); absent: only the top results. */
  toolKey: z.string().max(500).optional(),
  environmentId: Id.optional(),
});
export type OverlaySearchPreviewBody = z.infer<typeof OverlaySearchPreviewBody>;

export const SearchPreviewHit = z.object({ key: z.string(), name: z.string(), title: z.string(), score: z.number() });
export const OverlaySearchPreview = z.object({
  /** `keyword` when the embedding model is off or not ready (vectors are not used). */
  mode: z.enum(['hybrid', 'keyword']),
  results: z.array(
    z.object({
      query: z.string(),
      /** 1-based rank of `toolKey` among the results (null: not in the first 25). */
      before: z.number().int().nullable(),
      after: z.number().int().nullable(),
      top: z.array(SearchPreviewHit),
    }),
  ),
  diagnostics: z.array(Diagnostic),
});
export type OverlaySearchPreview = z.infer<typeof OverlaySearchPreview>;

export const OverlaySelector = z.object({ selector: z.string(), kind: z.enum(['operationId', 'path', 'graphql', 'tag', 'all']), detail: z.string() });
export type OverlaySelector = z.infer<typeof OverlaySelector>;

const ServerIdParams = z.object({ id: Id });

export const overlayEndpoints = {
  getDraft: endpoint({
    method: 'GET', path: '/api/servers/:id/overlay/draft', kind: 'json', access: ['tools:read'],
    summary: 'Overlay draft (ETag header = etag); ?selector= adds that tool or composite entry, parsed (entry)', params: ServerIdParams, query: OverlayDraftQuery, response: OverlayDraft,
  }),
  updateDraft: endpoint({
    method: 'PATCH', path: '/api/servers/:id/overlay/draft', kind: 'json', access: ['overlays:write'],
    summary: 'Apply patch ops or replace the draft YAML (If-Match required; 409 draft_conflict; 422 overlay_invalid)', params: ServerIdParams, body: OverlayDraftPatch, response: OverlayDraft,
  }),
  discardDraft: endpoint({
    method: 'DELETE', path: '/api/servers/:id/overlay/draft', kind: 'empty', access: ['overlays:write'],
    summary: 'Discard the draft', params: ServerIdParams,
  }),
  publish: endpoint({
    method: 'POST', path: '/api/servers/:id/overlay/publish', kind: 'json', access: ['overlays:write'],
    summary: 'Publish the draft as a new overlay revision and build (If-Match required; 409 draft_conflict / overlay_conflict / config_managed; 422 build_failed / overlay_rename_referenced / overlay_ack_required)', params: ServerIdParams, body: OverlayPublish, response: OverlayPublishResult,
  }),
  versions: endpoint({
    method: 'GET', path: '/api/servers/:id/overlay/versions', kind: 'json', access: ['tools:read'],
    summary: 'Published overlay revisions (newest first)', params: ServerIdParams, query: CursorQuery, response: Page(OverlayRevisionRow),
  }),
  getVersion: endpoint({
    method: 'GET', path: '/api/overlays/:id', kind: 'json', access: ['tools:read'],
    summary: 'One overlay revision with its YAML', params: IdParams, response: OverlayRevisionDetail,
  }),
  diff: endpoint({
    method: 'GET', path: '/api/servers/:id/overlay/diff', kind: 'json', access: ['tools:read'],
    summary: 'YAML and per-tool diff between two revisions or the draft', params: ServerIdParams, query: OverlayDiffQuery, response: OverlayDiff,
  }),
  revert: endpoint({
    method: 'POST', path: '/api/servers/:id/overlay/revert', kind: 'json', access: ['overlays:write'],
    summary: 'Publish an older revision as a new revision (source: revert; keeps and rebases the draft; 409 overlay_conflict / config_managed)', params: ServerIdParams, body: OverlayRevert, response: OverlayPublishResult,
  }),
  download: endpoint({
    method: 'GET', path: '/api/servers/:id/overlay/download', kind: 'download', access: ['tools:read'],
    summary: 'Download overlay.yaml (text/yaml; latest revision unless ?rev=)', params: ServerIdParams, query: OverlayDownloadQuery,
  }),
  validate: endpoint({
    method: 'POST', path: '/api/overlays/validate', kind: 'json', access: ['tools:read'],
    summary: 'Validate overlay YAML against a server (no side effects)', body: OverlayValidateBody, response: OverlayValidateResult,
  }),
  preview: endpoint({
    method: 'POST', path: '/api/servers/:id/overlay/preview', kind: 'json', access: ['tools:read'],
    summary: 'Preview one tool with the draft (+ ops) applied: agent view, shaped sample, token estimates (allowed in demo)', params: ServerIdParams, body: OverlayToolPreviewBody, response: OverlayToolPreview,
  }),
  impact: endpoint({
    method: 'POST', path: '/api/servers/:id/overlay/impact', kind: 'json', access: ['tools:read'],
    summary: 'What publishing the draft (+ ops) would change: renames and what still names them, risk changes and their effects, environments that would or would not move', params: ServerIdParams, body: OverlayImpactBody, response: OverlayImpact,
  }),
  searchPreview: endpoint({
    method: 'POST', path: '/api/servers/:id/overlay/search-preview', kind: 'json', access: ['tools:read'],
    summary: 'search_tools ranks for up to 5 queries before and after the draft (+ ops), on a temporary build', params: ServerIdParams, body: OverlaySearchPreviewBody, response: OverlaySearchPreview,
  }),
  selectors: endpoint({
    method: 'GET', path: '/api/servers/:id/overlay/selectors', kind: 'json', access: ['tools:read'],
    summary: 'Overlay selectors of the current spec (editor completion): operationIds, METHOD paths, GraphQL fields, tags', params: ServerIdParams, response: z.object({ items: z.array(OverlaySelector) }),
  }),
} as const;
