import * as z from 'zod';
import { DiagnosticSeverity } from './enums.js';
import type { SpecFormat, ToolKind } from './enums.js';

/**
 * The tool model (backend spec §8.1): the compiler's output and the data plane's input. Plain
 * interfaces for the model itself (it is produced and consumed in-process); zod schemas for the
 * parts that cross the REST API (diagnostics, lint).
 */

export type JsonSchema = Record<string, unknown>;

export interface ToolRisk {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
  write: boolean;
}

export interface HttpParam {
  arg: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  name: string;
  style?: string;
  explode?: boolean;
  required: boolean;
}

export interface HttpBinding {
  type: 'http';
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  pathTemplate: string;
  params: HttpParam[];
  /**
   * `arg` = the single `body` property when not spread; `spread` = body properties are top-level args.
   * `encoding` = the spec's per-property form encoding (OpenAPI `encoding` style/explode), form bodies only.
   */
  body?: { arg: string | null; contentType: 'application/json' | 'application/x-www-form-urlencoded' | 'multipart/form-data'; spread: boolean; properties?: string[]; encoding?: Record<string, { style?: string; explode?: boolean }> };
  successStatuses: number[];
  responseContentType: string | null;
  pagination?: { style: 'link' | 'cursor' | 'offset' | 'page'; param?: string; nextPath?: string };
  idempotencyHeader?: string;
  security: Array<Record<string, string[]>>;
  /**
   * The operation's own server (OpenAPI path- or operation-level `servers`), when it differs from the API's server
   * (`base`, the URL the import offers as the environment's base URL). Calls go to `url` while the environment's
   * base URL is `base`; an environment pointing elsewhere (a proxy, a sandbox) wins.
   */
  server?: { url: string; base: string | null };
  /** An error the API reports in a 2xx response body (overlay `response.error`, or detected at compile time). */
  errorBody?: ErrorBodyRule;
}

/**
 * An error carried by a 2xx response (Slack: HTTP 200 `{"ok": false, "error": "missing_scope"}`). Paths are dot paths
 * into the response body (`error`, `$.error`, `meta.code`).
 */
export interface ErrorBodyRule {
  /** `<path> == <literal>`, `<path> != <literal>`, or `<path>` alone (present and not null, false, 0 or ""). Literals: JSON scalars, or a bare word as a string. */
  when: string;
  /** path of the API's error code */
  code?: string;
  /** path of the API's error message (default: the code) */
  message?: string;
  /** the API's error code → the HTTP status it is treated as (401/403 auth, 404, 409, 422, 429, 5xx); default: from the code's wording */
  status?: Record<string, number>;
  /** `overlay` (`response.error`) or `detected` (a success schema with a boolean `ok` and a string `error`) */
  source: 'overlay' | 'detected';
}

export interface GraphqlBinding {
  type: 'graphql';
  operationType: 'query' | 'mutation';
  document: string;
  variables: Array<{ arg: string; name: string }>;
  resultPath: string[];
  endpointPath?: string;
}

export interface CompositeBinding {
  type: 'composite';
  script: string;
  namespace: string;
  /** Overlay `calls`: tools the script may call even when they are hidden (only from this composite's run). */
  calls?: string[];
  /** Overlay `lib`: shared Python code put before the script. */
  lib?: string;
}

/**
 * What Neurouter recorded about an MCP upstream tool when it compiled the snapshot (docs/mcp-upstreams.md): the
 * fingerprints the change review and drift checks compare, independent of the overlay.
 */
export interface McpUpstreamFingerprint {
  /** sha256 of the canonical upstream tool definition (name, title, description, schemas, annotations, execution) */
  hash: string;
  /** sha256 of the upstream description (after sanitizing) */
  descriptionHash: string;
  /** sha256 of the canonical upstream input schema */
  inputSchemaHash: string;
  /** required top-level argument names (upstream names) */
  required: string[];
  /** top-level argument names → JSON Schema type (for "type narrowed" checks) */
  argTypes: Record<string, string>;
  /** the risk Neurouter computed from the upstream definition, before the overlay */
  risk: ToolRisk;
  /** why the computed risk differs from the server's own annotations (lint `risk_disagrees`) */
  riskNote?: string;
  /** `x-mcp-header` declarations, sorted (`path=Header`) */
  headers: string[];
  /** the description held text that looks like an instruction to the model (the sentences, clipped) */
  suspicious?: string[];
  outputSchemaPresent: boolean;
}

/** An MCP upstream tool (docs/mcp-upstreams.md): called with `tools/call` on the environment's MCP endpoint. */
export interface McpBinding {
  type: 'mcp';
  /** exact upstream tool name, sent in `tools/call` and `Mcp-Name` */
  toolName: string;
  /** valid `x-mcp-header` parameters: the upstream argument path and the `Mcp-Param-{header}` name */
  headerParams?: Array<{ path: string[]; header: string }>;
  /** 2025-11-25 `execution.taskSupport` (absent = forbidden) */
  taskSupport?: 'forbidden' | 'optional' | 'required';
  /** upstream annotations as received (review and policy context; untrusted) */
  annotations?: Record<string, unknown>;
  outputSchemaPresent: boolean;
  upstream: McpUpstreamFingerprint;
}

export type ToolBinding = HttpBinding | GraphqlBinding | CompositeBinding | McpBinding;

/** Response shaping from the overlay (§8.4 `response`). Paths use the JSONPath subset (`a.b`, `a[]`, `[].x`). */
export interface ResponseShaping {
  include?: string[];
  exclude?: string[];
  flatten?: Record<string, string>;
  maxItems?: number;
  maxBytes?: number;
  redact?: string[];
  /** `include` is a ceiling (overlay `response.strict`): `fields`, `where`, scripts and GraphQL documents stay inside it. */
  strict?: boolean;
}

export interface ToolExample {
  title?: string;
  arguments: Record<string, unknown>;
  /** where the example came from (optional; added by the compiler) */
  source?: 'spec' | 'overlay';
}

export type ToolSourceRef = { operationId?: string; method?: string; path?: string; pointer: string } | { rootType: 'Query' | 'Mutation'; field: string } | { mcpTool: string; pointer: string };

/** Argument transforms the request builder applies (overlay `args`). Keys are agent-visible names. */
export interface ArgTransforms {
  /** agent-visible name → original arg name (overlay `args.rename`). */
  renamed?: Record<string, string>;
  /** hidden args (removed from the schema) with their defaults, by original arg name. */
  hidden?: Record<string, unknown>;
  /** defaults applied when the agent omits the arg (agent-visible names). */
  defaults?: Record<string, unknown>;
}

export interface ToolDef {
  /** Exposed MCP name: ^[a-z][a-z0-9_]{0,63}$ */
  name: string;
  /** "<namespace>.<fn>" e.g. "github.issues_create" */
  pyName: string;
  title: string;
  description: string;
  kind: ToolKind;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  binding: ToolBinding;
  risk: ToolRisk;
  tags: string[];
  hidden: boolean;
  pinned: boolean;
  deprecated: boolean;
  examples: ToolExample[];
  pySignature: string;
  sourceRef: ToolSourceRef;
  shaping?: ResponseShaping;
  args?: ArgTransforms;
  /** Overlay selector keys that touched this tool. */
  overlayApplied: string[];
  /** Stable selector key of the source operation: `operationId:<id>`, `"<METHOD> <path>"`, `graphql:<Root>.<field>`, `mcp:<upstream name>` or `composite:<name>`. */
  key: string;
  /** sha256(JCS of the agent-visible definition). */
  defHash: string;
  /**
   * The copy-ready example agents see (contract 2), checked by the compiler: validated against the input schema and
   * run against a throwaway mock (lint `example_runs`). Absent in builds compiled before 0.3.
   */
  checkedExample?: { arguments: Record<string, unknown>; source: 'overlay' | 'spec' | 'synthesized'; runs: boolean | null; conforms: boolean | null; problem?: string; curatedProblem?: string };
  /** Overlay `readBack` (contract 2): the read that labels the write's target and shows before/after values. */
  readBack?: { tool: string; label?: string[] };
}

export const Diagnostic = z.object({
  severity: DiagnosticSeverity,
  code: z.string(),
  message: z.string(),
  /** JSON pointer into the spec (e.g. `/paths/~1pets/get`). */
  pointer: z.string().optional(),
  /** Overlay selector path (e.g. `tools["operationId:listPets"].args.hide`). */
  overlayPath: z.string().optional(),
  line: z.number().int().optional(),
  col: z.number().int().optional(),
  excerpt: z.string().optional(),
});
export type Diagnostic = z.infer<typeof Diagnostic>;

export const LintRule = z.enum([
  'description_present',
  'description_actionable',
  'params_described',
  'params_typed',
  'names_clear',
  'toolset_size',
  'output_shaped',
  'examples_present',
  'writes_marked',
  'schema_depth',
  // contract 2 description standard (P5)
  'example_runs',
  'destructive_marked',
  'has_more_without_cursor',
  'envelope_conformance',
  'first_sentence',
  'description_length',
  'enum_in_schema',
  // MCP upstreams (docs/mcp-upstreams.md)
  'risk_disagrees',
  'description_suspicious',
]);
export type LintRule = z.infer<typeof LintRule>;

export const LintFinding = z.object({
  rule: LintRule,
  severity: DiagnosticSeverity,
  tool: z.string().optional(),
  message: z.string(),
  /** Suggested overlay patch operations (OverlayPatchOp[]), when the fix is mechanical. */
  fix: z.array(z.record(z.string(), z.unknown())).optional(),
});
export type LintFinding = z.infer<typeof LintFinding>;

export const LintRuleResult = z.object({ rule: LintRule, weight: z.number(), score: z.number().min(0).max(1), passed: z.boolean(), detail: z.string() });
export type LintRuleResult = z.infer<typeof LintRuleResult>;

export const LintReport = z.object({ score: z.number().int().min(0).max(100), rules: z.array(LintRuleResult), findings: z.array(LintFinding) });
export type LintReport = z.infer<typeof LintReport>;

export interface CompileInput {
  spec: { bytes: Uint8Array; format?: SpecFormat | 'openapi' | 'graphql-sdl' | 'graphql-introspection'; baseUrlHint?: string; graphql?: { selectionDepth?: number; endpointPath?: string }; mcp?: { annotationTrust?: 'verify' | 'trust' | 'ignore' } };
  overlay?: string;
  /** Python namespace (the server slug with `-` → `_`). */
  namespace: string;
  options?: { maxTools?: number; discovery?: 'auto' | 'full' | 'search'; pinned?: string[] };
}
