import { mcpUrl } from '../../kernel/lib/mcp-url.js';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Kysely, Selectable } from 'kysely';
import { applyOverlayPatch, diffOverlays, mockScaleSegment, sha256Hex, withMockDataVersion, withMockScale, type MockDataVersion, type MockNs, type MockScale } from '@neurouter/compiler';
import {
  calibrateOnReference,
  claimModelFor,
  computeGroundTruth,
  estimateRun,
  ESTIMATE_HISTORY_RUNS,
  runStats,
  type EstimateHistory,
  type RunEstimate,
  type RunStats,
  hasScriptReference,
  taskMockScale,
  createMcpHttpClient,
  generateSuite,
  outcomeFromResult,
  runSuiteDetailed,
  summarizeCalibration,
  type GroundTruth,
  type RefSession,
  type SuiteCalibration,
  type TaskCalibration,
  llmFromEnv,
  LlmKeyError,
  RoutingLlmClient,
  QUICK_COUNTS,
  DEFAULT_COUNTS,
  resolveTaskTools,
  scoreRun,
  selectVerifyTasks,
  STUB_RUN_MODEL,
  suggestDetailed,
  type EvalTask,
  type EvalLimitsOverride,
  type GenTool,
  type LlmClient,
  type ObservedCall,
  type ReadinessScore,
  type StateReader,
  type SuggestTool,
  type TaskRunResult,
} from '@neurouter/evals';
import { DETERMINISTIC_JUDGE_MODEL, HEADER_BUILD, HEADER_EXPOSURE, HEADER_MOCK_STATE, HEADER_REFERENCE, PROVIDER_ENV_KEYS, type EvalCategory, type ToolDef } from '@neurouter/shared';
import type { ModelKeyPolicy, TenantResolver } from '../../kernel/tenancy/types.js';
import { assertQuota, type QuotaEnforcer } from '../../kernel/quotas/quotas.js';
import type { AuditStore } from '../../kernel/audit/store.js';
import type { EvalRunsTable, EvalSuitesTable, EvalTasksTable, MainDB, SuggestionsTable } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import type { JobsService } from '../../kernel/jobs/jobs.service.js';
import type { NamedSecrets } from '../../kernel/secrets/named-secrets.js';
import type { SettingsService } from '../../kernel/settings/settings.service.js';
import type { Metrics } from '../../kernel/observability/metrics.js';
import type { ApiKeysService } from '../keys/api-keys.service.js';
import type { BuildsService } from '../servers/builds.service.js';
import { hasProviderKey, providerKeys } from './model-keys.js';
import type { ServersService } from '../servers/servers.service.js';

export type EvalRunRowDb = Selectable<EvalRunsTable>;
export type EvalSuiteRowDb = Selectable<EvalSuitesTable>;
export type EvalTaskRowDb = Selectable<EvalTasksTable>;
export type SuggestionRowDb = Selectable<SuggestionsTable>;

/** What the control plane needs from the data plane (wired in deps.ts; no plane imports). */
export interface EvalPorts {
  /** Loopback base URL the runner's MCP client uses (`http://127.0.0.1:<port>`). */
  baseUrl(): string;
  /** Up to `n` seeded sample entities per mock resource (generator input). */
  mockSamples(ns: MockNs, n: number): Promise<Record<string, Array<Record<string, unknown>>>>;
  /** State reader over one mock namespace (`state` assertions), through the same store the data plane uses. */
  mockState(ns: MockNs): StateReader;
  /** Drops a mock namespace (every instance sees it). */
  resetMock(ns: MockNs): Promise<void>;
  /**
   * Applies a task's `seedState` to a fresh namespace (backend spec §15.4: attempts run on the suite seed plus the
   * task's seed state). Throws when it cannot be applied faithfully (calibration then rejects the task).
   */
  seedMock?(ns: MockNs, seedState: Record<string, unknown> | null | undefined): Promise<void>;
  /** Eval-only clear arguments of watched eval keys (the audit log stores them redacted). */
  evalArgs?: { watch(apiKeyId: string): void; peek(apiKeyId: string): ReadonlyMap<string, unknown>; release(apiKeyId: string): void };
}

export interface EvalDeps {
  db: Kysely<MainDB>;
  clock: Clock;
  jobs: JobsService;
  settings: SettingsService;
  secrets: NamedSecrets;
  keys: ApiKeysService;
  servers: ServersService;
  builds: BuildsService;
  auditStore: AuditStore;
  ports: EvalPorts;
  env: Record<string, string | undefined>;
  /** Server-level LLM key policy (spec §8.8, G12). */
  modelKeys: ModelKeyPolicy;
  tenancy: Pick<TenantResolver, 'byId' | 'multi'>;
  /** Quota hook (spec §6.2): `eval_run` with the run's task runs, checked before anything is written. Absent = allowed. */
  quotas?: QuotaEnforcer;
  /** Code mode for an organization (its switch and its plan); absent = the environment's setting alone. */
  codeModeFor?: (tenantId: string) => Promise<boolean>;
  defaultModel: string;
  metrics?: Metrics;
  log: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void };
  /** Called when a run changes (SSE `eval.progress`). */
  onProgress?: (tenantId: string, runId: string, done: number, total: number) => void;
}

export interface CreateRunInput {
  serverId: string;
  suiteId?: string | null;
  environmentId?: string | null;
  models?: string[] | null;
  modes?: Array<'tool' | 'code'> | null;
  repeats?: number | null;
  buildId?: string | null;
  preset?: 'quick' | null;
  taskKeys?: string[] | null;
  trigger?: 'console' | 'cli' | 'ci' | 'suggestion_verify';
  baseRunId?: string | null;
  createdBy: string | null;
  /** Run in the background (job) or await completion (CLI). */
  wait?: boolean;
  /**
   * Opt-in to run the agents against an environment whose upstream is a real API (P3-03); refused without it.
   * `writes: false`: the attempt keys have no `tools:write`. Ignored on a mock environment.
   */
  live?: { writes: boolean } | null;
  /** Characters kept per transcript item (null = untrimmed, CLI `--transcripts`); default 4,096. */
  transcriptMaxChars?: number | null;
  /** Hard token cap (agent + judge) for the run; it stops gracefully and is marked incomplete. */
  maxRunTokens?: number | null;
  /** Label what each attempt's answer claims (evals spec C1): one short model call per attempt. Default true. */
  claims?: boolean | null;
  /** Attempts in flight at once (default 4; CLI `--concurrency`). */
  concurrency?: number | null;
  /** `announce`: tell each agent its tool-call budget and enforce it (CLI default); default `off`. */
  callBudget?: 'announce' | 'off' | null;
  /**
   * Fix suggestions after the run (an LLM step): default on (console). The CLI turns them on only with `--suggest`
   * (T6: they used to run, and spend tokens, on every CLI run).
   */
  suggest?: boolean | null;
}

/** The suite's generator JSON fields this service reads (mock data version, calibration). */
interface SuiteMeta {
  mockDataVersion?: number;
  /** Per-attempt limit overrides for every task of the suite (0.3.3; a task's own win). */
  limits?: EvalLimitsOverride | null;
  calibration?: SuiteCalibration | null;
  pending?: boolean;
}

/** API key scopes of a reference session: script references (long-workflow tasks) also need `code:run`. */
function refScopes(tasks: EvalTask[]): Array<'tools:read' | 'tools:write' | 'code:run'> {
  return tasks.some(hasScriptReference) ? ['tools:read', 'tools:write', 'code:run'] : ['tools:read', 'tools:write'];
}

/** Whether an environment's upstream is the in-process mock (`baseUrl: "mock:"`), not a real API. */
export function upstreamIsMock(env: { base_url: string }): boolean {
  return env.base_url.startsWith('mock:');
}

/** The live opt-in stored on a run (`eval_runs.live`), or null for a run on the mock. */
export function runLive(run: Pick<EvalRunRowDb, 'live'>): { writes: boolean } | null {
  const v = parseJsonColumn<{ writes?: unknown }>(run.live);
  return v && typeof v === 'object' ? { writes: v.writes === true } : null;
}

/**
 * An attempt's mock namespace: `eval:<runId>:[dv1:][ms…:]<attempt key>` (the name stays within the 150
 * characters the data plane accepts; a scaled task's long key keeps a hash of the rest, so attempts stay apart).
 */
export function attemptNamespace(runId: string, attemptKey: string, dv: MockDataVersion, scale: MockScale | null): string {
  const key = attemptKey.replace(/[^A-Za-z0-9:_-]/g, '_');
  if (!scale) return withMockDataVersion(`eval:${runId}:${key.slice(0, 140)}`, dv);
  const room = Math.max(24, 140 - mockScaleSegment(scale).length - 1);
  const short = key.length <= room ? key : `${key.slice(0, room - 13)}_${sha256Hex(key).slice(0, 12)}`;
  return withMockScale(withMockDataVersion(`eval:${runId}:${short}`, dv), scale);
}

const gz = (v: unknown) => gzipSync(Buffer.from(JSON.stringify(v), 'utf8'));
const gunz = <T>(b: Buffer | null): T | null => (b ? (JSON.parse(gunzipSync(b).toString('utf8')) as T) : null);

/** The first generator diagnostics of a suite, as one line (empty-suite errors). */
export function generatorProblems(suite: Pick<EvalSuiteRowDb, 'generator'>, max = 5): string {
  const d = parseJsonColumn<{ diagnostics?: Array<{ category: string; key: string | null; message: string }> }>(suite.generator)?.diagnostics ?? [];
  if (!d.length) return 'No diagnostics were recorded.';
  return `Diagnostics: ${d
    .slice(0, max)
    .map((x) => `[${x.category}${x.key ? ` ${x.key}` : ''}] ${x.message.slice(0, 200)}`)
    .join('; ')}${d.length > max ? ` (+${d.length - max} more)` : ''}`;
}

export function taskFromRow(r: EvalTaskRowDb): EvalTask {
  return {
    key: r.key,
    category: r.category,
    prompt: r.prompt,
    rubric: r.rubric,
    assertions: parseJsonColumn(r.assertions) ?? [],
    referenceCalls: parseJsonColumn(r.reference_calls) ?? [],
    seedState: parseJsonColumn(r.seed_state),
    ...(r.limits ? { limits: parseJsonColumn(r.limits) } : {}),
    tags: parseJsonColumn(r.tags) ?? [],
    enabled: r.enabled === 1,
  };
}

/**
 * Evals (§15): suite generation, runs (tool × code mode against the mock or a dev/qa environment,
 * never prod), scoring, fix suggestions, verify and apply. Reference calls (ground truth, calibration, generation)
 * always run on the environment's mock, in a fresh namespace; agents call a real API only on a run's `live` opt-in
 * (P3-03). The runner talks to this server over
 * MCP like a real client, with one short-lived `purpose = 'eval'` key per attempt.
 */
export class EvalsService {
  private readonly cancels = new Map<string, AbortController>();

  constructor(private readonly d: EvalDeps) {}

  /**
   * BYOK keys per provider (OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY env win over the
   * stored, encrypted keys); stub/fake per env. With `models`, 412 unless each model's provider has
   * a key.
   */
  /** The judge model: the `judgeModel` setting, else the deterministic Gemini judge when a Gemini key is available, else `fallback`. */
  async judgeModel(tenantId: string, fallback: string): Promise<string> {
    const set = await this.d.settings.get('judgeModel', tenantId);
    if (set) return set;
    const t = await this.d.tenancy.byId(tenantId);
    if (t && (await hasProviderKey({ env: this.d.env, settings: this.d.settings, tenantId, allowEnvKeys: this.d.modelKeys.allowEnvKeys(t) }, 'gemini'))) return DETERMINISTIC_JUDGE_MODEL;
    return fallback;
  }
  /**
   * The model that labels claims (evals spec C1): the fixed claim model when a Gemini key is available, else the run's
   * judge model ("claims labelled by an unchecked model"). The stub and the fake label with the run's own model label.
   */
  async claimModel(tenantId: string, judgeModel: string, llm: LlmClient, runModel: string): Promise<{ model: string; checked: boolean }> {
    if (llm.provider === 'stub' || llm.provider === 'fake' || llm.provider === 'scripted') return { model: runModel, checked: false };
    const t = await this.d.tenancy.byId(tenantId);
    const gemini = !!t && (await hasProviderKey({ env: this.d.env, settings: this.d.settings, tenantId, allowEnvKeys: this.d.modelKeys.allowEnvKeys(t) }, 'gemini'));
    return claimModelFor({ hasClaimModelKey: gemini, judgeModel });
  }
  /** The run's MCP endpoint on this instance: the tenant's 3-segment URL on a multi-tenant deployment (spec §3.9). */
  private async mcpUrlOf(tenantId: string, server: string, env: string): Promise<string> {
    const tenant = this.d.tenancy.multi ? ((await this.d.tenancy.byId(tenantId))?.slug ?? null) : null;
    return mcpUrl(this.d.ports.baseUrl(), server, env, tenant);
  }


  async llm(tenantId: string, models?: string[]): Promise<LlmClient> {
    const testLlm = this.d.env.NEUROUTER_EVAL_LLM || this.d.env.NEUROUTER_EVAL_FAKE_LLM;
    const t = await this.d.tenancy.byId(tenantId);
    // the tenant's stored keys first; the server's env keys only when the ModelKeyPolicy allows it (spec §8.8)
    const stored = testLlm || !t ? {} : await providerKeys({ env: this.d.env, settings: this.d.settings, namedSecrets: this.d.secrets, tenantId, allowEnvKeys: this.d.modelKeys.allowEnvKeys(t) });
    // the env given to the factory carries no provider keys, so a server key can't override the resolved ones
    const env = Object.fromEntries(Object.entries(this.d.env).filter(([k]) => !(Object.values(PROVIDER_ENV_KEYS) as string[]).includes(k)));
    let llm: LlmClient;
    try {
      llm = llmFromEnv(env, stored, { defaultModel: await this.model(tenantId) });
    } catch (err) {
      if (err instanceof LlmKeyError) throw new AppError('llm_key_missing', 'Configure a model provider API key (OPENAI_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY, or Settings → Models) to run evals');
      throw err;
    }
    if (llm instanceof RoutingLlmClient) {
      for (const m of models ?? []) {
        try {
          llm.resolve(m);
        } catch (err) {
          if (err instanceof LlmKeyError) throw new AppError('llm_key_missing', err.message);
          throw AppError.validation((err as Error).message, [{ path: ['models'], message: 'unknown provider', code: 'unknown_provider' }]);
        }
      }
    }
    return llm;
  }

  async model(tenantId: string): Promise<string> {
    return (await this.d.settings.get('evalModel', tenantId)) ?? this.d.defaultModel;
  }

  private async serverAndEnv(tenantId: string, serverId: string, environmentId?: string | null) {
    const s = await this.d.servers.get(tenantId, serverId);
    const envs = await this.d.servers.environments(serverId);
    const env = environmentId ? envs.find((e) => e.id === environmentId) : (envs.find((e) => e.slug === 'mock') ?? envs.find((e) => e.kind === 'dev'));
    if (!env) throw AppError.validation('No environment to run against', [{ path: ['environmentId'], message: 'Unknown environment', code: 'not_found' }]);
    if (env.kind === 'prod') throw AppError.validation('Evals never run against production environments', [{ path: ['environmentId'], message: 'kind: prod', code: 'prod_environment' }]);
    return { server: s, env };
  }

  private async evalKey(tenantId: string, serverId: string, environmentId: string, scopes: Array<'tools:read' | 'tools:write' | 'code:run'>, name: string): Promise<{ id: string; token: string }> {
    // the key belongs to a member of the run's organization (an active owner, else admin), from the memberships:
    // never the deprecated `users.tenant_id` home column, which is wrong for organizations joined or created later
    const rows = await this.d.db
      .selectFrom('memberships as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['u.id as id', 'm.role as role'])
      .where('m.tenant_id', '=', tenantId)
      .where('m.status', '=', 'active')
      .where('u.status', '=', 'active')
      .where('m.role', 'in', ['owner', 'admin'])
      .orderBy('m.created_at')
      .orderBy('u.id')
      .execute();
    const admin = rows.find((r) => r.role === 'owner') ?? rows[0];
    if (!admin) throw AppError.conflict('This organization has no active owner or admin to own the eval key');
    const { key, token } = await this.d.keys.create({ tenantId, name, serverId, environmentId, scopes, ownerUserId: admin.id, purpose: 'eval', expiresInDays: 1 });
    return { id: key.id, token };
  }

  /* ------------------------------------------------------------------ suites */

  private async genTools(buildId: string): Promise<{ tools: ToolDef[]; gen: GenTool[] }> {
    const tools = (await this.d.builds.tools(buildId)).filter((t) => !t.hidden && t.kind !== 'composite');
    return {
      tools,
      gen: tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        write: t.risk.write,
        pyName: t.pyName,
        exampleArguments: t.examples[0]?.arguments ?? null,
        key: t.key,
        ...(t.pinned ? { pinned: true } : {}),
        ...(t.tags[0] ? { group: t.tags[0] } : {}),
        ...(t.binding.type === 'http' ? { path: t.binding.pathTemplate, method: t.binding.method } : {}),
      })),
    };
  }

  /**
   * Reference sessions for ground truth and calibration: each opens a fresh `gen:<keyId>:…` mock
   * namespace (the key's own, G13) with the suite's data version, over MCP with tool exposure, so the
   * reference outcome goes through the same pipeline (shaping, contract) as the agent's calls. The data plane
   * routes a session with a bound eval namespace to the environment's mock even when its upstream is a real API
   * (P3-03): the reference key has `tools:write`, and a replayed write must never reach the API.
   */
  private refOpener(server: { slug: string }, env: { id: string; slug: string; tenant_id: string }, key: { id: string; token: string }, dv: MockDataVersion, build?: string | null, opts: { scale?: MockScale | null; code?: boolean; seedState?: Record<string, unknown> | null } = {}): () => Promise<RefSession> {
    return async () => {
      const name = withMockScale(withMockDataVersion(`gen:${key.id}:gt-${newId()}`, dv), opts.scale);
      const ns: MockNs = { tenantId: env.tenant_id, environmentId: env.id, name };
      // the data the task assumes (its seed state), as its attempts see it; a seed that cannot be applied throws
      try {
        await this.d.ports.seedMock?.(ns, opts.seedState);
      } catch (err) {
        await this.d.ports.resetMock(ns).catch(() => {});
        throw err;
      }
      // full objects (B7): ground-truth paths may name fields the overlay's default projection leaves out;
      // a script reference (long-workflow task) runs with code-mode exposure
      const headers: Record<string, string> = { [HEADER_MOCK_STATE]: name, [HEADER_EXPOSURE]: opts.code ? 'code' : 'tools', [HEADER_REFERENCE]: '1' };
      if (build) headers[HEADER_BUILD] = build;
      const mcp = await createMcpHttpClient({ url: await this.mcpUrlOf(env.tenant_id, server.slug, env.slug), apiKey: key.token, headers });
      return {
        call: async (tool, args) => outcomeFromResult(tool, await mcp.callTool(tool, args)),
        // the state the reference path leaves (state assertions in the calibration gate, T1)
        stateReader: this.d.ports.mockState(ns),
        close: async () => {
          await mcp.close().catch(() => {});
          await this.d.ports.resetMock(ns).catch((err: unknown) => this.d.log.warn({ err }, 'mock reset failed'));
        },
      };
    };
  }

  /** A task's reference session opener: a fresh namespace with the suite's data version, the task's mock scale and its seed state. */
  private taskOpener(server: { slug: string }, env: { id: string; slug: string; tenant_id: string }, key: { id: string; token: string }, dv: MockDataVersion, build?: string | null) {
    return (task: EvalTask) => this.refOpener(server, env, key, dv, build, { scale: taskMockScale(task), code: hasScriptReference(task), seedState: task.seedState ?? null });
  }

  /** A task's ground truth: its reference calls on a fresh namespace with the suite's data version and the task's mock scale. */
  private taskGroundTruth(server: { slug: string }, env: { id: string; slug: string; tenant_id: string }, key: { id: string; token: string }, dv: MockDataVersion, build?: string | null) {
    const opener = this.taskOpener(server, env, key, dv, build);
    return (task: EvalTask) => computeGroundTruth(task.referenceCalls, opener(task));
  }

  /** Mock data version of a suite: recorded at generation/import; suites from before 0.2.2 use version 1. */
  suiteMeta(suite: Pick<EvalSuiteRowDb, 'generator'>): SuiteMeta & { mockDataVersion: MockDataVersion } {
    const g = parseJsonColumn<SuiteMeta>(suite.generator) ?? {};
    return { ...g, mockDataVersion: g.mockDataVersion === 2 ? 2 : 1 };
  }

  /** Generates a draft suite (§15.2); reference calls are executed over MCP on a fresh mock namespace. */
  /**
   * Generates a draft suite (§15.2); reference calls are executed over MCP on a fresh mock namespace.
   * The suite's `generator` JSON records the model, LLM usage and the generator diagnostics (why tasks
   * were rejected), so an empty or short suite says why.
   */
  async generateSuite(tenantId: string, serverId: string, opts: { counts?: Partial<Record<EvalCategory, number>>; model?: string; seed?: number; instructions?: string | null; maxGeneratorTokens?: number; createdBy: string | null; intoSuiteId?: string }): Promise<EvalSuiteRowDb> {
    const { server, env } = await this.serverAndEnv(tenantId, serverId, null);
    const buildId = env.build_id ?? server.latest_build_id;
    if (!buildId) throw AppError.conflict('The server has no build');
    const { gen } = await this.genTools(buildId);
    const model = opts.model ?? (await this.d.settings.get('generatorModel', tenantId)) ?? (await this.model(tenantId));
    const llm = await this.llm(tenantId, [model]);
    const mockNs = (name: string): MockNs => ({ tenantId: env.tenant_id, environmentId: env.id, name });
    const ns = mockNs(`gen:samples-${newId()}`);
    const samples = await this.d.ports.mockSamples(ns, 3);
    const key = await this.evalKey(tenantId, serverId, env.id, ['tools:read', 'tools:write'], 'eval generator');
    try {
      const out = await generateSuite({
        llm,
        model,
        server: { name: server.name, slug: server.slug, description: server.description },
        tools: gen,
        samples,
        ...(opts.counts ? { counts: opts.counts } : {}),
        ...(opts.instructions ? { instructions: opts.instructions } : {}),
        seed: opts.seed ?? 42,
        ...(opts.maxGeneratorTokens ? { maxGeneratorTokens: opts.maxGeneratorTokens } : {}),
        openReference: (seedState) => this.refOpener(server, env, key, 2, null, { seedState: seedState ?? null })(),
      });
      const generator = { ...out.generator, diagnostics: out.diagnostics } as unknown as Record<string, unknown>;
      this.d.log.info({ serverId, tasks: out.tasks.length, usage: out.generator.usage, coverage: out.generator.coverage, diagnostics: out.diagnostics.length }, 'eval suite generated');
      if (opts.intoSuiteId) return await this.fillSuite(tenantId, opts.intoSuiteId, buildId, out.tasks, generator);
      return await this.saveSuite(tenantId, serverId, buildId, out.tasks, generator, opts.createdBy);
    } finally {
      await this.d.keys.revoke(tenantId, key.id, null);
      await this.d.ports.resetMock(ns).catch((err: unknown) => this.d.log.warn({ err }, 'mock reset failed'));
    }
  }

  async saveSuite(tenantId: string, serverId: string, buildId: string | null, tasks: EvalTask[], generator: Record<string, unknown>, createdBy: string | null, frozen = false): Promise<EvalSuiteRowDb> {
    const last = await this.d.db.selectFrom('eval_suites').select((eb) => eb.fn.max('version').as('v')).where('tenant_id', '=', tenantId).where('server_id', '=', serverId).executeTakeFirst();
    const id = newId();
    const now = this.d.clock.now();
    await this.d.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('eval_suites')
        .values({ id, tenant_id: tenantId, server_id: serverId, version: Number(last?.v ?? 0) + 1, status: frozen ? 'frozen' : 'draft', generated_from_build_id: buildId, generator: toJsonColumn(generator), task_count: tasks.length, created_by: createdBy, created_at: now, frozen_at: frozen ? now : null })
        .execute();
      for (const t of tasks)
        await trx
          .insertInto('eval_tasks')
          .values({ id: newId(), tenant_id: tenantId, suite_id: id, key: t.key, category: t.category, prompt: t.prompt, rubric: t.rubric ?? '', assertions: toJsonColumn(t.assertions), reference_calls: toJsonColumn(t.referenceCalls ?? []), seed_state: t.seedState ? toJsonColumn(t.seedState) : null, limits: t.limits && Object.keys(t.limits).length ? toJsonColumn(t.limits) : null, tags: toJsonColumn(t.tags ?? []), enabled: t.enabled === false ? 0 : 1, source: 'generated' })
          .execute();
    });
    return (await this.d.db.selectFrom('eval_suites').selectAll().where('id', '=', id).where('tenant_id', '=', tenantId).executeTakeFirst())!;
  }

  /** Inserts generated tasks into an existing (empty, draft) suite. */
  async fillSuite(tenantId: string, suiteId: string, buildId: string | null, tasks: EvalTask[], generator: Record<string, unknown>): Promise<EvalSuiteRowDb> {
    await this.d.db.transaction().execute(async (trx) => {
      for (const t of tasks)
        await trx
          .insertInto('eval_tasks')
          .values({ id: newId(), tenant_id: tenantId, suite_id: suiteId, key: t.key, category: t.category, prompt: t.prompt, rubric: t.rubric ?? '', assertions: toJsonColumn(t.assertions), reference_calls: toJsonColumn(t.referenceCalls ?? []), seed_state: t.seedState ? toJsonColumn(t.seedState) : null, limits: t.limits && Object.keys(t.limits).length ? toJsonColumn(t.limits) : null, tags: toJsonColumn(t.tags ?? []), enabled: t.enabled === false ? 0 : 1, source: 'generated' })
          .execute();
      await trx.updateTable('eval_suites').set({ generated_from_build_id: buildId, generator: toJsonColumn(generator), task_count: tasks.length }).where('id', '=', suiteId).where('tenant_id', '=', tenantId).execute();
    });
    return (await this.d.db.selectFrom('eval_suites').selectAll().where('id', '=', suiteId).where('tenant_id', '=', tenantId).executeTakeFirst())!;
  }

  /** A suite of this server and tenant (G6); 404 otherwise. */
  async suiteOf(tenantId: string, serverId: string, suiteId: string): Promise<EvalSuiteRowDb> {
    const s = await this.d.db.selectFrom('eval_suites').selectAll().where('id', '=', suiteId).where('tenant_id', '=', tenantId).where('server_id', '=', serverId).executeTakeFirst();
    if (!s) throw AppError.notFound('Eval suite');
    return s;
  }

  async suiteTasks(tenantId: string, suiteId: string): Promise<EvalTaskRowDb[]> {
    // G6: tasks of a suite of this tenant only (a foreign suite id yields no prompts or assertions)
    return this.d.db.selectFrom('eval_tasks').selectAll().where('suite_id', '=', suiteId).where('tenant_id', '=', tenantId).orderBy('key').execute();
  }

  /**
   * Calibration gate: every task's own reference solution runs through its assertions against the mock
   * (the suite's data version). Rejected tasks are reported (and disabled with `disableRejected`, so
   * they are never run or scored). `calibrateWith`: one tool-mode pass of that model; tasks it fails
   * are flagged for human review, not dropped. The result is stored with the suite.
   */
  async calibrateSuite(tenantId: string, serverId: string, suiteId: string, opts: { calibrateWith?: string | null; disableRejected?: boolean; environmentId?: string | null } = {}): Promise<SuiteCalibration> {
    const suite = await this.suiteOf(tenantId, serverId, suiteId);
    const meta = this.suiteMeta(suite);
    const { server, env } = await this.serverAndEnv(tenantId, serverId, opts.environmentId);
    const buildId = env.build_id ?? server.latest_build_id;
    if (!buildId) throw AppError.conflict('The server has no build');
    const buildTools = await this.d.builds.tools(buildId);
    const tasks = resolveTaskTools((await this.suiteTasks(tenantId, suiteId)).map(taskFromRow), buildTools);
    // evals spec C2: the "reference reads only" script needs to know which tools write
    const writes = new Set(buildTools.filter((t) => t.risk.write).map((t) => t.name));
    const isWrite = (tool: string) => writes.has(tool);
    const key = await this.evalKey(tenantId, serverId, env.id, refScopes(tasks), 'eval calibration');
    const openKeys = new Set<string>();
    try {
      const openerOf = this.taskOpener(server, env, key, meta.mockDataVersion);
      const results: TaskCalibration[] = [];
      const gts = new Map<string, GroundTruth>();
      for (const t of tasks) {
        try {
          // state assertions are checked on the mock state the reference path leaves (T1)
          const { groundTruth: gt, calibration } = await calibrateOnReference(t, openerOf(t), { isWrite });
          gts.set(t.key, gt);
          results.push(calibration);
        } catch (err) {
          results.push({ key: t.key, status: 'rejected', reasons: [`reference execution failed: ${(err as Error).message}`] });
        }
      }
      if (opts.calibrateWith) {
        const passed = new Set(results.filter((r) => r.status === 'passed').map((r) => r.key));
        const llm = await this.llm(tenantId, [opts.calibrateWith]);
        const out = await runSuiteDetailed({
          llm,
          tasks: tasks.filter((t) => passed.has(t.key) && t.referenceCalls.length),
          models: [opts.calibrateWith],
          modes: ['tool'],
          repeats: 1,
          judgeModel: opts.calibrateWith,
          groundTruth: async (t) => gts.get(t.key) ?? null,
          openSession: async (ctx) => this.attemptSession(tenantId, serverId, server, env, ctx.mode, (k) => withMockScale(withMockDataVersion(`gen:${k}:cal-${newId()}`, meta.mockDataVersion), taskMockScale(ctx.task)), null, openKeys, ctx.task.seedState ?? null),
        });
        for (const r of out.results) {
          if (r.passed || r.failureCause === 'provider_refusal') continue;
          const c = results.find((x) => x.key === r.taskKey);
          if (!c) continue;
          c.status = 'flagged';
          c.reasons.push(`${opts.calibrateWith} (tool mode) disagrees: ${r.assertionResults.filter((a) => !a.passed && a.assertion.type !== 'framing').map((a) => a.detail).join('; ').slice(0, 400) || (r.error ?? r.failureCause ?? 'failed')}`);
        }
      }
      const cal = summarizeCalibration(results, meta.mockDataVersion, opts.calibrateWith ?? null, new Date(this.d.clock.now()));
      const fresh = await this.suiteOf(tenantId, serverId, suiteId);
      await this.d.db.transaction().execute(async (trx) => {
        await trx.updateTable('eval_suites').set({ generator: toJsonColumn({ ...(parseJsonColumn<Record<string, unknown>>(fresh.generator) ?? {}), calibration: cal }) }).where('id', '=', suiteId).where('tenant_id', '=', tenantId).execute();
        const rejected = cal.tasks.filter((t) => t.status === 'rejected').map((t) => t.key);
        if (opts.disableRejected && rejected.length) await trx.updateTable('eval_tasks').set({ enabled: 0 }).where('suite_id', '=', suiteId).where('tenant_id', '=', tenantId).where('key', 'in', rejected).execute();
      });
      return cal;
    } finally {
      await this.d.keys.revoke(tenantId, key.id, null);
      for (const id of openKeys) await this.d.keys.revoke(tenantId, id, null).catch(() => {});
    }
  }

  /**
   * Reference runner for offline tools (CLI `--migrate-suite`, `--regrade`): resolves tasks against the
   * environment's build, executes reference calls (ground truth) on fresh namespaces of mock data
   * version `dv`, and lists the build's tools for the task upgrader. `close()` revokes its key.
   */
  async referenceRunner(tenantId: string, serverId: string, dv: MockDataVersion, environmentId?: string | null) {
    const { server, env } = await this.serverAndEnv(tenantId, serverId, environmentId);
    const buildId = env.build_id ?? server.latest_build_id;
    if (!buildId) throw AppError.conflict('The server has no build');
    const buildTools = await this.d.builds.tools(buildId);
    const key = await this.evalKey(tenantId, serverId, env.id, ['tools:read', 'tools:write', 'code:run'], 'eval reference runner');
    return {
      resolve: (tasks: EvalTask[]) => resolveTaskTools(tasks, buildTools),
      groundTruth: this.taskGroundTruth(server, env, key, dv),
      tools: buildTools.map((t) => ({ name: t.name, key: t.key, inputSchema: t.inputSchema, write: t.risk.write, ...(t.binding.type === 'http' ? { method: t.binding.method, path: t.binding.pathTemplate } : {}) })),
      close: () => this.d.keys.revoke(tenantId, key.id, null),
    };
  }

  /**
   * A per-attempt MCP session: its own eval key (watched for clear arguments), the mock namespace
   * `nsName(keyId)` and the mode's exposure; calls are collected from the audit log by the key.
   */
  private async attemptSession(
    tenantId: string,
    serverId: string,
    server: { slug: string },
    env: { id: string; slug: string },
    mode: 'tool' | 'code',
    nsName: (keyId: string) => string,
    buildHeader: string | null,
    openKeys: Set<string>,
    seedState: Record<string, unknown> | null = null,
  ) {
    const key = await this.evalKey(tenantId, serverId, env.id, mode === 'code' ? ['tools:read', 'tools:write', 'code:run'] : ['tools:read', 'tools:write'], 'eval attempt');
    openKeys.add(key.id);
    this.d.ports.evalArgs?.watch(key.id);
    const name = nsName(key.id);
    const ns: MockNs = { tenantId, environmentId: env.id, name };
    await this.d.ports.resetMock(ns);
    try {
      await this.d.ports.seedMock?.(ns, seedState);
    } catch (err) {
      this.d.ports.evalArgs?.release(key.id);
      await this.d.keys.revoke(tenantId, key.id, null).catch(() => {});
      openKeys.delete(key.id);
      await this.d.ports.resetMock(ns).catch(() => {});
      throw err;
    }
    const headers: Record<string, string> = { [HEADER_MOCK_STATE]: name, [HEADER_EXPOSURE]: mode === 'code' ? 'code' : 'tools' };
    if (buildHeader) headers[HEADER_BUILD] = buildHeader;
    const mcp = await createMcpHttpClient({ url: await this.mcpUrlOf(tenantId, server.slug, env.slug), apiKey: key.token, headers });
    return {
      mcp,
      stateReader: this.d.ports.mockState(ns),
      collectCalls: async () => this.observedCalls(tenantId, key.id),
      close: async () => {
        await mcp.close().catch(() => {});
        this.d.ports.evalArgs?.release(key.id);
        await this.d.keys.revoke(tenantId, key.id, null);
        openKeys.delete(key.id);
        await this.d.ports.resetMock(ns).catch((err: unknown) => this.d.log.warn({ err }, 'mock reset failed'));
      },
    };
  }

  /**
   * A per-attempt MCP session of a live run (P3-03): the environment's real API, no mock namespace and no state
   * reader; `tools:write` only when the run allows writes, so write tools are refused otherwise (`not_permitted`).
   * Calls are collected from the audit log by the key, as on the mock.
   */
  private async liveAttemptSession(tenantId: string, serverId: string, server: { slug: string }, env: { id: string; slug: string }, mode: 'tool' | 'code', live: { writes: boolean }, buildHeader: string | null, openKeys: Set<string>) {
    const scopes: Array<'tools:read' | 'tools:write' | 'code:run'> = ['tools:read', ...(live.writes ? (['tools:write'] as const) : []), ...(mode === 'code' ? (['code:run'] as const) : [])];
    const key = await this.evalKey(tenantId, serverId, env.id, scopes, 'eval attempt (live)');
    openKeys.add(key.id);
    this.d.ports.evalArgs?.watch(key.id);
    const headers: Record<string, string> = { [HEADER_EXPOSURE]: mode === 'code' ? 'code' : 'tools' };
    if (buildHeader) headers[HEADER_BUILD] = buildHeader;
    const mcp = await createMcpHttpClient({ url: await this.mcpUrlOf(tenantId, server.slug, env.slug), apiKey: key.token, headers });
    return {
      mcp,
      collectCalls: async () => this.observedCalls(tenantId, key.id),
      close: async () => {
        await mcp.close().catch(() => {});
        this.d.ports.evalArgs?.release(key.id);
        await this.d.keys.revoke(tenantId, key.id, null);
        openKeys.delete(key.id);
      },
    };
  }

  /* ------------------------------------------------------------------ runs */

  async createRun(tenantId: string, input: CreateRunInput): Promise<EvalRunRowDb> {
    const { server, env } = await this.serverAndEnv(tenantId, input.serverId, input.environmentId);
    // P3-03: agents call a real API only on an explicit opt-in (reference calls never do: they run on the mock)
    const live = upstreamIsMock(env) ? null : input.live ? { writes: input.live.writes === true } : null;
    if (!upstreamIsMock(env) && !live)
      throw AppError.validation(`The ${env.slug} environment calls a real API: pass live: {writes: false} (or {writes: true}) to run the agents against it, or pick the mock environment`, [{ path: ['live'], message: 'required for an environment whose upstream is a real API', code: 'live_upstream_opt_in' }]);
    // G6: a body-supplied suite or build must belong to this server of this tenant (else 404, nothing written)
    if (input.suiteId) await this.suiteOf(tenantId, input.serverId, input.suiteId);
    if (input.buildId) {
      const b = await this.d.db.selectFrom('builds').select('id').where('id', '=', input.buildId).where('tenant_id', '=', tenantId).where('server_id', '=', input.serverId).executeTakeFirst();
      if (!b) throw AppError.notFound('Build');
    }
    const running = await this.d.db.selectFrom('eval_runs').select('id').where('tenant_id', '=', tenantId).where('server_id', '=', input.serverId).where('status', 'in', ['queued', 'running']).executeTakeFirst();
    if (running && input.trigger !== 'suggestion_verify') throw new AppError('job_running', 'An eval run is already in progress for this server');
    // 412 early when a run model's (or the judge's) provider has no key
    const stubLlm = !this.d.env.NEUROUTER_EVAL_FAKE_LLM && this.d.env.NEUROUTER_EVAL_LLM === 'stub';
    const runModels = input.models?.length ? input.models : [await this.model(tenantId)];
    await this.llm(tenantId, stubLlm ? [] : [...runModels, await this.judgeModel(tenantId, runModels[0]!)]);
    const plan = await this.runPlan(tenantId, input, env);
    let suiteId = plan.suiteId;
    const { suiteTasks, quick, models, modes, repeats } = plan;
    // quota (spec §6.2) before anything is written: tasks × models × modes × repeats; the task count is the
    // selection, else the suite's, else what the generator will produce for a suite without tasks yet
    if (this.d.quotas) {
      const tenant = await this.d.tenancy.byId(tenantId);
      const tasks = input.taskKeys?.length ? input.taskKeys.length : suiteTasks ? suiteTasks : Object.values(quick ? QUICK_COUNTS : DEFAULT_COUNTS).reduce((a, b) => a + b, 0);
      if (tenant) await assertQuota(this.d.quotas, tenant, { kind: 'eval_run', taskRuns: tasks * models.length * modes.length * repeats });
    }
    // evals spec C4: the estimate shown before the run, stored with it (estimate vs actual on the run page)
    const estimate = await this.planEstimate(tenantId, plan, input.taskKeys ?? null, input.claims !== false);
    // no suite yet: an empty draft suite now (the job generates its tasks), so the run always names its suite
    if (!suiteId) suiteId = (await this.saveSuite(tenantId, input.serverId, null, [], { pending: true }, input.createdBy)).id;
    const buildId = input.buildId ?? env.build_id ?? server.latest_build_id;
    if (!buildId) throw AppError.conflict('The server has no build');
    const id = newId();
    const now = this.d.clock.now();
    const build = await this.d.db.selectFrom('builds').select(['overlay_revision_id']).where('id', '=', buildId).where('tenant_id', '=', tenantId).executeTakeFirst();
    await this.d.db
      .insertInto('eval_runs')
      .values({
        id,
        tenant_id: tenantId,
        server_id: input.serverId,
        suite_id: suiteId,
        environment_id: env.id,
        build_id: buildId,
        overlay_revision_id: build?.overlay_revision_id ?? null,
        models: toJsonColumn(models),
        modes: toJsonColumn([...modes]),
        repeats,
        task_keys: input.taskKeys ? toJsonColumn(input.taskKeys) : null,
        status: 'queued',
        progress: toJsonColumn({ done: 0, total: 0 }),
        trigger: input.trigger ?? 'console',
        base_run_id: input.baseRunId ?? null,
        created_by: input.createdBy,
        created_at: now,
        live: live ? toJsonColumn(live) : null,
        estimate: toJsonColumn(estimate),
      })
      .execute();
    const work = async () => this.executeRun(tenantId, id, { quick, createdBy: input.createdBy, ...(input.claims === false ? { claims: false as const } : {}), ...(input.transcriptMaxChars !== undefined ? { transcriptMaxChars: input.transcriptMaxChars } : {}), ...(input.maxRunTokens ? { maxRunTokens: input.maxRunTokens } : {}), ...(input.concurrency ? { concurrency: input.concurrency } : {}), ...(input.callBudget === 'announce' ? { callBudget: 'announce' as const } : {}), ...(input.suggest === false ? { suggest: false } : {}) });
    if (input.wait) await work();
    else {
      const jobId = await this.d.jobs.start(tenantId, 'eval_run', { runId: id }, input.createdBy, work);
      await this.d.db.updateTable('eval_runs').set({ job_id: jobId }).where('id', '=', id).where('tenant_id', '=', tenantId).execute();
    }
    return this.run(tenantId, id);
  }

  /** What a run covers: its suite (the given one, else the latest with tasks), models, modes and repeats. */
  private async runPlan(tenantId: string, input: Pick<CreateRunInput, 'serverId' | 'suiteId' | 'models' | 'modes' | 'repeats' | 'preset'>, env: { code_mode: number }) {
    let suiteId = input.suiteId ?? null;
    let suiteTasks: number | null = null;
    if (suiteId) suiteTasks = (await this.d.db.selectFrom('eval_suites').select('task_count').where('id', '=', suiteId).where('tenant_id', '=', tenantId).executeTakeFirst())?.task_count ?? null;
    else {
      const latest = await this.d.db.selectFrom('eval_suites').select(['id', 'task_count']).where('tenant_id', '=', tenantId).where('server_id', '=', input.serverId).orderBy('version', 'desc').executeTakeFirst();
      suiteId = latest && latest.task_count > 0 ? latest.id : null;
      if (suiteId) suiteTasks = latest!.task_count;
    }
    const quick = input.preset === 'quick';
    // the stub plays every model: record it as such, never as the configured (real) model name
    const stub = !this.d.env.NEUROUTER_EVAL_FAKE_LLM && this.d.env.NEUROUTER_EVAL_LLM === 'stub';
    const models = stub ? [STUB_RUN_MODEL] : input.models?.length ? input.models : [await this.model(tenantId)];
    // default modes: code mode too when the environment has it and the organization's switch and plan allow it
    const codeOk = env.code_mode === 1 && (this.d.codeModeFor ? await this.d.codeModeFor(tenantId) : true);
    const modes: Array<'tool' | 'code'> = input.modes?.length ? [...input.modes] : codeOk ? ['tool', 'code'] : ['tool'];
    const repeats = Math.min(5, Math.max(1, input.repeats ?? (quick ? 1 : await this.d.settings.get('evalRepeats', tenantId))));
    return { suiteId, suiteTasks, quick, models, modes, repeats };
  }

  /**
   * The estimate of a planned run (evals spec C4): the tasks it will run (the selection, else the suite's enabled tasks
   * calibration did not reject, else what the generator will produce), and per-attempt tokens from the suite's last
   * completed runs (agent tokens by model from the attempts; judge and claim tokens from their stats).
   */
  private async planEstimate(tenantId: string, plan: Awaited<ReturnType<EvalsService['runPlan']>>, taskKeys: string[] | null, claims: boolean): Promise<RunEstimate> {
    let tasks: number;
    let history: EstimateHistory | undefined;
    if (taskKeys?.length) tasks = taskKeys.length;
    else if (plan.suiteId) {
      const suite = await this.d.db.selectFrom('eval_suites').select('generator').where('id', '=', plan.suiteId).where('tenant_id', '=', tenantId).executeTakeFirst();
      const rejected = new Set((this.suiteMeta({ generator: suite?.generator ?? '{}' }).calibration?.tasks ?? []).filter((t) => t.status === 'rejected').map((t) => t.key));
      tasks = (await this.suiteTasks(tenantId, plan.suiteId)).filter((t) => t.enabled === 1 && !rejected.has(t.key)).length;
    } else tasks = Object.values(plan.quick ? QUICK_COUNTS : DEFAULT_COUNTS).reduce((a, b) => a + b, 0);
    if (plan.suiteId) {
      const runs = await this.d.db.selectFrom('eval_runs').select(['id', 'stats']).where('tenant_id', '=', tenantId).where('suite_id', '=', plan.suiteId).where('status', '=', 'succeeded').orderBy('created_at', 'desc').limit(ESTIMATE_HISTORY_RUNS).execute();
      if (runs.length) {
        const rows = await this.d.db
          .selectFrom('eval_task_runs')
          .select((eb) => ['model', eb.fn.avg<number>(eb(eb('input_tokens', '+', eb.ref('cache_read_tokens')), '+', eb.ref('output_tokens'))).as('tokens')])
          .where('tenant_id', '=', tenantId)
          .where('run_id', 'in', runs.map((r) => r.id))
          .groupBy('model')
          .execute();
        const stats = runs.map((r) => parseJsonColumn<RunStats>(r.stats)).filter((x): x is RunStats => !!x?.tokens?.attempts);
        const n = stats.reduce((a, x) => a + x.tokens.attempts, 0);
        const claimed = stats.filter((x) => x.tokens.claim > 0);
        const nc = claimed.reduce((a, x) => a + x.tokens.attempts, 0);
        history = {
          agentByModel: Object.fromEntries(rows.map((r) => [r.model, Number(r.tokens)])),
          judgePerAttempt: n ? stats.reduce((a, x) => a + x.tokens.judge, 0) / n : null,
          claimPerAttempt: nc ? claimed.reduce((a, x) => a + x.tokens.claim, 0) / nc : null,
          runs: runs.length,
        };
      }
    }
    return estimateRun({ tasks, models: plan.models, modes: plan.modes, repeats: plan.repeats, claims, ...(history ? { history } : {}) });
  }

  /** Estimate a run without starting it (evals spec C4): same input as `createRun`, nothing is written. */
  async estimateRun(tenantId: string, input: Omit<CreateRunInput, 'createdBy'>): Promise<RunEstimate> {
    const { env } = await this.serverAndEnv(tenantId, input.serverId, input.environmentId);
    if (input.suiteId) await this.suiteOf(tenantId, input.serverId, input.suiteId);
    const plan = await this.runPlan(tenantId, input, env);
    return this.planEstimate(tenantId, plan, input.taskKeys ?? null, input.claims !== false);
  }

  async run(tenantId: string, id: string): Promise<EvalRunRowDb> {
    const r = await this.d.db.selectFrom('eval_runs').selectAll().where('id', '=', id).where('tenant_id', '=', tenantId).executeTakeFirst();
    if (!r) throw AppError.notFound('Eval run');
    return r;
  }

  async cancel(tenantId: string, id: string): Promise<EvalRunRowDb> {
    this.cancels.get(id)?.abort(new Error('cancelled'));
    const r = await this.run(tenantId, id);
    if (r.status === 'queued' || r.status === 'running') await this.d.db.updateTable('eval_runs').set({ status: 'cancelled', ended_at: this.d.clock.now() }).where('id', '=', id).where('tenant_id', '=', tenantId).execute();
    return this.run(tenantId, id);
  }

  private async executeRun(tenantId: string, runId: string, opts: { quick: boolean; createdBy: string | null; transcriptMaxChars?: number | null; maxRunTokens?: number; concurrency?: number; callBudget?: 'announce'; suggest?: false; claims?: false }): Promise<void> {
    const ac = new AbortController();
    this.cancels.set(runId, ac);
    const db = this.d.db;
    // per-attempt eval keys still active (revoked on session close; any left are revoked when the run ends)
    const openKeys = new Set<string>();
    let refKey: { id: string; token: string } | null = null;
    try {
      let run = await this.run(tenantId, runId);
      await db.updateTable('eval_runs').set({ status: 'running', started_at: this.d.clock.now() }).where('id', '=', runId).where('tenant_id', '=', tenantId).execute();
      const server = await this.d.servers.get(tenantId, run.server_id);
      const env = (await this.d.servers.environments(run.server_id)).find((e) => e.id === run.environment_id)!;
      if ((await this.suiteTasks(tenantId, run.suite_id)).length === 0) {
        const suite = await this.generateSuite(tenantId, run.server_id, { ...(opts.quick ? { counts: QUICK_COUNTS } : {}), createdBy: opts.createdBy, intoSuiteId: run.suite_id });
        // never run (and score) an empty suite: fail the run with the generator's reasons
        if (suite.task_count === 0) throw new Error(`The generator produced no valid tasks. ${generatorProblems(suite)}`);
        run = await this.run(tenantId, runId);
      }
      // assertions name tools by stable key (fallback: name, or the pre-overlay name): survive overlay renames
      const buildTools = await this.d.builds.tools(run.build_id);
      const meta = this.suiteMeta(await this.suiteOf(tenantId, run.server_id, run.suite_id));
      // tasks the calibration gate rejected are never run or scored
      const rejected = new Set((meta.calibration?.tasks ?? []).filter((t) => t.status === 'rejected').map((t) => t.key));
      let tasks = resolveTaskTools((await this.suiteTasks(tenantId, run.suite_id)).map(taskFromRow), buildTools).filter((t) => t.enabled && !rejected.has(t.key));
      const keys = parseJsonColumn<string[]>(run.task_keys);
      if (keys?.length) tasks = tasks.filter((t) => keys.includes(t.key));
      const models = parseJsonColumn<string[]>(run.models) ?? [];
      const modes = parseJsonColumn<Array<'tool' | 'code'>>(run.modes) ?? ['tool'];
      const llm = await this.llm(tenantId);
      const effort = await this.d.settings.get('evalEffort', tenantId);
      const fallbacks = await this.d.settings.get('evalFallbacks', tenantId);
      const judgeModel = await this.judgeModel(tenantId, models[0]!);
      // evals spec C1: one claim call per attempt, by the fixed claim model (or the judge's without its key)
      const claims = opts.claims === false ? null : await this.claimModel(tenantId, judgeModel, llm, models[0]!);
      const total = tasks.length * models.length * modes.length * run.repeats;
      const existing = new Set((await db.selectFrom('eval_task_runs').where('tenant_id', '=', tenantId).select(['task_id', 'model', 'mode', 'attempt']).where('run_id', '=', runId).execute()).map((r) => `${r.task_id}|${r.model}|${r.mode}|${r.attempt}`));
      const taskIds = new Map((await this.suiteTasks(tenantId, run.suite_id)).map((t) => [t.key, t.id]));
      const usage: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }> = {};
      const isTemp = (await db.selectFrom('builds').where('tenant_id', '=', tenantId).select('temporary').where('id', '=', run.build_id).executeTakeFirst())?.temporary === 1;
      const pinned = env.build_id;
      const buildHeader = isTemp || (pinned && pinned !== run.build_id) ? run.build_id : null;
      // P3-03: a live run (agents on the real API, opted in) has no ground truth: the reference outcome on the mock
      // says nothing about the API's data. It is graded by the judge and the audit log.
      const live = upstreamIsMock(env) ? null : runLive(run);
      if (!upstreamIsMock(env) && !live) throw new Error(`The ${env.slug} environment calls a real API and the run did not opt in (live)`);
      // ground truth: each task's reference calls on a fresh mock namespace with the attempts' seed and data version
      // (the data plane routes reference sessions to the environment's mock, whatever its upstream)
      if (!live) refKey = await this.evalKey(tenantId, run.server_id, env.id, refScopes(tasks), `eval ${runId.slice(-6)} ground truth`);
      const groundTruthOf = refKey ? this.taskGroundTruth(server, env, refKey, meta.mockDataVersion, buildHeader) : undefined;
      const outcome = await runSuiteDetailed({
        llm,
        tasks,
        models,
        modes,
        repeats: run.repeats,
        judgeModel,
        settings: { effort, fallbacks: fallbacks === 'default', ...(opts.transcriptMaxChars !== undefined ? { transcriptMaxChars: opts.transcriptMaxChars } : {}) },
        signal: ac.signal,
        hasResult: (k) => existing.has(k),
        ...(groundTruthOf ? { groundTruth: groundTruthOf } : {}),
        ...(live ? { grading: 'live' as const } : {}),
        ...(opts.maxRunTokens ? { maxRunTokens: opts.maxRunTokens } : {}),
        ...(opts.concurrency ? { concurrency: opts.concurrency } : {}),
        ...(opts.callBudget ? { callBudget: opts.callBudget } : {}),
        ...(meta.limits ? { limits: meta.limits } : {}),
        ...(claims ? { claims: { model: claims.model } } : {}),
        openSession: async (ctx) =>
          live
            ? this.liveAttemptSession(tenantId, run.server_id, server, env, ctx.mode, live, buildHeader, openKeys)
            : this.attemptSession(tenantId, run.server_id, server, env, ctx.mode, () => attemptNamespace(runId, ctx.key, meta.mockDataVersion, taskMockScale(ctx.task)), buildHeader, openKeys, ctx.task.seedState ?? null),
        onResult: async (r) => {
          const u = (usage[r.model] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
          u.inputTokens += r.inputTokens;
          u.outputTokens += r.outputTokens;
          u.cacheReadTokens += r.cacheReadTokens;
          u.cacheWriteTokens += r.cacheWriteTokens;
          this.d.metrics?.evalTaskRuns.inc({ model: r.model, mode: r.mode, passed: String(r.passed) });
          this.d.metrics?.llmTokens.inc({ model: r.model, kind: 'input' }, r.inputTokens);
          this.d.metrics?.llmTokens.inc({ model: r.model, kind: 'output' }, r.outputTokens);
          this.d.metrics?.llmTokens.inc({ model: r.model, kind: 'cache_read' }, r.cacheReadTokens);
          await db
            .insertInto('eval_task_runs')
            .values({
              id: newId(),
              tenant_id: tenantId,
              run_id: runId,
              task_id: taskIds.get(r.taskKey) ?? r.taskKey,
              model: r.model,
              mode: r.mode,
              attempt: r.attempt,
              passed: r.passed ? 1 : 0,
              assertion_results: toJsonColumn(r.assertionResults),
              judge: r.judge ? toJsonColumn(r.judge) : null,
              failure_cause: r.failureCause,
              framing_ok: r.framingPassed ? 1 : 0,
              tool_calls: r.toolCalls,
              scripts: r.scripts,
              input_tokens: r.inputTokens,
              output_tokens: r.outputTokens,
              cache_read_tokens: r.cacheReadTokens,
              cache_write_tokens: r.cacheWriteTokens,
              latency_ms: Math.round(r.latencyMs),
              served_by_model: r.servedByModel,
              fallback_used: r.fallbackUsed ? 1 : 0,
              task_id_neurouter: r.neurouterTaskId,
              claim: r.claim ?? null,
              claim_version: r.claimVersion ?? null,
              transcript: gz({ transcript: r.transcript, calls: r.calls, endReason: r.endReason, error: r.error, primaryTool: r.primaryTool, referenceCallCount: r.referenceCallCount, category: r.category, taskKey: r.taskKey, upstreamCalls: r.upstreamCalls, callBudget: r.callBudget, overBudget: r.overBudget, judgeUsage: r.judgeUsage, toolsListBytes: r.toolsListBytes, framingPassed: r.framingPassed, judgeVotes: r.judgeVotes ?? null, limits: r.limits ?? null, ...(r.llmRetries?.length ? { llmRetries: r.llmRetries } : {}), ...(r.trips ? { trips: r.trips } : {}), ...(typeof r.announcedBudget === 'number' ? { announcedBudget: r.announcedBudget } : {}), ...(r.claimUsage ? { claimUsage: r.claimUsage } : {}) }),
              created_at: this.d.clock.now(),
            })
            .execute();
        },
        onProgress: (done) => {
          void db.updateTable('eval_runs').where('tenant_id', '=', tenantId).set({ progress: toJsonColumn({ done, total }) }).where('id', '=', runId).execute().catch(() => {});
          this.d.onProgress?.(tenantId, runId, done, total);
        },
      });
      if (ac.signal.aborted) return;
      const all = await this.taskResults(tenantId, runId);
      const lint = (await db.selectFrom('builds').where('tenant_id', '=', tenantId).select('lint_score').where('id', '=', run.build_id).executeTakeFirst())?.lint_score ?? 0;
      const score = { ...scoreRun({ tasks, results: all, models, modes, lintScore: lint }), incomplete: outcome.incomplete };
      // evals spec C3: rates with ranges (pass rate, said done but wasn't) and the actual tokens, beside the score
      const stats = runStats(all, { models, modes });
      await db
        .updateTable('eval_runs').where('tenant_id', '=', tenantId)
        .set({ status: 'succeeded', score: toJsonColumn(score), stats: toJsonColumn(stats), headline: score.headline, recommended_mode: score.recommendedMode, confidence: score.confidence, usage: toJsonColumn(usage), progress: toJsonColumn({ done: total, total }), ended_at: this.d.clock.now() })
        .where('id', '=', runId)
        .execute();
      // B3: the suggestion LLM spends from the same --max-run-tokens cap as the attempts and judges
      const suggestBudget = opts.maxRunTokens ? Math.max(0, opts.maxRunTokens - outcome.tokensUsed) : null;
      if (run.trigger === 'suggestion_verify') await this.finishVerify(tenantId, runId);
      else if (opts.suggest !== false) await this.createSuggestions(tenantId, runId, { maxTokens: suggestBudget }).catch((err: unknown) => this.d.log.warn({ err, runId }, 'suggestion generation failed'));
    } catch (err) {
      const msg = err instanceof AppError ? err.message : (err as Error).message;
      this.d.log.warn({ err, runId }, 'eval run failed');
      await db.updateTable('eval_runs').where('tenant_id', '=', tenantId).set({ status: ac.signal.aborted ? 'cancelled' : 'failed', error: msg.slice(0, 1000), ended_at: this.d.clock.now() }).where('id', '=', runId).execute();
    } finally {
      this.cancels.delete(runId);
      if (refKey) await this.d.keys.revoke(tenantId, refKey.id, null).catch((err: unknown) => this.d.log.warn({ err, runId }, 'eval key revoke failed'));
      for (const id of openKeys) await this.d.keys.revoke(tenantId, id, null).catch((err: unknown) => this.d.log.warn({ err, runId }, 'eval key revoke failed'));
    }
  }

  /** The attempt's calls from the audit log (incl. inner script calls), by its eval key. */
  private async observedCalls(tenantId: string, apiKeyId: string): Promise<ObservedCall[]> {
    await this.d.auditStore.flush(5000);
    const rows = await this.d.auditStore.query({ tenantId, from: 0, to: this.d.clock.now() + 60_000, limit: 2000, order: 'asc', kinds: ['tool_call', 'ops_call', 'script_run'], principal: apiKeyId } as never);
    // assertions check the clear arguments (eval-only, in memory); the audit log keeps them redacted
    const clear = this.d.ports.evalArgs?.peek(apiKeyId);
    return rows.rows.map((r) => ({
      tool: r.tool_name ?? '',
      arguments: ((clear?.get(r.id) as Record<string, unknown> | undefined) ?? parseJsonColumn<Record<string, unknown>>(r.params_redacted) ?? {}) as Record<string, unknown>,
      status: r.status,
      decision: r.decision,
      via: r.via ?? 'direct',
      write: Number(r.write) === 1 && r.kind === 'tool_call',
      scriptRunId: r.script_run_id,
      ts: Number(r.ts),
    }));
  }

  /** Stored attempt results, rebuilt as TaskRunResult (scoring, suggestions, resume). */
  async taskResults(tenantId: string, runId: string): Promise<TaskRunResult[]> {
    const rows = await this.d.db.selectFrom('eval_task_runs as r').where('r.tenant_id', '=', tenantId).innerJoin('eval_tasks as t', 't.id', 'r.task_id').select(['r.id', 'r.model', 'r.mode', 'r.attempt', 'r.passed', 'r.assertion_results', 'r.judge', 'r.failure_cause', 'r.framing_ok', 'r.tool_calls', 'r.scripts', 'r.input_tokens', 'r.output_tokens', 'r.cache_read_tokens', 'r.cache_write_tokens', 'r.latency_ms', 'r.served_by_model', 'r.fallback_used', 'r.task_id_neurouter', 'r.transcript', 'r.claim', 'r.claim_version', 't.key', 't.category']).where('r.run_id', '=', runId).execute();
    return rows.map((r) => {
      const tr = gunz<{ transcript: TaskRunResult['transcript']; calls: ObservedCall[]; endReason: TaskRunResult['endReason']; error: string | null; primaryTool: string | null; referenceCallCount: number; framingPassed?: boolean | null; judgeVotes?: TaskRunResult['judgeVotes']; limits?: TaskRunResult['limits'] | null; llmRetries?: TaskRunResult['llmRetries']; trips?: TaskRunResult['trips']; announcedBudget?: number | null; claimUsage?: TaskRunResult['claimUsage'] } & Pick<TaskRunResult, 'upstreamCalls' | 'callBudget' | 'overBudget' | 'judgeUsage' | 'toolsListBytes'>>(r.transcript);
      return {
        key: `${r.key}|${r.model}|${r.mode}|${r.attempt}`,
        taskKey: r.key,
        category: r.category,
        model: r.model,
        mode: r.mode,
        attempt: r.attempt,
        passed: r.passed === 1,
        // null = framing not offered (contract 2): kept in the transcript blob, the framing_ok column is NOT NULL (B2)
        framingPassed: tr && 'framingPassed' in tr ? (tr.framingPassed ?? null) : r.framing_ok === 1,
        assertionResults: parseJsonColumn(r.assertion_results) ?? [],
        judge: parseJsonColumn(r.judge),
        failureCause: (r.failure_cause as TaskRunResult['failureCause']) ?? null,
        primaryTool: tr?.primaryTool ?? null,
        toolCalls: r.tool_calls,
        scripts: r.scripts,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheWriteTokens: r.cache_write_tokens,
        latencyMs: r.latency_ms,
        servedByModel: r.served_by_model,
        fallbackUsed: r.fallback_used === 1,
        neurouterTaskId: r.task_id_neurouter,
        referenceCallCount: tr?.referenceCallCount ?? 0,
        endReason: tr?.endReason ?? 'end_turn',
        error: tr?.error ?? null,
        transcript: tr?.transcript ?? [],
        calls: tr?.calls ?? [],
        ...(tr?.upstreamCalls !== undefined ? { upstreamCalls: tr.upstreamCalls, callBudget: tr.callBudget ?? null, overBudget: tr.overBudget ?? false } : {}),
        ...(tr?.judgeUsage ? { judgeUsage: tr.judgeUsage } : {}),
        ...(tr?.toolsListBytes !== undefined ? { toolsListBytes: tr.toolsListBytes } : {}),
        ...(tr?.judgeVotes ? { judgeVotes: tr.judgeVotes } : {}),
        ...(tr?.limits ? { limits: tr.limits } : {}),
        ...(tr?.llmRetries?.length ? { llmRetries: tr.llmRetries } : {}),
        ...(tr?.trips ? { trips: tr.trips } : {}),
        ...(typeof tr?.announcedBudget === 'number' ? { announcedBudget: tr.announcedBudget } : {}),
        ...(r.claim ? { claim: r.claim as TaskRunResult['claim'], claimVersion: r.claim_version } : {}),
        ...(tr?.claimUsage ? { claimUsage: tr.claimUsage } : {}),
      } as TaskRunResult;
    });
  }

  score(run: EvalRunRowDb): ReadinessScore | null {
    return parseJsonColumn<ReadinessScore>(run.score);
  }

  /** The run's rates with ranges (null: runs from before 0029, "not measured"). */
  stats(run: Pick<EvalRunRowDb, 'stats'>): RunStats | null {
    return parseJsonColumn<RunStats>(run.stats);
  }

  estimate(run: Pick<EvalRunRowDb, 'estimate'>): RunEstimate | null {
    return parseJsonColumn<RunEstimate>(run.estimate);
  }

  /* ------------------------------------------------------------------ suggestions (§15.7) */

  private async publishedYaml(tenantId: string, serverId: string): Promise<string> {
    const s = await this.d.servers.get(tenantId, serverId);
    return (await this.d.builds.overlayYaml(s.published_overlay_revision_id)) ?? 'overlay: 1\n';
  }

  /**
   * Fix suggestions for a finished run (§15.7). B3: the suggestion LLM's usage is stored with the run's score
   * (`suggestUsage`), and `maxTokens` (what --max-run-tokens left) bounds it.
   */
  async createSuggestions(tenantId: string, runId: string, opts: { maxTokens?: number | null } = {}): Promise<SuggestionRowDb[]> {
    const run = await this.run(tenantId, runId);
    const results = await this.taskResults(tenantId, runId);
    if (!results.some((r) => !r.passed)) return [];
    const tasks = (await this.suiteTasks(tenantId, run.suite_id)).map(taskFromRow);
    const tools = await this.d.builds.tools(run.build_id);
    const st: SuggestTool[] = tools.map((t) => ({ name: t.name, key: t.key, title: t.title, description: t.description, inputSchema: t.inputSchema, hidden: t.hidden, tags: t.tags, write: t.risk.write, pyName: t.pyName, sourceRef: 'method' in t.sourceRef ? { ...(t.sourceRef.method ? { method: t.sourceRef.method } : {}), ...(t.sourceRef.path ? { path: t.sourceRef.path } : {}), ...(t.sourceRef.operationId ? { operationId: t.sourceRef.operationId } : {}) } : null }));
    const base = await this.publishedYaml(tenantId, run.server_id);
    const lint = parseJsonColumn<{ rules: Array<{ rule: string; weight: number; score: number; passed: boolean; detail: string }> }>((await this.d.db.selectFrom('builds').where('tenant_id', '=', tenantId).select('lint').where('id', '=', run.build_id).executeTakeFirst())?.lint);
    const llm: LlmClient | null = await this.llm(tenantId).catch(() => null);
    const { suggestions: out, usage } = await suggestDetailed({
      results,
      tasks,
      tools: st,
      llm,
      model: await this.model(tenantId),
      ...(opts.maxTokens !== undefined && opts.maxTokens !== null ? { maxTokens: opts.maxTokens } : {}),
      ...(lint ? { lint: lint as never } : {}),
      validatePatch: async (_yaml, ops) => {
        try {
          const merged = applyOverlayPatch(base, ops as never).yaml;
          const r = await this.d.builds.compileWith(run.server_id, merged);
          return { ok: r.ok, diagnostics: r.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message) };
        } catch (err) {
          return { ok: false, diagnostics: [(err as Error).message] };
        }
      },
      findHiddenTool: async (intent) => {
        const words = new Set((intent.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 3));
        let best: { name: string; n: number } | null = null;
        for (const t of tools.filter((x) => x.hidden)) {
          const n = (`${t.name} ${t.description}`.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => words.has(w)).length;
          if (n > 0 && (!best || n > best.n)) best = { name: t.name, n };
        }
        return best?.name ?? null;
      },
    });
    const score = this.score(run);
    if (score) await this.d.db.updateTable('eval_runs').where('tenant_id', '=', tenantId).set({ score: toJsonColumn({ ...score, suggestUsage: usage }) }).where('id', '=', runId).execute();
    const now = this.d.clock.now();
    const taskIds = new Map((await this.suiteTasks(tenantId, run.suite_id)).map((t) => [t.key, t.id]));
    for (const sgg of out) {
      await this.d.db
        .insertInto('suggestions')
        .values({ id: newId(), tenant_id: tenantId, run_id: runId, server_id: run.server_id, cause: sgg.cause, kind: sgg.kind, tools: toJsonColumn(sgg.tools), affected_task_ids: toJsonColumn(sgg.affectedTaskKeys.map((k) => taskIds.get(k) ?? k)), overlay_patch: JSON.stringify({ yaml: sgg.overlayPatch, ops: sgg.overlayOps }), spec_patch: sgg.specPatch, rationale: sgg.rationale, predicted_delta: sgg.predictedDelta, status: 'proposed', created_at: now, updated_at: now })
        .execute();
    }
    return this.d.db.selectFrom('suggestions').where('tenant_id', '=', tenantId).selectAll().where('run_id', '=', runId).execute();
  }

  async suggestion(tenantId: string, id: string): Promise<SuggestionRowDb> {
    const s = await this.d.db.selectFrom('suggestions').selectAll().where('id', '=', id).where('tenant_id', '=', tenantId).executeTakeFirst();
    if (!s) throw AppError.notFound('Suggestion');
    return s;
  }

  static patchOf(s: Pick<SuggestionRowDb, 'overlay_patch'>): { yaml: string; ops: unknown[] } {
    try {
      const p = JSON.parse(s.overlay_patch) as { yaml?: string; ops?: unknown[] };
      return { yaml: p.yaml ?? s.overlay_patch, ops: p.ops ?? [] };
    } catch {
      return { yaml: s.overlay_patch, ops: [] };
    }
  }

  /** Verify (§15.7 step 5): affected tasks (+20% of passing as a regression guard) on a temporary build. */
  async verify(tenantId: string, id: string, createdBy: string | null): Promise<SuggestionRowDb> {
    const sg = await this.suggestion(tenantId, id);
    const run = await this.run(tenantId, sg.run_id);
    const base = await this.publishedYaml(tenantId, sg.server_id);
    const merged = applyOverlayPatch(base, EvalsService.patchOf(sg).ops as never).yaml;
    const s = await this.d.servers.get(tenantId, sg.server_id);
    const temp = await this.d.builds.build(sg.server_id, s.current_spec_revision_id!, null, { temporary: true, overlayYaml: merged, pin: false });
    if (temp.build.status !== 'ok') throw new AppError('build_failed', 'The suggested patch does not compile');
    const results = await this.taskResults(tenantId, run.id);
    const affectedIds = parseJsonColumn<string[]>(sg.affected_task_ids) ?? [];
    const keyById = new Map((await this.suiteTasks(tenantId, run.suite_id)).map((t) => [t.id, t.key]));
    const affected = affectedIds.map((x) => keyById.get(x) ?? x);
    const passing = [...new Set(results.filter((r) => r.passed).map((r) => r.taskKey))].filter((k) => !affected.includes(k));
    const keys = selectVerifyTasks(affected, passing, 0.2, 7);
    const vr = await this.createRun(tenantId, { serverId: sg.server_id, suiteId: run.suite_id, environmentId: run.environment_id, models: parseJsonColumn<string[]>(run.models), modes: parseJsonColumn(run.modes), repeats: run.repeats, buildId: temp.build.id, taskKeys: keys, live: runLive(run), trigger: 'suggestion_verify', baseRunId: run.id, createdBy });
    await this.d.db.updateTable('suggestions').where('tenant_id', '=', tenantId).set({ status: 'verifying', verify_run_id: vr.id, updated_at: this.d.clock.now() }).where('id', '=', id).execute();
    return this.suggestion(tenantId, id);
  }

  private async finishVerify(tenantId: string, verifyRunId: string): Promise<void> {
    const sg = await this.d.db.selectFrom('suggestions').where('tenant_id', '=', tenantId).selectAll().where('verify_run_id', '=', verifyRunId).executeTakeFirst();
    if (!sg) return;
    const vr = await this.run(tenantId, verifyRunId);
    const base = await this.run(tenantId, sg.run_id);
    const keys = parseJsonColumn<string[]>(vr.task_keys) ?? [];
    const after = (await this.taskResults(tenantId, verifyRunId)).filter((r) => keys.includes(r.taskKey));
    const before = (await this.taskResults(tenantId, base.id)).filter((r) => keys.includes(r.taskKey));
    const rate = (rs: TaskRunResult[]) => (rs.length ? rs.filter((r) => r.passed).length / rs.length : 0);
    const suiteSize = (await this.suiteTasks(tenantId, base.suite_id)).filter((t) => t.enabled === 1).length || 1;
    const delta = Math.round(100 * 0.45 * (rate(after) - rate(before)) * (keys.length / suiteSize));
    await this.d.db.updateTable('suggestions').where('tenant_id', '=', tenantId).set({ status: 'verified', verified_delta: delta, updated_at: this.d.clock.now() }).where('id', '=', sg.id).execute();
  }

  /** Apply (§14.11): write the patch into the overlay draft, or publish it as a new revision. */
  /**
   * Writes a suggestion's patch into the server's overlay draft (shared draft; its change list is recomputed against
   * the published overlay). Publishing a suggestion goes through the overlay publisher (the API route), which applies
   * only the suggestion's ops onto the published overlay and keeps the draft.
   */
  async apply(tenantId: string, id: string, by: string | null): Promise<{ suggestion: SuggestionRowDb; draftYaml: string }> {
    const sg = await this.suggestion(tenantId, id);
    const ops = EvalsService.patchOf(sg).ops;
    const draft = await this.d.db.selectFrom('overlay_drafts').where('tenant_id', '=', tenantId).selectAll().where('server_id', '=', sg.server_id).executeTakeFirst();
    const published = await this.publishedYaml(tenantId, sg.server_id);
    const yaml = applyOverlayPatch(draft?.yaml ?? published, ops as never).yaml;
    const changes = diffOverlays(published, yaml);
    const now = this.d.clock.now();
    const cur = await this.d.db.selectFrom('servers').where('tenant_id', '=', tenantId).select('published_overlay_revision_id').where('id', '=', sg.server_id).executeTakeFirst();
    const basedOn = cur?.published_overlay_revision_id ? ((await this.d.db.selectFrom('overlay_revisions').where('tenant_id', '=', tenantId).select('rev').where('id', '=', cur.published_overlay_revision_id).executeTakeFirst())?.rev ?? null) : null;
    const row = { yaml, change_count: changes.length, changes: toJsonColumn(changes), updated_by: by, updated_at: now };
    if (draft) await this.d.db.updateTable('overlay_drafts').where('tenant_id', '=', tenantId).set(row).where('server_id', '=', sg.server_id).execute();
    else await this.d.db.insertInto('overlay_drafts').values({ server_id: sg.server_id, tenant_id: tenantId, based_on_rev: basedOn, ...row }).execute();
    await this.d.db.updateTable('suggestions').where('tenant_id', '=', tenantId).set({ status: 'applied', updated_at: now }).where('id', '=', id).execute();
    return { suggestion: await this.suggestion(tenantId, id), draftYaml: yaml };
  }

  async dismiss(tenantId: string, id: string): Promise<SuggestionRowDb> {
    await this.suggestion(tenantId, id);
    await this.d.db.updateTable('suggestions').where('tenant_id', '=', tenantId).set({ status: 'dismissed', updated_at: this.d.clock.now() }).where('id', '=', id).execute();
    return this.suggestion(tenantId, id);
  }
}
