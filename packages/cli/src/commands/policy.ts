import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { ToolDef } from '@neurouter/shared';
import { checkPolicyLayer, parsePolicyCases, parsePolicyRules, policyErrorCount, runPolicyCases, type LayerValidation } from '@neurouter/server';

/**
 * `neurouter policy validate|compile|test`: policy layers checked offline against a build's tools (`tools.json` from
 * `neurouter compile --out`) or an exported Cedar schema (`GET /api/servers/:id/builds/:buildId/cedar-schema`).
 */

export interface LayerOpts {
  rules?: string;
  cedar?: string;
  scope?: string;
  defaultEffect?: string;
  tools?: string;
  schema?: string;
}

/** Shorthand rules from YAML or JSON: a list, or `{ policies: [...] }` / `{ rules: [...] }`. */
export function readRules(file: string | undefined) {
  if (!file) return [];
  try {
    return parsePolicyRules(parseYaml(readFileSync(file, 'utf8')));
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`, { cause: err });
  }
}

/** Tools from `neurouter compile --out` (`{ tools: [...] }`) or a plain array of tool definitions. */
export function readTools(file: string): ToolDef[] {
  const j = JSON.parse(readFileSync(file, 'utf8')) as ToolDef[] | { tools?: ToolDef[] };
  const tools = Array.isArray(j) ? j : j.tools;
  if (!Array.isArray(tools)) throw new Error(`${file}: expected tools.json from \`neurouter compile --out\``);
  return tools;
}

/** The exported schema: Cedar schema text, or the API response `{ schema }`. */
function readSchema(file: string): string {
  const text = readFileSync(file, 'utf8');
  if (text.trimStart().startsWith('{')) {
    const j = JSON.parse(text) as { schema?: unknown };
    if (typeof j.schema === 'string') return j.schema;
  }
  return text;
}

function layerOf(o: LayerOpts) {
  const scope = (o.scope ?? 'env') === 'org' ? 'org' : 'env';
  if (o.scope && o.scope !== 'org' && o.scope !== 'env') throw new Error('--scope is env or org');
  const defaultEffect = o.defaultEffect ?? 'allow';
  if (defaultEffect !== 'allow' && defaultEffect !== 'deny') throw new Error('--default-effect is allow or deny');
  return { scope, defaultEffect, shorthand: readRules(o.rules), cedar: o.cedar ? readFileSync(o.cedar, 'utf8') : null } as const;
}

function check(o: LayerOpts): LayerValidation {
  return checkPolicyLayer(layerOf(o), { ...(o.tools ? { tools: readTools(o.tools) } : {}), ...(o.schema ? { schema: readSchema(o.schema) } : {}) });
}

function printIssues(v: LayerValidation): number {
  for (const i of [...v.issues, ...v.builds.flatMap((b) => [...b.errors, ...b.warnings])]) console.error(`${i.severity}: ${i.code}: ${i.policyId ? `${i.policyId}: ` : ''}${i.message}`);
  return policyErrorCount(v);
}

export async function cmdPolicyValidate(o: LayerOpts): Promise<void> {
  if (!o.tools && !o.schema) console.error('warning: no --tools or --schema: the policies are parsed and linted, not validated against a build');
  const v = check(o);
  const errors = printIssues(v);
  for (const p of v.policies) console.log(`${p.effect.padEnd(6)} ${p.id}${p.appliesTo === null ? '' : `  (applies to ${p.appliesTo} tool${p.appliesTo === 1 ? '' : 's'})`}`);
  if (errors) {
    console.error(`${errors} error(s)`);
    process.exitCode = 1;
  } else console.log('ok');
}

export async function cmdPolicyCompile(o: LayerOpts): Promise<void> {
  const v = check(o);
  const errors = printIssues(v);
  if (v.compiled) console.log(v.compiled);
  if (errors) process.exitCode = 1;
}

export async function cmdPolicyTest(o: LayerOpts & { cases: string; orgRules?: string; orgCedar?: string }): Promise<void> {
  if (!o.tools) throw new Error('--tools is required (tools.json from `neurouter compile --out`)');
  let cases;
  try {
    cases = parsePolicyCases(parseYaml(readFileSync(o.cases, 'utf8')));
  } catch (err) {
    throw new Error(`${o.cases}: ${(err as Error).message}`, { cause: err });
  }
  const tools = readTools(o.tools);
  const env = layerOf({ ...o, scope: 'env' });
  const org = o.orgRules || o.orgCedar ? { shorthand: readRules(o.orgRules), cedar: o.orgCedar ? readFileSync(o.orgCedar, 'utf8') : null } : null;
  // the layers must validate first: the engine would deny every call of a set that does not
  let errors = printIssues(checkPolicyLayer(env, { tools }));
  if (org) errors += printIssues(checkPolicyLayer({ scope: 'org', defaultEffect: 'allow', ...org }, { tools }));
  if (errors) {
    console.error(`${errors} error(s) in the policies; no case was run`);
    process.exitCode = 1;
    return;
  }
  const results = runPolicyCases({ tools, org, env: { shorthand: env.shorthand, cedar: env.cedar }, defaultEffect: env.defaultEffect, cases });
  let failed = 0;
  for (const r of results) {
    if (r.ok) console.log(`PASS ${r.name}: ${r.got}`);
    else {
      failed++;
      console.log(`FAIL ${r.name}: expected ${r.expected}, got ${r.got}${r.message ? ` (${r.message})` : ''}`);
    }
  }
  console.log(`${results.length - failed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}
