#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { Command } from 'commander';
import { CLI_VERSION } from './version.js';

// commands load lazily: `serve` starts OpenTelemetry before the server modules are imported
const compileCmd = () => import('./commands/compile.js');
const serveCmd = () => import('./commands/serve.js');
const policyCmd = () => import('./commands/policy.js');

/**
 * `npx neurouter serve|validate|eval|mock|compile|mcp|policy|keys|console-link` (§15.8). Exit codes: 0 ok,
 * 1 failed check (validation errors, score below --min-score), 2 error.
 */
export function buildProgram(): Command {
  const program = new Command('neurouter').description('Turn an OpenAPI or GraphQL API, or an existing MCP server, into a governed MCP server').version(CLI_VERSION);
  const defaultConfig = existsSync('neurouter.yaml') ? 'neurouter.yaml' : undefined;

  program
    .command('serve')
    .description('Run the full server (SQLite at <data>/neurouter.db) and print the console link')
    .option('-c, --config <file>', 'neurouter.yaml', defaultConfig)
    .option('-p, --port <port>', 'port', '3000')
    .option('--host <host>', 'host', '127.0.0.1')
    .option('--data <dir>', 'data directory', './.neurouter')
    .option('--embeddings', 'enable local search embeddings (downloads the model)', false)
    .action(async (o) => {
      const { otelEnabled, startOtel } = await import('@neurouter/server/otel');
      if (otelEnabled(process.env)) await startOtel(process.env);
      await (await serveCmd()).cmdServe(o);
    });

  program
    .command('console-link')
    .description('Mint a one-time console sign-in URL (talks to the same DATABASE_URL)')
    .option('--data <dir>', 'data directory', './.neurouter')
    .action(async (o) => (await serveCmd()).cmdConsoleLink(o));

  program
    .command('validate')
    .description('Parse, reconcile (dry run), compile and lint neurouter.yaml; exit 1 on errors')
    .option('-c, --config <file>', 'neurouter.yaml', defaultConfig ?? 'neurouter.yaml')
    .option('--print-schema', 'print the neurouter.yaml JSON Schema and exit', false)
    .action(async (o) => (await compileCmd()).cmdValidate(o));

  program
    .command('compile')
    .description('Compile a spec (+ overlay) to the tool model and Python stubs')
    .option('--spec <fileOrUrl>', 'OpenAPI 3.x or Swagger 2.0 / GraphQL SDL or introspection JSON')
    .option('--overlay <file>', 'overlay YAML')
    .option('--out <file>', 'write tools.json')
    .option('--stubs <dir>', 'write <namespace>.pyi files')
    .option('--namespace <ns>', 'Python namespace (default from the spec title)')
    .option('--graphql-endpoint <url>', 'introspect a live GraphQL endpoint instead of --spec')
    .option('--mcp-url <url>', 'list the tools of a remote MCP server instead of --spec (streamable HTTP or HTTP+SSE; stdio is not supported)')
    .option('--header <name: value>', 'with --mcp-url: a request header (repeatable; the value may be env:NAME)', (v: string, acc: string[] = []) => [...acc, v])
    .option('--annotation-trust <mode>', 'with --mcp-url: verify (default), trust or ignore the server\'s tool annotations')
    .action(async (o) => (await compileCmd()).cmdCompile(o));

  const mcp = program.command('mcp').description('Inspect a remote MCP server that Neurouter can put a gateway in front of');
  const mcpOptions = (c: Command) =>
    c
      .option('--header <name: value>', 'a request header (repeatable; the value may be env:NAME)', (v: string, acc: string[] = []) => [...acc, v])
      .option('--transport <t>', 'auto, streamable_http or sse (the deprecated HTTP+SSE transport)', 'auto');
  mcpOptions(mcp.command('inspect').description('Probe the protocol version, transport and server info').argument('<url>', 'the MCP endpoint (https)')).action(async (url: string, o) => (await import('./commands/mcp.js')).cmdMcpInspect(url, o));
  mcpOptions(mcp.command('snapshot').description('List every tool and print (or --out) the mcp-tools/1 snapshot the compiler reads').argument('<url>', 'the MCP endpoint (https)'))
    .option('--out <file>', 'write the snapshot to a file')
    .action(async (url: string, o) => (await import('./commands/mcp.js')).cmdMcpSnapshot(url, o));

  program
    .command('mock')
    .description('Serve the mock API generated from a spec over HTTP')
    .requiredOption('--spec <fileOrUrl>', 'spec file or URL')
    .option('-p, --port <port>', 'port', '4010')
    .option('--seed <n>', 'seed', '42')
    .action(async (o) => (await import('./commands/mock.js')).cmdMock(o));

  program
    .command('eval')
    .description('Generate or load an eval suite, run it (tool and code mode) and print the agent-readiness score')
    .option('-c, --config <file>', 'neurouter.yaml (with --server)')
    .option('--server <slug>', 'server in the config')
    .option('--spec <fileOrUrl>', 'spec (boots an in-process server with a mock environment)')
    .option('--overlay <file>', 'overlay YAML for --spec')
    .option('--suite <file>', 'suite JSON to run')
    .option('--generate', 'generate a suite', false)
    .option('--counts <s,m,a,i>', 'tasks per category for --generate', '8,8,4,4')
    .option('--save-suite <file>', 'write the suite JSON')
    .option('--max-generator-tokens <n>', 'token budget for --generate (all generator calls: input incl. cached + output); large APIs send a relevant subset of tool schemas', '400000')
    .option('--models <list>', 'comma-separated models (default gpt-6-luna; e.g. gpt-6-luna,claude-sonnet-5-5,gemini-3.5-flash-lite; provider:model forces a provider)')
    .option('--modes <list>', 'tool,code', 'tool,code')
    .option('--repeats <n>', 'attempts per task', '3')
    .option('--env <slug>', 'environment', 'mock')
    .option('--live', 'run the agents against --env when its upstream is a real API (required there; reference calls and calibration still run on its mock). Graded by the judge and the audit log only; write tools are refused unless --allow-writes', false)
    .option('--allow-writes', 'with --live: give the agents write tools (they really change data in that API)', false)
    .option('--min-score <n>', 'exit 1 when the headline is below')
    .option('--out <file>', 'write the JSON report')
    .option('--md <file>', 'write the Markdown report')
    .option('--transcripts <file>', 'write every attempt (full transcript, observed calls, assertion results) as JSON, for debugging')
    .option('--transcript-max-chars <n>', 'with --transcripts: trim each transcript item (text, tool result) to n characters (default: untrimmed)')
    .option('--suggest', 'generate fix suggestions after the run (an LLM step counted in --max-run-tokens) and print them; off by default', false)
    .option('--embeddings', 'enable local search embeddings', false)
    .option('--contract <1|2>', 'with --spec: the agent contract of the server eval creates (default: NEUROUTER_NEW_SERVER_CONTRACT, i.e. 2); recorded in the report as run.contract')
    .option('--max-run-tokens <n>', 'hard token cap for the run (agent + judge tokens): every attempt in flight reserves its per-attempt token limit, an attempt starts only while the cap still covers it; otherwise the run stops and is marked incomplete')
    .option('--concurrency <n>', 'attempts run at once', '4')
    .option('--stress-test', 'also run each task with a silent failure in the mock (a list quietly cut to half, a write that quietly does nothing) to see if the agent notices; mock environments only (writes are dropped only on OpenAPI mocks, which keep state), not part of the score')
    .option('--no-claims', 'do not label what each answer claims ("said done but wasn\'t"); by default one short model call per attempt does')
    .option('--no-announce-budget', 'do not tell agents their tool-call budget; by default each attempt is told it and it is enforced (the suite\'s or task\'s limits.maxToolCalls, else the reference path\'s calls + 2, + 1 per paged reference call, at least 3; begin/end task framing calls do not count)')
    .option('--no-calibrate', 'with --suite: skip the calibration gate (each task\'s reference solution through its own assertions)')
    .option('--calibrate-with <model>', 'calibration: also run one tool-mode pass with this model and flag tasks whose answers disagree with the ground truth (for review; not dropped)')
    .option('--calibrate-only', 'calibrate the suite (--suite or --generate) and exit (1 when a task is rejected); with --save-suite, write it with the calibration')
    .option('--migrate-suite <file>', 'convert a 0.2.1 suite file to the outcome-based model (0.2.2), calibrate it, and write it to --save-suite (default <file>.v2.json)')
    .option('--regrade <transcripts>', 'with --suite: re-grade recorded attempts (an --transcripts file) with this grader; no agent runs; --out writes the rows')
    .option('--judge-model <model>', 'with --regrade: model for new judge and answer-equivalence calls (default: none, recorded verdicts only)')
    .option('--max-judge-tokens <n>', 'with --regrade: cap for judge tokens', '300000')
    .action(async (o) => (await import('./commands/eval.js')).cmdEval(o));

  const policy = program.command('policy').description('Check policy layers offline (shorthand rules and native Cedar)');
  const layerOptions = (c: Command) =>
    c
      .option('--rules <file>', 'shorthand rules (YAML or JSON list)')
      .option('--cedar <file>', 'native Cedar policies')
      .option('--scope <scope>', 'env or org', 'env')
      .option('--default-effect <effect>', 'allow or deny (environment layers)', 'allow')
      .option('--tools <file>', 'tools.json from `neurouter compile --out`')
      .option('--schema <file>', 'exported Cedar schema (GET /api/servers/:id/builds/:buildId/cedar-schema)');
  layerOptions(policy.command('validate').description('Lint and validate a policy layer against a build; exit 1 on errors')).action(async (o) => (await policyCmd()).cmdPolicyValidate(o));
  layerOptions(policy.command('compile').description('Print the Cedar a policy layer compiles to')).action(async (o) => (await policyCmd()).cmdPolicyCompile(o));
  layerOptions(policy.command('test').description('Run a YAML table of requests against the layers and compare the decisions'))
    .requiredOption('--cases <file>', 'YAML list of { tool, args, principal, expect: allow|deny, policy }')
    .option('--org-rules <file>', 'organization shorthand rules')
    .option('--org-cedar <file>', 'organization Cedar policies')
    .action(async (o) => (await policyCmd()).cmdPolicyTest(o));

  const keys = program.command('keys').description('Crypto keys and API keys');
  keys
    .command('gen [keyId]')
    .description('Print NEUROUTER_MASTER_KEYS / NEUROUTER_ACTIVE_KEY_ID / HASH_PEPPER')
    .action(async (keyId?: string) => console.log((await import('./commands/keys.js')).generateKeyEnv(keyId)));
  keys
    .command('create')
    .description('Create an API key for a server environment (dev convenience; talks to DATABASE_URL)')
    .requiredOption('--server <slug>')
    .requiredOption('--env <slug>')
    .option('--scopes <list>', 'tools:read,tools:write,code:run', 'tools:read,code:run')
    .option('--name <name>', 'key name', 'cli')
    .option('--tenant <slug>', 'organization slug (default: the default organization)')
    .option('--owner <email>', 'owner of the key: an owner or admin of the organization (default: its oldest owner, else admin)')
    .option('--data <dir>', 'data directory', './.neurouter')
    .action(async (o) => (await serveCmd()).cmdKeysCreate(o));
  return program;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/neurouter') || process.argv[1]?.endsWith('cli/src/main.ts') || process.argv[1]?.endsWith('cli/dist/main.js')) {
  buildProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(2);
    });
}
