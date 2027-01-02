import type { ToolDef } from '@neurouter/shared';

/**
 * Data-plane functions the console uses, injected by the composition root (`deps.ts`) so the
 * control plane never imports the data plane (A1).
 */
/** One Test connection probe (no credential is sent, except a saved environment's to its saved base URL). */
export interface ConnectionProbe {
  ok: boolean;
  outcome: 'ok' | 'warning' | 'fail';
  latencyMs: number | null;
  status?: number;
  detail: string;
  /** The probe sent the environment's credential and the API rejected it (401). */
  credentialRejected?: true;
}

export interface ConsolePorts {
  /** `search_tools` as the signed-in user (`userId`, a users.id) on one environment (default: the server's mock/dev env). */
  searchTools(tenantId: string, environmentId: string, q: string, format: 'json' | 'python', limit: number, userId: string): Promise<{ tools: Array<Record<string, unknown>>; totalVisible: number; hint?: string; mode?: string }>;
  /**
   * `search_tools` as the signed-in user on one environment, against another build of its server (the overlay editor's
   * search preview runs the published build and a temporary build of the draft). Null when the build is not the server's.
   */
  searchBuild(tenantId: string, environmentId: string, buildId: string, q: string, limit: number, userId: string): Promise<{ tools: Array<{ name: string; title: string; score: number }>; mode: string } | null>;
  /** The exact `tools/list` entry for a tool in an environment (null env = a neutral dev context). */
  agentEntry(tenantId: string, tool: ToolDef, environmentId: string | null, userId: string): Promise<Record<string, unknown>>;
  /** Health probe (no tool) or one read-tool call through the full pipeline (`via: console`). */
  /** `baseUrl`: probe this (unsaved) base URL instead of the saved one (no tool only). */
  testEnvironment(tenantId: string, environmentId: string, toolName: string | undefined, args: Record<string, unknown> | undefined, userId: string, baseUrl?: string): Promise<{ ok: boolean; outcome: 'ok' | 'warning' | 'fail'; latencyMs: number | null; status?: number; credential: 'ok' | 'missing' | 'rejected' | 'not_required'; detail?: string; result?: unknown }>;
  /**
   * "Test connection" of a base URL against a compiled tool list (the wizard's unsaved environment): the same probe
   * as `testEnvironment` without a tool (REST: a real read operation, else HEAD of the base URL; GraphQL: the call URL).
   */
  probeConnection(baseUrl: string, tools: readonly ToolDef[], allowHttp: boolean): Promise<ConnectionProbe>;
  /** The tools `probeConnection` would use from a tool list (a spec preview keeps them; empty = HEAD of the base URL). */
  probeTools(tools: readonly ToolDef[]): ToolDef[];
  /** Mock environments: drop the environment's shared mock state (reseeded on next use, with `seed` if given). */
  resetMock(tenantId: string, environmentId: string, seed?: number): Promise<void>;
  /** Mock sample for a tool (overlay preview): runs the tool against a scratch mock namespace. */
  mockSample(tenantId: string, environmentId: string, tool: ToolDef, userId: string): Promise<unknown>;
  executorStatus(): { mode: 'embedded' | 'remote' | 'local' | 'off'; transport?: 'child' | 'in-process' | 'unix' | 'tcp' | 'websocket' | null; ok: boolean; montyVersion: string | null; poolMax: number; busy: number; detail?: string | null; workerNetwork?: 'isolated' | 'shared' | null };
  /** Whether the user has connected an upstream account (oauth_passthrough broker). */
  upstreamConnected?(tenantId: string, environmentId: string, userId: string): Promise<boolean>;
}
