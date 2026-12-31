import { describe, expect, it } from 'vitest';
import { CLAIM_LABELS, CLAIM_MODEL, CLAIM_PROMPT_VERSION, claimVersion } from './claim.js';
import { agreement, claimPromptHash, loadLabelled, MIN_AGREEMENT, MIN_DONE_AGREEMENT, MIN_LABELLED } from './test/claim-labels.js';

/**
 * The claim classifier's agreement with the labelled set (evals spec C1.5). Each answer's label is one that three model
 * families (Claude, OpenAI, Google) gave independently; answers they split on are left out. Until the set
 * holds 60 labelled answers the agreement check is skipped (and says so). The prompt hash below pins the prompt
 * text to its version: changing the prompt without bumping `CLAIM_PROMPT_VERSION` fails here, and a version the set
 * was not re-checked with fails the agreement check.
 */
const PROMPT_HASHES: Record<string, string> = {
  'claim-v1': '11d7e93083d8e1c906532c622f9891230f2f833e923dc964b8e784a49ccc26c3',
};

const file = loadLabelled();
const labelled = file.entries.filter((e) => e.label !== null).length;

describe('claim classifier: labelled set', () => {
  it('the labelled set file is valid', () => {
    expect(file.entries.every((e) => e.answer !== undefined)).toBe(true);
    expect(new Set(file.entries.map((e) => e.id)).size).toBe(file.entries.length);
  });

  it(`the prompt text matches its version (${CLAIM_PROMPT_VERSION}); change the prompt → bump CLAIM_PROMPT_VERSION and re-check the labels`, () => {
    expect(claimPromptHash()).toBe(PROMPT_HASHES[CLAIM_PROMPT_VERSION]);
  });

  const enough = labelled >= MIN_LABELLED;
  it.skipIf(!enough)(
    enough
      ? `agrees with the ${labelled} consensus labels (≥ ${MIN_AGREEMENT * 100}% overall, ≥ ${MIN_DONE_AGREEMENT * 100}% on "done")`
      : `SKIPPED until the set has ${MIN_LABELLED} answers: claims.labelled.json has ${labelled} of ${MIN_LABELLED} (see its _about)`,
    () => {
      // the predictions must come from this prompt and the fixed claim model (else: re-run check-claim-labels.ts)
      expect(file.checkedWith).toBe(claimVersion(CLAIM_MODEL));
      expect(file.promptHash).toBe(claimPromptHash());
      const a = agreement(file);
      expect(a.unchecked).toBe(0);
      expect(a.labels).toEqual([...CLAIM_LABELS].sort());
      expect(a.overall).toBeGreaterThanOrEqual(MIN_AGREEMENT);
      expect(a.done.rate).toBeGreaterThanOrEqual(MIN_DONE_AGREEMENT);
    },
  );
});
