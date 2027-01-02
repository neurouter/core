import * as z from 'zod';
import { ConfigMode, JobKind, JobStatus, KillSwitchKind, KillSwitchScope } from '../domain/index.js';
import { CodeLimits } from '../config/limits.js';
import { LlmProviderKind } from '../config/llm-models.js';
import { EvalEffort } from '../config/neurouter-yaml.js';
import { IdentityMapping } from '../config/identity.js';
import { Diagnostic } from '../domain/tool-model.js';
import { Id, IdParams, IsoDateTime, Items, Ref, queryOptional } from './common.js';
import { endpoint } from './endpoint.js';

/* ------------------------------------------------------------------ settings (§14.13) */


export const ExecutorStatus = z.object({
  mode: z.enum(['embedded', 'remote', 'local', 'off']),
  /** How the server reaches the executor: a child process, in-process, or a Unix socket, TCP or WebSocket connection. */
  transport: z.enum(['child', 'in-process', 'unix', 'tcp', 'websocket']).nullable().optional(),
  /** `isolated`: scripts' worker processes have no network; `shared`: they use the executor's network. */
  workerNetwork: z.enum(['isolated', 'shared']).nullable().optional(),
  ok: z.boolean(),
  montyVersion: z.string().nullable(),
  poolMax: z.number().int(),
  busy: z.number().int(),
  detail: z.string().nullable().optional(),
});
export type ExecutorStatus = z.infer<typeof ExecutorStatus>;

export const KeyStatus = z.object({ configured: z.boolean(), source: z.enum(['env', 'stored']).nullable(), last4: z.string().nullable() });
export type KeyStatus = z.infer<typeof KeyStatus>;

const KeyWrite = z.union([z.object({ value: z.string().min(8).max(512) }), z.object({ clear: z.literal(true) })]);

/** Audit export to a SIEM (§9.7): a signed webhook and/or OTel logs; delivered by a leader job every 5 s. */
export const AuditExport = z.object({
  webhookUrl: z.string().nullable(),
  webhookEnabled: z.boolean(),
  /** Where the HMAC signing secret comes from (`env` = an env:NAME reference in neurouter.yaml); never returned. */
  webhookSecret: z.enum(['env', 'stored']).nullable(),
  otelLogsEnabled: z.boolean(),
  /** Delivery state per enabled sink. */
  sinks: z.array(z.object({ name: z.enum(['webhook', 'otel_logs']), lastSeq: z.number().int(), lastError: z.string().nullable(), updatedAt: IsoDateTime.nullable() })),
});
export type AuditExport = z.infer<typeof AuditExport>;

/**
 * What tool-call audit rows keep of the caller's identity (`principal_attrs`): the mapped IdP groups (`groups`) and the
 * named mapped claims (`claims`), as they were at the call, redacted like params. Lets policies over identity be
 * replayed against past calls (policy simulation). Off by default.
 */
export const AuditPrincipalAttrs = z.object({
  groups: z.boolean(),
  claims: z.array(z.string().min(1).max(100).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a mapped claim name (letters, digits, _)')).max(50),
});
export type AuditPrincipalAttrs = z.infer<typeof AuditPrincipalAttrs>;

export const Settings = z.object({
  general: z.object({ orgName: z.string(), publicUrl: z.string(), retentionDays: z.number().int() }),
  models: z.object({
    /** @deprecated same as `keys.anthropic` (kept for older clients). */
    anthropicKey: KeyStatus,
    /** Per-provider key status (env wins over the stored, encrypted key; keys are never returned). */
    keys: z.object({ openai: KeyStatus, anthropic: KeyStatus, gemini: KeyStatus }),
    evalModel: z.string(),
    judgeModel: z.string(),
    generatorModel: z.string(),
    effort: EvalEffort,
    fallbacks: z.enum(['default', 'off']),
  }),
  /** `defaults`: per-script defaults (within the cap); `cap`: the instance cap per-environment limits are clamped to. */
  /** `available`: code mode is part of this organization's plan (0.5.3; absent from older servers = available). */
  codeMode: z.object({ enabled: z.boolean(), available: z.boolean().optional(), executor: ExecutorStatus, defaults: CodeLimits, cap: CodeLimits }),
  retention: z.object({ auditDays: z.number().int(), taskDays: z.number().int() }),
  telemetry: z.object({ otelEnabled: z.boolean(), metricsEnabled: z.boolean(), otlpEndpoint: z.string().nullable() }),
  discovery: z.object({ nativeSearchClients: z.array(z.string()) }),
  audit: z.object({
    storeOutputs: z.boolean(),
    export: AuditExport,
    /** Opt-in `principal_attrs` capture on tool-call audit rows (policy replay). Absent from older servers: nothing captured. */
    principalAttrs: AuditPrincipalAttrs.optional(),
  }),
  /** Dotted setting keys set by neurouter.yaml (read-only in the console; 409 config_managed). */
  fileManaged: z.array(z.string()),
  /**
   * What these settings apply to (0.5.3): `instance` on a single-organization install, `organization` on a
   * multi-tenant deployment (each organization has its own). `instanceConfig`: neurouter.yaml applies to this
   * organization (single-organization installs, and the deployment's default organization). Absent from older servers.
   */
  scope: z.object({ kind: z.enum(['instance', 'organization']), instanceConfig: z.boolean() }).optional(),
});
export type Settings = z.infer<typeof Settings>;

/** Sectioned partial update; `models.apiKeys` (and the legacy `models.anthropicKey`) are write-only. */
export const SettingsPatch = z.object({
  general: z.object({ orgName: z.string().min(1).max(100), retentionDays: z.number().int().min(1).max(3650) }).partial().optional(),
  models: z
    .object({
      /** @deprecated use `apiKeys.anthropic`. */
      anthropicKey: KeyWrite,
      /** Write-only per-provider keys (stored encrypted; an env key for the same provider wins). */
      apiKeys: z.object({ openai: KeyWrite, anthropic: KeyWrite, gemini: KeyWrite }).partial(),
      evalModel: z.string().min(1),
      judgeModel: z.string().min(1),
      generatorModel: z.string().min(1),
      effort: EvalEffort,
      fallbacks: z.enum(['default', 'off']),
      /** @deprecated accepted for older clients and ignored (no feature reads it). */
      labelInferredTasks: z.boolean(),
    })
    .partial()
    .optional(),
  /** `defaults` sets the instance cap on per-environment code limits (the name is kept for compatibility). */
  codeMode: z.object({ enabled: z.boolean(), defaults: CodeLimits.partial() }).partial().optional(),
  retention: z.object({ auditDays: z.number().int().min(1).max(3650), taskDays: z.number().int().min(1).max(3650) }).partial().optional(),
  discovery: z.object({ nativeSearchClients: z.array(z.string().max(200)).max(50) }).partial().optional(),
  audit: z
    .object({
      storeOutputs: z.boolean(),
      principalAttrs: AuditPrincipalAttrs,
      export: z
        .object({
          webhookUrl: z.url({ protocol: /^https?$/ }).nullable(),
          webhookEnabled: z.boolean(),
          /** Write-only HMAC secret (stored encrypted); null clears it. */
          webhookSecret: z.string().min(16).max(512).nullable(),
          otelLogsEnabled: z.boolean(),
        })
        .partial(),
    })
    .partial()
    .optional(),
});
export type SettingsPatch = z.infer<typeof SettingsPatch>;

export const ModelTestResult = z.object({ ok: z.boolean(), model: z.string(), latencyMs: z.number().int().nullable(), error: z.string().optional() });
export type ModelTestResult = z.infer<typeof ModelTestResult>;

/** One issuer entry with its defaults applied (`builtin`: a default the organization didn't override). */
export const EffectiveIdentityIssuerView = z.object({
  issuer: z.string(),
  builtin: z.boolean(),
  groups: z.object({ claim: z.string(), prefix: z.string(), map: z.record(z.string(), z.string()), unmapped: z.enum(['keep', 'drop']) }).nullable(),
  claims: z.record(z.string(), z.object({ claim: z.string(), type: z.enum(['string', 'set']) })),
});
export type EffectiveIdentityIssuerView = z.infer<typeof EffectiveIdentityIssuerView>;

/** The organization's IdP claims and groups mapping (`/api/settings/identity`). */
export const IdentitySettings = z.object({
  /** As set (console or neurouter.yaml `identity`); null = the built-in defaults. */
  mapping: IdentityMapping.nullable(),
  /** What applies: the organization's entries and the built-in defaults it doesn't override. */
  effective: z.array(EffectiveIdentityIssuerView),
  /** Set in neurouter.yaml: the API refuses changes (409 config_managed). */
  configManaged: z.boolean(),
});
export type IdentitySettings = z.infer<typeof IdentitySettings>;

/** Replaces the mapping; `null` goes back to the built-in defaults. */
export const IdentitySettingsPut = z.object({ mapping: IdentityMapping.nullable() });
export type IdentitySettingsPut = z.infer<typeof IdentitySettingsPut>;

export const settingsEndpoints = {
  get: endpoint({
    method: 'GET', path: '/api/settings', kind: 'json', access: ['settings:read'],
    summary: 'Instance settings', response: Settings,
  }),
  update: endpoint({
    method: 'PATCH', path: '/api/settings', kind: 'json', access: ['settings:write'],
    summary: 'Update settings by section (409 config_managed for file-set fields)', body: SettingsPatch, response: Settings,
  }),
  identity: endpoint({
    method: 'GET', path: '/api/settings/identity', kind: 'json', access: ['settings:write'],
    summary: 'IdP claims and groups mapping (admins only): as set, and with defaults applied', response: IdentitySettings,
  }),
  updateIdentity: endpoint({
    method: 'PUT', path: '/api/settings/identity', kind: 'json', access: ['settings:write'],
    summary: 'Replace the IdP claims and groups mapping (null = defaults; 409 config_managed when neurouter.yaml sets it)', body: IdentitySettingsPut, response: IdentitySettings,
  }),
  testModel: endpoint({
    method: 'POST', path: '/api/settings/models/test', kind: 'json', access: ['settings:write'],
    summary: 'One tiny Messages call with the configured key (412 llm_key_missing)', response: ModelTestResult,
  }),
} as const;

/* ------------------------------------------------------------------ model providers (§14.15, A44) */

export const ModelProvider = z.object({
  id: Id,
  kind: LlmProviderKind,
  name: z.string(),
  /** `env` providers come from OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY and cannot be deleted. */
  keySource: z.enum(['env', 'stored']),
  keyLast4: z.string().nullable(),
  defaultModel: z.string(),
  models: z.array(z.string()),
  isDefault: z.boolean(),
  lastTestAt: IsoDateTime.nullable(),
  lastTestOk: z.boolean().nullable(),
});
export type ModelProvider = z.infer<typeof ModelProvider>;

export const ModelProviderCreate = z.object({ kind: LlmProviderKind.default('openai'), name: z.string().min(1).max(100), apiKey: z.string().min(8).max(512), defaultModel: z.string().min(1).optional() });
export const ModelProviderPatch = z.object({ name: z.string().min(1).max(100).optional(), apiKey: z.string().min(8).max(512).optional(), defaultModel: z.string().min(1).optional() });

export const modelProviderEndpoints = {
  list: endpoint({
    method: 'GET', path: '/api/settings/model-providers', kind: 'json', access: ['settings:read'],
    summary: 'Model providers (one per kind: openai, anthropic, gemini)', response: Items(ModelProvider),
  }),
  create: endpoint({
    method: 'POST', path: '/api/settings/model-providers', kind: 'json', status: 201, access: ['settings:write'],
    summary: 'Add a provider key for a kind (409 when that kind already has one)', body: ModelProviderCreate, response: ModelProvider,
  }),
  update: endpoint({
    method: 'PATCH', path: '/api/settings/model-providers/:id', kind: 'json', access: ['settings:write'],
    summary: 'Update a provider (key write-only)', params: IdParams, body: ModelProviderPatch, response: ModelProvider,
  }),
  delete: endpoint({
    method: 'DELETE', path: '/api/settings/model-providers/:id', kind: 'empty', access: ['settings:write'],
    summary: 'Delete a stored provider (env providers cannot be deleted)', params: IdParams,
  }),
  test: endpoint({
    method: 'POST', path: '/api/settings/model-providers/:id/test', kind: 'json', access: ['settings:write'],
    summary: 'Test a provider (= settings.testModel)', params: IdParams, response: ModelTestResult,
  }),
} as const;

export const TelemetryTestResult = z.object({ ok: z.boolean(), otlpEndpoint: z.string().nullable(), detail: z.string() });
export const telemetryEndpoints = {
  test: endpoint({
    method: 'POST', path: '/api/settings/telemetry/test', kind: 'json', access: ['settings:write'],
    summary: 'Emit one test span and log record (ok: false when the OTel SDK is disabled; demo: no-op)', response: TelemetryTestResult,
  }),
} as const;

/* ------------------------------------------------------------------ kill switches */

export const KillSwitchRow = z.object({
  scope: KillSwitchScope,
  /** id, or `server/env/tool` for tool scope; `*` for global. */
  target: z.string(),
  kind: KillSwitchKind,
  reason: z.string(),
  createdBy: Ref.nullable(),
  createdAt: IsoDateTime,
});
export type KillSwitchRow = z.infer<typeof KillSwitchRow>;

export const KillSwitchSet = z.object({ scope: KillSwitchScope, target: z.string().min(1).max(300), kind: KillSwitchKind, reason: z.string().min(1).max(500) });
export const KillSwitchClearQuery = z.object({ scope: KillSwitchScope, target: z.string().min(1), kind: KillSwitchKind });

export const killSwitchEndpoints = {
  list: endpoint({ method: 'GET', path: '/api/kill-switches', kind: 'json', access: ['settings:read'], summary: 'Active kill switches', response: Items(KillSwitchRow) }),
  set: endpoint({ method: 'PUT', path: '/api/kill-switches', kind: 'json', access: ['settings:write'], summary: 'Set a kill switch', body: KillSwitchSet, response: KillSwitchRow }),
  clear: endpoint({ method: 'DELETE', path: '/api/kill-switches', kind: 'empty', access: ['settings:write'], summary: 'Clear a kill switch', query: KillSwitchClearQuery }),
} as const;

/* ------------------------------------------------------------------ config (neurouter.yaml) */

export const ConfigStatus = z.object({
  mode: ConfigMode,
  path: z.string().nullable(),
  hash: z.string().nullable(),
  appliedAt: IsoDateTime.nullable(),
  status: z.enum(['ok', 'error', 'none']),
  diagnostics: z.array(Diagnostic),
  managed: z.object({ servers: z.number().int(), environments: z.number().int() }),
});
export type ConfigStatus = z.infer<typeof ConfigStatus>;

export const ConfigValidateBody = z.object({ yaml: z.string().max(4 * 1024 * 1024) });
export const ConfigValidateResult = z.object({ ok: z.boolean(), diagnostics: z.array(Diagnostic) });
export type ConfigValidateResult = z.infer<typeof ConfigValidateResult>;

export const configEndpoints = {
  status: endpoint({ method: 'GET', path: '/api/config', kind: 'json', access: ['settings:read'], summary: 'neurouter.yaml sync status', response: ConfigStatus }),
  reload: endpoint({ method: 'POST', path: '/api/config/reload', kind: 'json', access: ['settings:write'], summary: 'Re-read and reconcile neurouter.yaml (422 diagnostics)', response: ConfigStatus }),
  export: endpoint({ method: 'GET', path: '/api/config/export', kind: 'download', access: ['settings:read'], summary: 'Current state as neurouter.yaml (secret refs only)' }),
  validate: endpoint({ method: 'POST', path: '/api/config/validate', kind: 'json', access: ['settings:read'], summary: 'Validate a neurouter.yaml (no side effects)', body: ConfigValidateBody, response: ConfigValidateResult }),
} as const;

/* ------------------------------------------------------------------ system, users, jobs, events */

export const SystemInfo = z.object({
  version: z.string(),
  commit: z.string().nullable(),
  nodeVersion: z.string(),
  db: z.object({ dialect: z.enum(['sqlite', 'postgres']), version: z.string().nullable() }),
  executor: ExecutorStatus,
  embedder: z.object({ status: z.enum(['ready', 'loading', 'disabled', 'error']), model: z.string().nullable() }),
  coordination: z.enum(['memory', 'postgres']),
  instanceId: z.string(),
  publicUrl: z.string(),
  protocolVersions: z.array(z.string()),
});
export type SystemInfo = z.infer<typeof SystemInfo>;

/** Kept for older imports: the members list row (`members.list`). */
export { MemberRow as UserRow, MemberPatch as UserPatch } from './members.js';

export const Job = z.object({
  id: Id,
  kind: JobKind,
  status: JobStatus,
  progress: z.number().min(0).max(1).nullable(),
  result: z.unknown().nullable(),
  error: z.string().nullable(),
  /** Problem-like error details (e.g. spec_fetch_failed with reason, spec_invalid with diagnostics). */
  problem: z.record(z.string(), z.unknown()).nullable().optional(),
  createdAt: IsoDateTime,
  finishedAt: IsoDateTime.nullable(),
});
export type Job = z.infer<typeof Job>;

/** SSE event names on `/api/events/stream` (§12.3). */
export const EventTopic = z.enum(['tasks', 'calls', 'evals', 'inbox', 'overlays']);
export const SseEvent = z.discriminatedUnion('event', [
  z.object({ event: z.literal('task.updated'), data: z.object({ taskId: Id }) }),
  z.object({ event: z.literal('call.recorded'), data: z.object({ auditId: Id, taskId: Id.nullable() }) }),
  z.object({ event: z.literal('eval.progress'), data: z.object({ runId: Id, done: z.number().int(), total: z.number().int(), status: z.string().optional() }) }),
  z.object({ event: z.literal('inbox.changed'), data: z.object({}) }),
  z.object({ event: z.literal('overlay.draft_changed'), data: z.object({ serverId: Id }) }),
  z.object({ event: z.literal('overlay.published'), data: z.object({ serverId: Id, rev: z.number().int() }) }),
]);
export type SseEvent = z.infer<typeof SseEvent>;

export const systemEndpoints = {
  info: endpoint({ method: 'GET', path: '/api/system/info', kind: 'json', access: ['settings:read'], summary: 'Version, DB, executor, embedder', response: SystemInfo }),
} as const;

export const jobEndpoints = {
  get: endpoint({ method: 'GET', path: '/api/jobs/:id', kind: 'json', access: ['user'], summary: 'Async job status', params: IdParams, response: Job }),
} as const;

export const eventEndpoints = {
  stream: endpoint({
    method: 'GET', path: '/api/events/stream', kind: 'sse', access: ['tasks:read'],
    summary: 'Live updates (SSE): task.updated, call.recorded, eval.progress, inbox.changed, overlay.draft_changed, overlay.published', query: z.object({ topics: queryOptional(z.string().max(100)) }),
  }),
} as const;
