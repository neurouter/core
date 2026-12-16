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

/** What the server's engine does with the set (`NEUROUTER_POLICY_ENGINE`). */
export const PolicyEngineState = z.object({
  mode: z.enum(['legacy', 'shadow', 'cedar']),
  /** Parts of the published sets this engine does not enforce (native Cedar and `defaultEffect: deny` need `cedar`). */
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
  /** `features.cedarAuthoring`: native Cedar, the org layer and `defaultEffect: deny` can be published. */
  cedarAuthoring: z.boolean(),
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

export const PolicyPublishResult = z.object({ set: PolicySetView, revision: PolicyRevisionRow, warnings: z.array(PolicyIssue) });
export type PolicyPublishResult = z.infer<typeof PolicyPublishResult>;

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

export const policyEndpoints = {
  getEnv: endpoint({
    method: 'GET', path: '/api/environments/:id/policies', kind: 'json', access: ['policies:read'],
    summary: 'The environment policy set: published revision, current validation, engine state', params: IdParams, response: PolicySetView,
  }),
  putEnv: endpoint({
    method: 'PUT', path: '/api/environments/:id/policies', kind: 'json', access: ['policies:write'],
    summary: 'Publish a new revision of the environment policy set (422 policy_invalid with per-build errors; 409 config_managed / conflict)', params: IdParams, body: PolicySetPut, response: PolicyPublishResult,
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
    summary: 'Publish a copy of an older revision (422 policy_invalid when it no longer validates; 409 config_managed)', params: IdParams, body: PolicyRevertBody, response: PolicyPublishResult,
  }),
  getOrg: endpoint({
    method: 'GET', path: '/api/policies/org', kind: 'json', access: ['policies:read'],
    summary: 'The organization policy set (applies to every environment)', response: PolicySetView,
  }),
  putOrg: endpoint({
    method: 'PUT', path: '/api/policies/org', kind: 'json', access: ['policies:write'],
    summary: 'Publish a new revision of the organization policy set (validated against every pinned build; 422 policy_invalid)', body: PolicySetPut, response: PolicyPublishResult,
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
    summary: 'Publish a copy of an older organization revision', body: PolicyRevertBody, response: PolicyPublishResult,
  }),
  validate: endpoint({
    method: 'POST', path: '/api/policies/validate', kind: 'json', access: ['policies:read'],
    summary: 'Dry validation of a layer: compiled Cedar, lint, strict validation per server build, "applies to N tools" (nothing stored)', body: PolicyValidateBody, response: PolicyValidation,
  }),
  cedarSchema: endpoint({
    method: 'GET', path: '/api/servers/:id/builds/:buildId/cedar-schema', kind: 'json', access: ['policies:read'],
    summary: 'The Cedar schema generated for a server build (editors, `neurouter policy validate --schema`)', params: BuildParams, response: CedarSchemaView,
  }),
} as const;
