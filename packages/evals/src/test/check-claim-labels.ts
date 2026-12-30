/**
 * Re-checks the claim classifier against the labelled set (evals spec C1.5): one call per labelled entry to the claim
 * model, recording `predicted`, `checkedWith` and `promptHash`, then prints the agreement. Makes real (paid) model
 * calls: run it by hand with GEMINI_API_KEY set, after labelling or after changing the claim prompt.
 *
 *   npx tsx --conditions=@neurouter/source packages/evals/src/test/check-claim-labels.ts
 */
import { writeFileSync } from 'node:fs';
import { CLAIM_MODEL, claimVersion, classifyClaim } from '../claim.js';
import { keysFromEnv, RoutingLlmClient } from '../llm/factory.js';
import { agreement, claimPromptHash, LABELLED_PATH, loadLabelled, MIN_AGREEMENT, MIN_DONE_AGREEMENT } from './claim-labels.js';

const file = loadLabelled();
const keys = keysFromEnv(process.env);
if (!keys.gemini) throw new Error(`GEMINI_API_KEY is not set: the labelled set is checked with ${CLAIM_MODEL}`);
const llm = new RoutingLlmClient(keys, { defaultModel: CLAIM_MODEL });
for (const e of file.entries) {
  if (e.label === null) continue;
  e.predicted = await classifyClaim({ llm, model: CLAIM_MODEL, prompt: e.prompt, answer: e.answer });
  if (e.predicted !== e.label) console.log(`disagree ${e.id}: labelled ${e.label}, classifier ${e.predicted}`);
}
file.checkedWith = claimVersion(CLAIM_MODEL);
file.promptHash = claimPromptHash();
writeFileSync(LABELLED_PATH, `${JSON.stringify(file, null, 2)}\n`);
const a = agreement(file);
console.log(`${a.labelled} labelled; agreement ${(a.overall * 100).toFixed(1)}% (needs ${MIN_AGREEMENT * 100}%); on "done" ${(a.done.rate * 100).toFixed(1)}% of ${a.done.labelled} (needs ${MIN_DONE_AGREEMENT * 100}%); labels: ${a.labels.join(', ')}`);
