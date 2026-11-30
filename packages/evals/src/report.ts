import { attemptTokens } from './score.js';
import { tripsOf } from './trips.js';
import type { Suggestion } from './suggest.js';
import type { JudgeUsage, ReadinessScore, SuggestUsage, SuiteCalibration, TaskRunResult } from './types.js';

/** CLI/CI report (`EvalReport` ≈ EvalRunDetail + suggestions, §15.8). */
export interface EvalReport {
  version: 1;
  server: { slug: string; name: string };
  /** `contract`: the agent contract the eval server served (1 or 2). `judgeModel`: the model that judged the attempts. */
  run: { id: string | null; models: string[]; modes: string[]; repeats: number; environment: string; buildHash: string | null; provider: string; startedAt: string; endedAt: string; contract?: 1 | 2 | null; judgeModel?: string | null; limits?: AttemptLimits | null; callBudget?: 'announced' | 'off' | null };
  score: ReadinessScore;
  /** Per (model, mode, category): counted attempts (no provider refusals), passes, success, tokens per attempt. */
  categories: CategoryRow[];
  /**
   * `limits`: the task's effective attempt limits, when they differ from `run.limits` (a suite or task override).
   * `announcedBudget`: the tool-call budget its agents were told. Cells list trips (per attempt) before tokens.
   */
  tasks: Array<{ key: string; category: string; prompt: string; limits?: AttemptLimits; announcedBudget?: number | null; cells: TaskCell[] }>;
  topFailures: Array<{ taskKey: string; model: string; mode: string; cause: string | null; detail: string }>;
  suggestions: Suggestion[];
  /** Per model: uncached input, output, cached input read and cache writes (part of input); see `attemptTokens`. */
  usage: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }>;
  /** Suite generation in this run (`eval --generate`): generator model and LLM usage. */
  generator?: { model: string; usage: { calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; totalTokens: number; budgetTokens: number }; tasks: number; diagnostics: number; coverage?: Record<string, number> };
  /** Judge LLM usage of the run (rubric + answer-equivalence judge), per judge model. */
  judgeUsage: Record<string, JudgeUsage>;
  /** Fix-suggestion LLM usage after the run (0.3.4, B3), under the model the suggester called; counted in `--max-run-tokens`. */
  suggestUsage?: SuggestUsage | null;
  /** Attempts the model provider refused (policy filter): excluded from scoring. */
  providerRefusals: number;
  /** The run stopped at `--max-run-tokens`. */
  incomplete?: { reason: string; attemptsRun: number; attemptsPlanned: number } | null;
  /** Calibration gate of the suite (rejected tasks were not run). */
  calibration?: Pick<SuiteCalibration, 'mockDataVersion' | 'passed' | 'rejected' | 'flagged' | 'model'> & { tasks: SuiteCalibration['tasks'] };
}

/** Per-attempt limits (`maxTotalTokens` = uncached input + cached input + output). */
export interface AttemptLimits {
  maxTurns: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  wallMs: number;
}

const sameLimits = (a: AttemptLimits | null | undefined, b: AttemptLimits | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const limitsText = (l: AttemptLimits) => `${l.maxTurns} turns, ${l.maxToolCalls} agent tool calls, ${l.maxTotalTokens} tokens (uncached + cached input + output), ${Math.round(l.wallMs / 1000)} s wall`;

/**
 * Round trips per attempt (counted attempts), reported before tokens: MCP tool calls, LLM turns, `search_tools` calls,
 * and attempts that ended at their tool-call budget. `llmTurnsPerAttempt` is null when no attempt recorded turns.
 */
export interface TripStats {
  mcpCallsPerAttempt: number;
  llmTurnsPerAttempt: number | null;
  searchCallsPerAttempt: number;
  budgetHits: number;
}

export interface CategoryRow extends TripStats {
  model: string;
  mode: string;
  category: string;
  attempts: number;
  passes: number;
  successRate: number;
  tokensPerAttempt: number;
}

export interface TaskCell extends TripStats {
  model: string;
  mode: string;
  passes: number;
  attempts: number;
  failureCause: string | null;
  overBudget: number;
  refusals: number;
  matchedByJudge: number;
  tokensPerAttempt: number;
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** Trip averages over attempts (see `TripStats`). */
export function tripStats(results: TaskRunResult[]): TripStats {
  const t = results.map(tripsOf);
  const n = t.length || 1;
  const turns = t.filter((x) => x.llmTurns !== null);
  return {
    mcpCallsPerAttempt: round1(t.reduce((a, x) => a + x.mcpCalls, 0) / n),
    llmTurnsPerAttempt: turns.length ? round1(turns.reduce((a, x) => a + x.llmTurns!, 0) / turns.length) : null,
    searchCallsPerAttempt: round1(t.reduce((a, x) => a + x.searchCalls, 0) / n),
    budgetHits: t.filter((x) => x.budgetHit).length,
  };
}

const counted = (r: TaskRunResult) => r.failureCause !== 'provider_refusal' && !r.fallbackUsed;

const CATEGORY_ORDER = ['single', 'multi', 'ambiguous', 'impossible'];

/** Success and cost per category of every (model, mode) cell; provider refusals and fallback-served attempts excluded. */
export function categoryRows(results: TaskRunResult[]): CategoryRow[] {
  const m = new Map<string, TaskRunResult[]>();
  for (const r of results) {
    if (!counted(r)) continue;
    const k = `${r.model}|${r.mode}|${r.category}`;
    m.set(k, [...(m.get(k) ?? []), r]);
  }
  const rank = (c: string) => (CATEGORY_ORDER.indexOf(c) + 1 || 9);
  return [...m.values()]
    .map((rs) => {
      const passes = rs.filter((r) => r.passed).length;
      // key order: trips before tokens (JSON readers see them first)
      return { model: rs[0]!.model, mode: rs[0]!.mode, category: rs[0]!.category, attempts: rs.length, passes, successRate: passes / rs.length, ...tripStats(rs), tokensPerAttempt: Math.round(rs.reduce((a, r) => a + attemptTokens(r), 0) / rs.length) };
    })
    .sort((a, b) => a.model.localeCompare(b.model) || a.mode.localeCompare(b.mode) || rank(a.category) - rank(b.category));
}

export function buildReport(
  input: Omit<EvalReport, 'version' | 'tasks' | 'topFailures' | 'usage' | 'generator' | 'judgeUsage' | 'providerRefusals' | 'incomplete' | 'calibration' | 'categories'> & {
    generator?: EvalReport['generator'];
    incomplete?: EvalReport['incomplete'];
    calibration?: EvalReport['calibration'];
    judgeModel?: string;
    suggestUsage?: SuggestUsage | null;
  } & { results: TaskRunResult[]; prompts: Record<string, { category: string; prompt: string }> },
): EvalReport {
  const byTask = new Map<string, TaskRunResult[]>();
  for (const r of input.results) byTask.set(r.taskKey, [...(byTask.get(r.taskKey) ?? []), r]);
  const tasks = [...byTask.entries()].map(([key, rs]) => {
    const byCell = new Map<string, TaskRunResult[]>();
    for (const r of rs) byCell.set(`${r.model}|${r.mode}`, [...(byCell.get(`${r.model}|${r.mode}`) ?? []), r]);
    const cells: TaskCell[] = [...byCell.values()].map((cr) => {
      const c = { model: cr[0]!.model, mode: cr[0]!.mode, passes: 0, attempts: 0, failureCause: null as string | null, overBudget: 0, refusals: 0, matchedByJudge: 0 };
      for (const r of cr) {
        if (r.failureCause === 'provider_refusal') c.refusals++;
        else c.attempts++;
        if (r.passed) c.passes++;
        else if (r.failureCause !== 'provider_refusal') c.failureCause ??= r.failureCause;
        if (r.overBudget) c.overBudget++;
        if (r.assertionResults.some((a) => a.matchedBy === 'judge')) c.matchedByJudge++;
      }
      const ok = cr.filter(counted);
      return { ...c, ...tripStats(ok), tokensPerAttempt: ok.length ? Math.round(ok.reduce((a, r) => a + attemptTokens(r), 0) / ok.length) : 0 };
    });
    const lim = rs.find((r) => r.limits)?.limits;
    const told = rs.find((r) => typeof r.announcedBudget === 'number')?.announcedBudget;
    return { key, category: input.prompts[key]?.category ?? rs[0]!.category, prompt: input.prompts[key]?.prompt ?? '', ...(lim && !sameLimits(lim, input.run.limits) ? { limits: lim } : {}), ...(typeof told === 'number' ? { announcedBudget: told } : {}), cells };
  });
  const topFailures = input.results
    .filter((r) => !r.passed && r.failureCause !== 'provider_refusal')
    .slice(0, 10)
    .map((r) => ({ taskKey: r.taskKey, model: r.model, mode: r.mode, cause: r.failureCause, detail: r.assertionResults.filter((a) => !a.passed).map((a) => a.detail).join('; ') || r.error || '' }));
  const usage: EvalReport['usage'] = {};
  for (const r of input.results) {
    const u = (usage[r.model] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    u.inputTokens += r.inputTokens;
    u.outputTokens += r.outputTokens;
    u.cacheReadTokens += r.cacheReadTokens ?? 0;
    u.cacheWriteTokens += r.cacheWriteTokens ?? 0;
  }
  const judgeUsage: EvalReport['judgeUsage'] = {};
  for (const r of input.results) {
    if (!r.judgeUsage) continue;
    const u = (judgeUsage[input.judgeModel ?? r.model] ??= { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
    for (const k of ['calls', 'inputTokens', 'outputTokens', 'cacheReadTokens'] as const) u[k] += r.judgeUsage[k];
  }
  const providerRefusals = input.results.filter((r) => r.failureCause === 'provider_refusal').length;
  const { results: _r, prompts: _p, judgeModel: _j, ...rest } = input;
  return { version: 1, ...rest, categories: categoryRows(input.results), tasks, topFailures, usage, judgeUsage, providerRefusals };
}

/** Tokens of the suggestion LLM calls (uncached + cached input + output). */
export function suggestTokens(u: SuggestUsage): number {
  return u.inputTokens + u.cacheReadTokens + u.outputTokens;
}

export function renderMarkdown(rep: EvalReport): string {
  const s = rep.score;
  const lines: string[] = [];
  lines.push(`## Neurouter agent-readiness: ${rep.server.name} — **${s.headline}/100** (${s.band.replace('_', ' ')})`, '');
  const cats = rep.categories ?? [];
  const turnsText = (x: number | null) => (x === null ? '–' : x.toFixed(1));
  if (cats.length) {
    lines.push('| Model | Mode | Category | Success | Attempts | MCP calls | LLM turns | search_tools | Budget hits | Tokens / attempt |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const c of cats) lines.push(`| ${c.model} | ${c.mode} | ${c.category} | ${c.passes}/${c.attempts} (${Math.round(c.successRate * 100)}%) | ${c.attempts} | ${(c.mcpCallsPerAttempt ?? 0).toFixed(1)} | ${turnsText(c.llmTurnsPerAttempt ?? null)} | ${(c.searchCallsPerAttempt ?? 0).toFixed(1)} | ${c.budgetHits ?? 0} | ${c.tokensPerAttempt} |`);
    lines.push('');
  }
  if (rep.tasks.length) {
    lines.push('### Trips per task', '', `_Per attempt: MCP tool calls (framing and search included), LLM turns, \`search_tools\` calls; budget hits = attempts that ended at their tool-call budget${rep.run.callBudget === 'announced' ? ' (announced to the agent)' : ''}. Tokens last._`, '');
    lines.push('| Task | Model | Mode | Passed | Budget | MCP calls | LLM turns | search_tools | Budget hits | Tokens / attempt |', '|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const t of rep.tasks)
      for (const c of t.cells) lines.push(`| \`${t.key}\` | ${c.model} | ${c.mode} | ${c.passes}/${c.attempts} | ${t.announcedBudget ?? '–'} | ${(c.mcpCallsPerAttempt ?? 0).toFixed(1)} | ${turnsText(c.llmTurnsPerAttempt ?? null)} | ${(c.searchCallsPerAttempt ?? 0).toFixed(1)} | ${c.budgetHits ?? 0} | ${c.tokensPerAttempt ?? 0} |`);
    lines.push('');
  }
  lines.push(`- Recommended mode: **${s.recommendedMode ?? 'n/a'}** — ${s.recommendationText}`);
  lines.push(`- Confidence: ${s.confidence}; models: ${rep.run.models.join(', ')}; modes: ${rep.run.modes.join(', ')}; repeats: ${rep.run.repeats}; environment: ${rep.run.environment}${rep.run.callBudget ? `; call budget ${rep.run.callBudget}` : ''}${rep.run.contract ? `; agent contract ${rep.run.contract}` : ''}${rep.run.judgeModel ? `; judge: ${rep.run.judgeModel}` : ''}${rep.run.provider === 'stub' ? ' (**stub provider — not a real model**)' : ''}`, '');
  lines.push('| Model | Mode | Score | Success | Avg tokens | of which cached | Tokens / multi-step task | Avg calls | Avg latency | Flaky |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const c of s.cells)
    lines.push(`| ${c.model} | ${c.mode}${c.best ? ' ★' : ''} | ${c.score} | ${Math.round(c.successRate * 100)}% | ${Math.round(c.avgTokens)} | ${Math.round(c.avgCachedTokens ?? 0)} | ${c.avgTokensMulti === null ? '–' : Math.round(c.avgTokensMulti)} | ${c.avgCalls.toFixed(1)} | ${Math.round(c.avgLatencyMs)} ms | ${c.flakyTasks} |`);
  lines.push('', '_Tokens = uncached input + cached input + output, summed over the turns of an attempt (the same for every provider); "of which cached" is input read from the provider\'s prompt cache._');
  const told = rep.run.callBudget === 'announced';
  if (rep.run.limits) lines.push('', `Attempt limits: ${limitsText(rep.run.limits)}${told ? '; tool calls: each task\'s announced budget instead (see Trips per task)' : ''}.`);
  // with an announced budget, a task whose only difference is that budget is not an override
  const onlyBudget = (t: EvalReport['tasks'][number]) => told && rep.run.limits && t.limits && t.announcedBudget === t.limits.maxToolCalls && sameLimits({ ...t.limits, maxToolCalls: rep.run.limits.maxToolCalls }, rep.run.limits);
  for (const t of rep.tasks.filter((x) => x.limits && !onlyBudget(x))) lines.push(`- \`${t.key}\`: ${limitsText(t.limits!)} (task override)`);
  const over = s.cells.reduce((a, c) => a + (c.overBudget ?? 0), 0);
  if (over) lines.push('', `_${over} counted attempt(s) went over their call budget (soft: reported as efficiency, not failed)._`);
  if (rep.providerRefusals) lines.push('', `_${rep.providerRefusals} attempt(s) were refused by the model provider's policy filter (\`provider_refusal\`) and excluded from scoring._`);
  if (rep.incomplete) lines.push('', `**Incomplete run:** ${rep.incomplete.reason}; ${rep.incomplete.attemptsRun} of ${rep.incomplete.attemptsPlanned} attempts ran. Scores cover only those.`);
  const ju = Object.entries(rep.judgeUsage ?? {});
  if (ju.length) lines.push('', `Judge usage: ${ju.map(([m, u]) => `${m}: ${u.calls} calls, ${u.inputTokens + u.cacheReadTokens + u.outputTokens} tokens (input ${u.inputTokens}, cached ${u.cacheReadTokens}, output ${u.outputTokens})`).join('; ')}.`);
  const su = rep.suggestUsage;
  if (su && (su.calls || su.skipped)) lines.push('', `Suggestion usage: ${su.model ?? 'no model'}: ${su.calls} calls, ${suggestTokens(su)} tokens (input ${su.inputTokens}, cached ${su.cacheReadTokens}, output ${su.outputTokens})${su.skipped ? `; ${su.skipped} call(s) skipped for the run token cap (${su.budgetTokens} left)` : ''}.`);
  if (rep.calibration) {
    const c = rep.calibration;
    lines.push('', `Calibration (mock data v${c.mockDataVersion}): ${c.passed} tasks passed with their own reference solution, ${c.rejected} rejected (not run), ${c.flagged} flagged for review${c.model ? ` by ${c.model}` : ''}.`);
    for (const t of c.tasks.filter((x) => x.status !== 'passed')) lines.push(`- \`${t.key}\` ${t.status}: ${t.reasons.join('; ').slice(0, 300)}`);
  }
  lines.push('', '### Score breakdown', '', '| Component | Weight | Score | Detail |', '|---|---:|---:|---|');
  for (const b of s.breakdown) lines.push(`| ${b.label} | ${b.weight} | ${Math.round(b.score * 100)}% | ${b.detail} |`);
  if (rep.generator) {
    const u = rep.generator.usage;
    lines.push('', `Suite generated by ${rep.generator.model}: ${rep.generator.tasks} tasks, ${u.calls} calls, ${u.totalTokens} tokens (input ${u.inputTokens}, cached ${u.cacheReadTokens}, output ${u.outputTokens}; budget ${u.budgetTokens})${rep.generator.diagnostics ? `, ${rep.generator.diagnostics} rejected or short` : ''}.`);
    if (rep.generator.coverage) lines.push('', `Coverage by tag: ${Object.entries(rep.generator.coverage).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}.`);
  }
  if (rep.topFailures.length) {
    lines.push('', '### Top failures', '');
    for (const f of rep.topFailures) lines.push(`- \`${f.taskKey}\` (${f.model}, ${f.mode}): ${f.cause ?? 'failed'} — ${f.detail.slice(0, 200)}`);
  }
  if (rep.suggestions.length) {
    lines.push('', '### Suggested fixes', '');
    for (const sg of rep.suggestions) lines.push(`- **${sg.kind}** ${sg.tools.join(', ')} (+${sg.predictedDelta} pts predicted, ${sg.affectedTaskKeys.length} tasks): ${sg.rationale}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Plain-text table for the terminal. */
export function renderTable(rep: EvalReport): string {
  const s = rep.score;
  const cats = rep.categories ?? [];
  const catRows = [['model', 'mode', 'category', 'success', 'attempts', 'mcp calls', 'llm turns', 'searches', 'budget hits', 'tokens/attempt'], ...cats.map((c) => [c.model, c.mode, c.category, `${c.passes}/${c.attempts} (${Math.round(c.successRate * 100)}%)`, String(c.attempts), (c.mcpCallsPerAttempt ?? 0).toFixed(1), c.llmTurnsPerAttempt === null || c.llmTurnsPerAttempt === undefined ? '-' : c.llmTurnsPerAttempt.toFixed(1), (c.searchCallsPerAttempt ?? 0).toFixed(1), String(c.budgetHits ?? 0), String(c.tokensPerAttempt)])];
  const cw = catRows[0]!.map((_, i) => Math.max(...catRows.map((r) => r[i]!.length)));
  const catTable = cats.length ? `${catRows.map((r) => r.map((x, i) => x.padEnd(cw[i]!)).join('  ').trimEnd()).join('\n')}\n\n` : '';
  const rows = [['model', 'mode', 'score', 'success', 'tokens', 'cached', 'tokens/multi', 'calls'], ...s.cells.map((c) => [c.model, c.mode + (c.best ? '*' : ''), String(c.score), `${Math.round(c.successRate * 100)}%`, String(Math.round(c.avgTokens)), String(Math.round(c.avgCachedTokens ?? 0)), c.avgTokensMulti === null ? '-' : String(Math.round(c.avgTokensMulti)), c.avgCalls.toFixed(1)])];
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const table = rows.map((r) => r.map((x, i) => x.padEnd(w[i]!)).join('  ')).join('\n');
  const fails = rep.topFailures.slice(0, 5).map((f) => `  - ${f.taskKey} [${f.mode}] ${f.cause ?? ''}`).join('\n');
  const judge = Object.values(rep.judgeUsage ?? {}).reduce((a, u) => a + u.inputTokens + u.cacheReadTokens + u.outputTokens, 0);
  const notes = [
    rep.run.contract ? `agent contract ${rep.run.contract}` : '',
    rep.run.callBudget === 'announced' ? 'call budget announced' : '',
    rep.incomplete ? `INCOMPLETE: ${rep.incomplete.reason} (${rep.incomplete.attemptsRun}/${rep.incomplete.attemptsPlanned} attempts)` : '',
    rep.providerRefusals ? `${rep.providerRefusals} provider refusal(s) excluded` : '',
    judge ? `judge tokens: ${judge}` : '',
    rep.suggestUsage?.calls ? `suggestion tokens: ${suggestTokens(rep.suggestUsage)}` : '',
    rep.calibration?.rejected ? `${rep.calibration.rejected} task(s) rejected by calibration` : '',
  ].filter(Boolean);
  return `${catTable}${table}\n\nHeadline: ${s.headline}/100 (${s.band}) · recommended: ${s.recommendedMode ?? 'n/a'} · ${s.recommendationText}${notes.length ? `\n${notes.join(' · ')}` : ''}${fails ? `\nTop failures:\n${fails}` : ''}\n`;
}
