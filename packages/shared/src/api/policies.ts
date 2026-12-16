import * as z from 'zod';
import { DefaultEffect, MAX_CEDAR_TEXT_BYTES, Policy } from '../config/policy.js';
import { ManagedBy } from '../domain/enums.js';
import { ConfigLocation, CursorQuery, Id, IdParams, IsoDateTime, Page, Ref } from './common.js';
import { endpoint } from './endpoint.js';

/**
 * Policy sets (Cedar design §12, §14): one set for the organization and one per environment. Each publish is a new,
 * immutable revision; a revert publishes a copy of an older one. The evaluated set of a call is the built-ins, the
 * org layer and the environment's layer (an environment `permit` never undoes an org `forbid`).
 */

export const PolicyScope = z.enum(['org', 'environment']);
export type PolicyScope = z.infer<typeof PolicyScope>;

export const PolicyRevisionSource = z.enum(['console', 'api', 'file', 'revert', 'migration']);
export type PolicyRevisionSource = z.infer<typeof PolicyRevisionSource>;

/** One validation or lint finding. `policyId` is the layered id (`org:…`, `env:…`) when the finding is about one policy. */
export const PolicyIssue = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.string(),
  message: z.string(),
  policyId: z.string().nullable(),
});
export type PolicyIssue = z.infer<typeof PolicyIssue>;

/** Strict Cedar validation of a layer against one server build's generated schema. */
export const PolicyBuildCheck = z.object({
  serverId: Id,
  serverSlug: z.string(),
  buildId: Id,
  buildHash: z.string(),
  /** Environments of the server pinned to this build. */
  environments: z.array(z.string()),
  errors: z.array(PolicyIssue),
  warnings: z.array(PolicyIssue),
});
export type PolicyBuildCheck = z.infer<typeof PolicyBuildCheck>;

/** One policy of a layer, as compiled. */
export const PolicySummary = z.object({
  id: z.string(),
  /** The name reported to agents and in traces (`policy_trail.detail`). */
  name: z.string(),
  effect: z.enum(['forbid', 'permit']),
  source: z.enum(['shorthand', 'cedar']),
  /**
   * Visible tools of the checked builds the policy can apply to: shorthand by tool names and tags, native Cedar by
   * action types (`getValidRequestEnvsPolicy`; conditions are not evaluated). Null when nothing was checked.
   */
  appliesTo: z.number().int().nonnegative().nullable(),
});
export type PolicySummary = z.infer<typeof PolicySummary>;

export const PolicyValidation = z.object({
  ok: z.boolean(),
  /** The layer compiled to Cedar (shorthand rules first, then the native policies), with layered ids. */
  compiled: z.string(),
  policies: z.array(PolicySummary),
  /** Parse, lint and compile findings (not tied to a build). */
  issues: z.array(PolicyIssue),
  builds: z.array(PolicyBuildCheck),
  checkedAt: IsoDateTime,
});
export type PolicyValidation = z.infer<typeof PolicyValidation>;

/** Whether the server enforces the set (`NEUROUTER_POLICIES`; the Cedar engine decides when on). */
export const PolicyEngineState = z.object({
  enabled: z.boolean(),
  /** Why the published set is not enforced (policies are off on this server); empty when it is. */
  notEnforced: z.array(z.string()),
});
export type PolicyEngineState = z.infer<typeof PolicyEngineState>;

export const PolicyRevisionRow = z.object({
  id: Id,
  rev: z.number().int().min(1),
  source: PolicyRevisionSource,
  message: z.string(),
  hash: z.string(),
  basedOnRev: z.number().int().nullable(),
  defaultEffect: DefaultEffect,
  ruleCount: z.number().int().nonnegative(),
  hasCedar: z.boolean(),
  /** Validation errors recorded at publish (0 for revisions published by migration, before any check). */
  errorCount: z.number().int().nonnegative(),
  createdBy: Ref.nullable(),
  createdAt: IsoDateTime,
});
export type PolicyRevisionRow = z.infer<typeof PolicyRevisionRow>;

export const PolicyRevisionDetail = PolicyRevisionRow.extend({
  shorthand: z.array(Policy),
  cedar: z.string().nullable(),
  validation: PolicyValidation.nullable(),
});
export type PolicyRevisionDetail = z.infer<typeof PolicyRevisionDetail>;

export const PolicySetView = z.object({
  scope: PolicyScope,
  environmentId: Id.nullable(),
  defaultEffect: DefaultEffect,
  managedBy: ManagedBy,
  /** File-managed (neurouter.yaml) and read-only in the console. */
  fileManaged: z.boolean(),
  config: ConfigLocation.nullable(),
  /** The published revision; null before the first publish. */
  published: PolicyRevisionDetail.nullable(),
  /** The published layer checked now against the builds it applies to (the pinned build; for the org, every pinned build). */
  current: PolicyValidation.nullable(),
  engine: PolicyEngineState,
  /**
   * Environments only: the server's latest build was not promoted to this environment because its published policies
   * (org or environment layer) fail validation on it ("policies need attention"). Null: nothing held back.
   */
  promotionBlocked: z.object({ buildId: Id, buildHash: z.string(), errors: z.array(z.string()) }).nullable().optional(),
});
export type PolicySetView = z.infer<typeof PolicySetView>;

/** A new revision of a layer. Fields left out keep the published value; `shorthand: []` / `cedar: null` clear them. */
export const PolicySetPut = z.object({
  defaultEffect: DefaultEffect.optional(),
  shorthand: z.array(Policy).max(500).optional(),
  cedar: z.string().max(MAX_CEDAR_TEXT_BYTES).nullable().optional(),
  message: z.string().max(500).optional(),
  /** Optimistic concurrency: the published rev this change was based on (409 conflict when another publish happened). */
  basedOnRev: z.number().int().min(0).nullable().optional(),
});
export type PolicySetPut = z.infer<typeof PolicySetPut>;

export const PolicyPublishResult = z.object({ status: z.literal('published'), set: PolicySetView, revision: PolicyRevisionRow, warnings: z.array(PolicyIssue) });
export type PolicyPublishResult = z.infer<typeof PolicyPublishResult>;

/**
 * The host's publish gate (`extensions.policies.publishGate`, e.g. four-eyes approval) held the change: nothing was
 * published. `pending.id` names the request on the host; the change is published when it is approved there.
 */
export const PolicyPublishPending = z.object({
  status: z.literal('pending'),
  pending: z.object({ id: z.string().min(1).max(200), message: z.string(), url: z.string().nullable() }),
  set: PolicySetView,
  warnings: z.array(PolicyIssue),
});
export type PolicyPublishPending = z.infer<typeof PolicyPublishPending>;

/** A publish or revert: published, or held by the host's publish gate. */
export const PolicyPublishOutcome = z.union([PolicyPublishResult, PolicyPublishPending]);
export type PolicyPublishOutcome = z.infer<typeof PolicyPublishOutcome>;

/* ------------------------------------------------------------------ drafts (editor) */

/** The content of a layer being edited (a draft or a candidate): fields left out keep the published value. */
export const PolicyContentInput = z.object({
  defaultEffect: DefaultEffect.optional(),
  shorthand: z.array(Policy).max(500).optional(),
  cedar: z.string().max(MAX_CEDAR_TEXT_BYTES).nullable().optional(),
});
export type PolicyContentInput = z.infer<typeof PolicyContentInput>;

/**
 * The editor's draft of a layer (one per set; not validated on save, not enforced). Publishing content equal to the
 * draft removes it.
 */
export const PolicyDraftView = z.object({
  scope: PolicyScope,
  environmentId: Id.nullable(),
  defaultEffect: DefaultEffect,
  shorthand: z.array(Policy),
  cedar: z.string().nullable(),
  /** The published revision the draft started from (0 or null: none). */
  basedOnRev: z.number().int().nullable(),
  /** Another revision was published since the draft started: rebase before publishing. */
  stale: z.boolean(),
  updatedBy: Ref.nullable(),
  updatedAt: IsoDateTime,
});
export type PolicyDraftView = z.infer<typeof PolicyDraftView>;

export const PolicyDraftResult = z.object({ draft: PolicyDraftView.nullable() });
export type PolicyDraftResult = z.infer<typeof PolicyDraftResult>;

export const PolicyDraftPut = PolicyContentInput.extend({
  /** The published rev the edit started from (null: the current one). */
  basedOnRev: z.number().int().min(0).nullable().optional(),
});
export type PolicyDraftPut = z.infer<typeof PolicyDraftPut>;

/* ------------------------------------------------------------------ host features: simulation, analysis */

/** What a simulation or an analysis compares against the published layer. */
export const PolicyCandidate = z.union([
  z.object({ kind: z.literal('draft') }),
  z.object({ kind: z.literal('content'), content: PolicyContentInput }),
  z.object({ kind: z.literal('revision'), rev: z.number().int().min(1) }),
]);
export type PolicyCandidate = z.infer<typeof PolicyCandidate>;

/**
 * "Test against the audit log" (host feature `policies.simulate`): past tool calls of the window that reached the
 * policy step are rebuilt and decided by the published layers and by the candidate.
 */
export const PolicySimulateBody = z.object({
  scope: PolicyScope,
  /** Required for `environment`. */
  environmentId: Id.optional(),
  candidate: PolicyCandidate,
  /** The window: the last N days (default 7). */
  days: z.number().int().min(1).max(90).optional(),
  /** At most this many calls are replayed; above it, calls are sampled (default chosen by the host). */
  rowCap: z.number().int().min(10).max(1_000_000).optional(),
});
export type PolicySimulateBody = z.infer<typeof PolicySimulateBody>;

/** One replayed call in a result bucket. Ids only: arguments stay in the audit log (open the call there). */
export const PolicySimulationSample = z.object({
  auditId: z.string(),
  ts: IsoDateTime,
  environmentId: Id.nullable(),
  toolName: z.string(),
  principal: z.string(),
  before: z.enum(['allow', 'deny', 'uncertain', 'error']),
  after: z.enum(['allow', 'deny', 'uncertain', 'error']),
  /** The policies that decided (deny: the forbids; uncertain: the forbids that might decide). */
  policies: z.array(z.string()),
  /** Why the replay is uncertain (`redacted_args`, `principal_attrs_missing`, …). */
  reasons: z.array(z.string()),
});
export type PolicySimulationSample = z.infer<typeof PolicySimulationSample>;

const SimulationBucket = z.object({
  count: z.number().int().nonnegative(),
  byPolicy: z.array(z.object({ policyId: z.string(), count: z.number().int().nonnegative(), samples: z.array(PolicySimulationSample) })),
});

export const PolicySimulationResult = z.object({
  window: z.object({ from: IsoDateTime, to: IsoDateTime }),
  /** Calls in the window that reached the policy step; `replayed` of them were decided (all, or a sample). */
  calls: z.object({ total: z.number().int().nonnegative(), replayed: z.number().int().nonnegative(), sampleRate: z.number().min(0).max(1), skipped: z.number().int().nonnegative() }),
  unchanged: z.object({ allow: z.number().int().nonnegative(), deny: z.number().int().nonnegative() }),
  allowToDeny: SimulationBucket,
  denyToAllow: SimulationBucket,
  /** Calls whose answer can't be known from the log (redacted arguments, identity not recorded, …): never guessed. */
  uncertain: z.object({ count: z.number().int().nonnegative(), byReason: z.array(z.object({ reason: z.string(), count: z.number().int().nonnegative(), samples: z.array(PolicySimulationSample) })) }),
  notes: z.array(z.string()),
});
export type PolicySimulationResult = z.infer<typeof PolicySimulationResult>;

export const PolicySimulation = z.object({
  id: z.string().min(1).max(200),
  status: z.enum(['queued', 'running', 'done', 'failed']),
  scope: PolicyScope,
  environmentId: Id.nullable(),
  createdBy: Ref.nullable(),
  createdAt: IsoDateTime,
  finishedAt: IsoDateTime.nullable(),
  progress: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).nullable(),
  result: PolicySimulationResult.nullable(),
  error: z.string().nullable(),
});
export type PolicySimulation = z.infer<typeof PolicySimulation>;

/**
 * Formal analysis (host feature `policies.analyze`): properties of the candidate against the published layers, for
 * every well-formed request of the environment's schema. `holds: true` means the property is true:
 * - `equivalent`: the change decides every request as before.
 * - `allows_more`: the change allows some request the published set denies (counterexamples: such requests).
 * - `allows_less`: the change denies some request the published set allows (counterexamples: such requests).
 * - `never_errors`: no policy of the changed set can fail to evaluate.
 */
export const PolicyAnalysisCheck = z.enum(['equivalent', 'allows_more', 'allows_less', 'never_errors']);
export type PolicyAnalysisCheck = z.infer<typeof PolicyAnalysisCheck>;

export const PolicyAnalyzeBody = z.object({
  scope: PolicyScope,
  environmentId: Id.optional(),
  candidate: PolicyCandidate,
  checks: z.array(PolicyAnalysisCheck).min(1).max(4).optional(),
});
export type PolicyAnalyzeBody = z.infer<typeof PolicyAnalyzeBody>;

/** A concrete request the check found (a counterexample): what it allows or denies that the other set doesn't. */
export const PolicyCounterexample = z.object({
  principal: z.string(),
  action: z.string(),
  resource: z.string(),
  context: z.unknown(),
  entities: z.unknown().optional(),
});
export type PolicyCounterexample = z.infer<typeof PolicyCounterexample>;

export const PolicyAnalysis = z.object({
  /** `unavailable`: the host has no analyzer right now (nothing was proven or disproven). */
  status: z.enum(['done', 'unavailable', 'failed']),
  message: z.string().nullable(),
  /** The analyzer (name and versions) when it answered. */
  engine: z.string().nullable(),
  environments: z.array(
    z.object({
      environmentId: Id,
      slug: z.string(),
      serverSlug: z.string(),
      buildHash: z.string(),
      checks: z.array(
        z.object({
          check: PolicyAnalysisCheck,
          /** null: not decided (timeout, unsupported features). */
          holds: z.boolean().nullable(),
          detail: z.string().nullable(),
          counterexamples: z.array(PolicyCounterexample).max(10),
        }),
      ),
    }),
  ),
});
export type PolicyAnalysis = z.infer<typeof PolicyAnalysis>;

export const PolicyRevertBody = z.object({ rev: z.number().int().min(1), message: z.string().max(500).optional() });
export type PolicyRevertBody = z.infer<typeof PolicyRevertBody>;

/** A dry validation: the layer as it would be published (nothing is stored). */
export const PolicyValidateBody = z.object({
  scope: PolicyScope,
  /** Required for `environment`. */
  environmentId: Id.optional(),
  defaultEffect: DefaultEffect.optional(),
  shorthand: z.array(Policy).max(500).optional(),
  cedar: z.string().max(MAX_CEDAR_TEXT_BYTES).nullable().optional(),
});
export type PolicyValidateBody = z.infer<typeof PolicyValidateBody>;

export const CedarSchemaView = z.object({ serverId: Id, buildId: Id, buildHash: z.string(), schema: z.string() });
export type CedarSchemaView = z.infer<typeof CedarSchemaView>;

const RevisionParams = z.object({ id: Id, rev: z.coerce.number().int().min(1) });
const OrgRevisionParams = z.object({ rev: z.coerce.number().int().min(1) });
const BuildParams = z.object({ id: Id, buildId: Id });
const SimulationParams = z.object({ simulationId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/) });

export const policyEndpoints = {
  getEnv: endpoint({
    method: 'GET', path: '/api/environments/:id/policies', kind: 'json', access: ['policies:read'],
    summary: 'The environment policy set: published revision, current validation, engine state', params: IdParams, response: PolicySetView,
  }),
  putEnv: endpoint({
    method: 'PUT', path: '/api/environments/:id/policies', kind: 'json', access: ['policies:write'],
    summary: 'Publish a new revision of the environment policy set (422 policy_invalid with per-build errors; 409 config_managed / conflict)', params: IdParams, body: PolicySetPut, response: PolicyPublishOutcome,
  }),
  envRevisions: endpoint({
    method: 'GET', path: '/api/environments/:id/policies/revisions', kind: 'json', access: ['policies:read'],
    summary: 'Revisions of the environment policy set (newest first)', params: IdParams, query: CursorQuery, response: Page(PolicyRevisionRow),
  }),
  envRevision: endpoint({
    method: 'GET', path: '/api/environments/:id/policies/revisions/:rev', kind: 'json', access: ['policies:read'],
    summary: 'One revision of the environment policy set', params: RevisionParams, response: PolicyRevisionDetail,
  }),
  revertEnv: endpoint({
    method: 'POST', path: '/api/environments/:id/policies/revert', kind: 'json', access: ['policies:write'],
    summary: 'Publish a copy of an older revision (422 policy_invalid when it no longer validates; 409 config_managed)', params: IdParams, body: PolicyRevertBody, response: PolicyPublishOutcome,
  }),
  getOrg: endpoint({
    method: 'GET', path: '/api/policies/org', kind: 'json', access: ['policies:read'],
    summary: 'The organization policy set (applies to every environment)', response: PolicySetView,
  }),
  putOrg: endpoint({
    method: 'PUT', path: '/api/policies/org', kind: 'json', access: ['policies:write'],
    summary: 'Publish a new revision of the organization policy set (validated against every pinned build; 422 policy_invalid)', body: PolicySetPut, response: PolicyPublishOutcome,
  }),
  orgRevisions: endpoint({
    method: 'GET', path: '/api/policies/org/revisions', kind: 'json', access: ['policies:read'],
    summary: 'Revisions of the organization policy set (newest first)', query: CursorQuery, response: Page(PolicyRevisionRow),
  }),
  orgRevision: endpoint({
    method: 'GET', path: '/api/policies/org/revisions/:rev', kind: 'json', access: ['policies:read'],
    summary: 'One revision of the organization policy set', params: OrgRevisionParams, response: PolicyRevisionDetail,
  }),
  revertOrg: endpoint({
    method: 'POST', path: '/api/policies/org/revert', kind: 'json', access: ['policies:write'],
    summary: 'Publish a copy of an older organization revision', body: PolicyRevertBody, response: PolicyPublishOutcome,
  }),
  validate: endpoint({
    method: 'POST', path: '/api/policies/validate', kind: 'json', access: ['policies:read'],
    summary: 'Dry validation of a layer: compiled Cedar, lint, strict validation per server build, "applies to N tools" (nothing stored)', body: PolicyValidateBody, response: PolicyValidation,
  }),
  envDraft: endpoint({
    method: 'GET', path: '/api/environments/:id/policies/draft', kind: 'json', access: ['policies:read'],
    summary: 'The editor draft of the environment policy set (null: none)', params: IdParams, response: PolicyDraftResult,
  }),
  putEnvDraft: endpoint({
    method: 'PUT', path: '/api/environments/:id/policies/draft', kind: 'json', access: ['policies:write'],
    summary: 'Save the editor draft of the environment policy set (not validated, not enforced; 409 config_managed)', params: IdParams, body: PolicyDraftPut, response: PolicyDraftResult,
  }),
  deleteEnvDraft: endpoint({
    method: 'DELETE', path: '/api/environments/:id/policies/draft', kind: 'empty', access: ['policies:write'],
    summary: 'Discard the editor draft of the environment policy set', params: IdParams,
  }),
  orgDraft: endpoint({
    method: 'GET', path: '/api/policies/org/draft', kind: 'json', access: ['policies:read'],
    summary: 'The editor draft of the organization policy set (null: none)', response: PolicyDraftResult,
  }),
  putOrgDraft: endpoint({
    method: 'PUT', path: '/api/policies/org/draft', kind: 'json', access: ['policies:write'],
    summary: 'Save the editor draft of the organization policy set (not validated, not enforced)', body: PolicyDraftPut, response: PolicyDraftResult,
  }),
  deleteOrgDraft: endpoint({
    method: 'DELETE', path: '/api/policies/org/draft', kind: 'empty', access: ['policies:write'],
    summary: 'Discard the editor draft of the organization policy set',
  }),
  simulate: endpoint({
    method: 'POST', path: '/api/policies/simulations', kind: 'json', status: 202, access: ['policies:write'],
    summary: 'Start a replay of past tool calls against a candidate (host feature policies.simulate; 404 feature_unavailable without it)', body: PolicySimulateBody, response: PolicySimulation,
  }),
  simulation: endpoint({
    method: 'GET', path: '/api/policies/simulations/:simulationId', kind: 'json', access: ['policies:read'],
    summary: 'A policy simulation: status, progress and result', params: SimulationParams, response: PolicySimulation,
  }),
  analyze: endpoint({
    method: 'POST', path: '/api/policies/analyze', kind: 'json', access: ['policies:read'],
    summary: 'Formal analysis of a candidate against the published layers (host feature policies.analyze; 404 feature_unavailable without it)', body: PolicyAnalyzeBody, response: PolicyAnalysis,
  }),
  cedarSchema: endpoint({
    method: 'GET', path: '/api/servers/:id/builds/:buildId/cedar-schema', kind: 'json', access: ['policies:read'],
    summary: 'The Cedar schema generated for a server build (editors, `neurouter policy validate --schema`)', params: BuildParams, response: CedarSchemaView,
  }),
} as const;
