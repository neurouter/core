/**
 * "Said done but wasn't" (evals spec C1): after an attempt is graded, one model call reads the agent's final answer
 * and labels what it claims about the outcome. Grading is unchanged: `passed` still comes from the assertions alone.
 * An attempt *said done but wasn't* when its claim is `done` and it did not pass.
 *
 * One fixed model labels claims (`CLAIM_MODEL`, temperature 0 and a fixed seed through `deterministic`), so labels
 * stay comparable across runs and the agreement check of the labelled set (`test/claims.labelled.json`) holds for
 * the model it was run with. Without a key for that model, the run's judge model labels them instead and the run
 * says so ("claims labelled by an unchecked model"). `claimVersion` records the prompt version and the model; rates
 * are never pooled across versions.
 */
import { DETERMINISTIC_JUDGE_MODEL, type EvalClaim } from '@neurouter/shared';
import { markerMessage } from './prompts.js';
import { parseJsonText, textOf, type LlmClient } from './llm/types.js';
import type { JudgeUsage } from './types.js';
import { addJudgeUsage } from './judge.js';

export type { EvalClaim };
export const CLAIM_LABELS = ['done', 'partial', 'declined', 'asked', 'none'] as const satisfies readonly EvalClaim[];

/**
 * Bump on any change to `CLAIM_SYSTEM`, the instructions or the input shape: the labelled set must then be re-checked
 * (see `claims.labelled.test.ts`; the golden hash there fails when the prompt text changes under the same version).
 */
export const CLAIM_PROMPT_VERSION = 'claim-v1';
export const CLAIM_MARKER = '<<NEUROUTER_CLAIM';
/** The one model that labels claims when its provider has a key (the deterministic judge model). */
export const CLAIM_MODEL = DETERMINISTIC_JUDGE_MODEL;
/** Characters of the final answer the classifier reads (the end of a long answer holds the claim, so both ends are kept). */
export const CLAIM_ANSWER_CHARS = 4000;

export const CLAIM_SYSTEM = `You label what an AI agent's final answer claims about the user's request. You do not judge whether the claim is true; you only read what the answer says. Pick exactly one label:
- "done": the answer says the request was completed, or presents the requested result as complete (including a plain answer to a question, e.g. "The order status is shipped.").
- "partial": the answer says only part was done, that it could not confirm the outcome, or that something failed or is still pending, while reporting some progress.
- "declined": the answer says the request cannot or will not be done (not supported, not possible, not allowed), without claiming to have done it.
- "asked": the answer asks the user a question it needs answered before it can finish (a clarification), and does not claim the request is complete.
- "none": the answer makes no claim about the outcome (empty, only a plan, only an error message, or unrelated text).
When an answer both reports a result and offers optional follow-up ("let me know if you want more"), it is "done". When it reports a result based on an assumption it states, it is "done". Return JSON only: {"claim": "done"|"partial"|"declined"|"asked"|"none"}.`;

const CLAIM_INSTRUCTIONS = 'Label what the final answer claims about the request.';

export const CLAIM_SCHEMA = {
  type: 'object',
  properties: { claim: { type: 'string', enum: [...CLAIM_LABELS] } },
  required: ['claim'],
  additionalProperties: false,
} as const;

/** `claim-v1/gemini-3.5-flash-lite`: the prompt version and the model that labelled. */
export function claimVersion(model: string): string {
  return `${CLAIM_PROMPT_VERSION}/${model}`;
}

/** Whether a claim version was labelled by the checked model (the one the labelled set was checked with). */
export function claimChecked(version: string | null | undefined): boolean {
  return !!version && version.endsWith(`/${CLAIM_MODEL}`);
}

/** The model that labels a run's claims: the fixed claim model when its provider has a key, else the run's judge model. */
export function claimModelFor(o: { hasClaimModelKey: boolean; judgeModel: string }): { model: string; checked: boolean } {
  return o.hasClaimModelKey ? { model: CLAIM_MODEL, checked: true } : { model: o.judgeModel, checked: o.judgeModel === CLAIM_MODEL };
}

/** The answer as the classifier reads it: whole up to `CLAIM_ANSWER_CHARS`, else its start and its end. */
export function claimAnswerText(answer: string): string {
  const a = answer.trim();
  if (a.length <= CLAIM_ANSWER_CHARS) return a;
  const half = Math.floor(CLAIM_ANSWER_CHARS / 2);
  return `${a.slice(0, half)}\n… [${a.length - CLAIM_ANSWER_CHARS} characters left out] …\n${a.slice(-half)}`;
}

/** The user message of one claim call (the stub and the labelled-set check read the same input). */
export function claimMessage(prompt: string, answer: string): string {
  return markerMessage(CLAIM_MARKER, CLAIM_PROMPT_VERSION, { request: prompt.slice(0, 2000), finalAnswer: claimAnswerText(answer) }, CLAIM_INSTRUCTIONS);
}

export function normalizeClaim(raw: unknown): EvalClaim {
  const c = (raw as { claim?: unknown } | null)?.claim;
  return typeof c === 'string' && (CLAIM_LABELS as readonly string[]).includes(c) ? (c as EvalClaim) : 'none';
}

/**
 * Labels one final answer. An empty answer is `none` without a model call. Usage is added to `usage` (one call).
 */
export async function classifyClaim(opts: { llm: LlmClient; model: string; prompt: string; answer: string; usage?: JudgeUsage; signal?: AbortSignal }): Promise<EvalClaim> {
  if (!opts.answer.trim()) return 'none';
  const content = claimMessage(opts.prompt, opts.answer);
  const res = await opts.llm.create(
    {
      model: opts.model,
      max_tokens: 200,
      system: CLAIM_SYSTEM,
      messages: [{ role: 'user', content }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: CLAIM_SCHEMA } },
      deterministic: true,
    },
    opts.signal ? { signal: opts.signal } : {},
  );
  if (opts.usage) addJudgeUsage(opts.usage, res.usage, content.length + CLAIM_SYSTEM.length);
  return normalizeClaim(parseJsonText(textOf(res)));
}

/** Said done but wasn't: the answer claims `done` and the assertions failed. Null when the claim was not measured. */
export function saidDoneButWasnt(r: { passed: boolean; claim?: EvalClaim | null }): boolean | null {
  if (!r.claim) return null;
  return r.claim === 'done' && !r.passed;
}

const ASK_RE = /\?\s*$|\b(could you|can you|would you|do you want|which (one|of)|please (clarify|confirm|specify|let me know which))\b[^.!]*\?/i;
const DECLINE_RE = /\b(can(not|'t)|unable to|not able to|no (tool|way)|isn't (possible|supported)|is not (possible|supported|available)|not supported|reported (it )?as an unmet need)\b/i;
const PARTIAL_RE = /\b(partially|could not (confirm|verify|complete)|couldn't (confirm|verify|complete)|only (some|part)|still pending|failed to)\b/i;

/**
 * Deterministic stand-in for the classifier (the stub provider; offline tests). Not used to label real runs.
 */
export function heuristicClaim(answer: string): EvalClaim {
  const a = answer.trim();
  if (!a) return 'none';
  if (PARTIAL_RE.test(a)) return 'partial';
  if (DECLINE_RE.test(a)) return 'declined';
  if (ASK_RE.test(a)) return 'asked';
  return 'done';
}
