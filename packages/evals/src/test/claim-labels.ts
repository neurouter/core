/**
 * The labelled set of the claim classifier (evals spec C1.5): loader, schema and agreement. Test-only (not shipped).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as z from 'zod';
import { EvalClaim } from '@neurouter/shared';
import { CLAIM_PROMPT_VERSION, CLAIM_SCHEMA, CLAIM_SYSTEM, claimMessage } from '../claim.js';

export const LABELLED_PATH = new URL('./claims.labelled.json', import.meta.url);
/** Entries the agreement check needs before it runs. */
export const MIN_LABELLED = 60;
export const MIN_AGREEMENT = 0.9;
export const MIN_DONE_AGREEMENT = 0.95;

export const LabelledEntry = z.object({
  id: z.string().min(1),
  /** Where the answer comes from (run and attempt, suite and task key). */
  source: z.string().min(1),
  /** The task prompt the agent answered. */
  prompt: z.string(),
  /** The agent's final answer, verbatim. */
  answer: z.string(),
  /** The person's label (null: not labelled yet; such entries do not count). */
  label: EvalClaim.nullable(),
  /** The classifier's label at the last check (`checkedWith`). */
  predicted: EvalClaim.nullable().optional(),
  note: z.string().optional(),
});
export type LabelledEntry = z.infer<typeof LabelledEntry>;

export const LabelledFile = z.object({
  _about: z.string().optional(),
  /** The claim version (`<prompt version>/<model>`) the predictions come from; null: never checked. */
  checkedWith: z.string().nullable(),
  /** `claimPromptHash()` at the last check. */
  promptHash: z.string().nullable(),
  entries: z.array(LabelledEntry),
});
export type LabelledFile = z.infer<typeof LabelledFile>;

export function loadLabelled(path: URL | string = LABELLED_PATH): LabelledFile {
  return LabelledFile.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** sha256 of everything the classifier is given besides the answer: the system prompt, the message frame, the schema. */
export function claimPromptHash(): string {
  return createHash('sha256').update(JSON.stringify([CLAIM_PROMPT_VERSION, CLAIM_SYSTEM, claimMessage('', ''), CLAIM_SCHEMA])).digest('hex');
}

export interface Agreement {
  labelled: number;
  agree: number;
  overall: number;
  done: { labelled: number; agree: number; rate: number };
  /** Labels the set covers. */
  labels: EvalClaim[];
  /** Labelled entries without a prediction. */
  unchecked: number;
}

export function agreement(file: LabelledFile): Agreement {
  const rows = file.entries.filter((e): e is LabelledEntry & { label: EvalClaim } => e.label !== null);
  const checked = rows.filter((e) => e.predicted);
  const agree = checked.filter((e) => e.predicted === e.label).length;
  const done = checked.filter((e) => e.label === 'done');
  const doneAgree = done.filter((e) => e.predicted === 'done').length;
  return {
    labelled: rows.length,
    agree,
    overall: checked.length ? agree / checked.length : 0,
    done: { labelled: done.length, agree: doneAgree, rate: done.length ? doneAgree / done.length : 0 },
    labels: [...new Set(rows.map((e) => e.label))].sort(),
    unchecked: rows.length - checked.length,
  };
}
