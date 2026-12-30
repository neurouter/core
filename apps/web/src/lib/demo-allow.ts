import { DEMO_ANONYMOUS_ALLOW } from '@/contract';

/**
 * Operations that stay enabled in the read-only demo UI (they are answered by the demo's MSW
 * allow-list, `mocks/handlers.ts`). Kept here so the shell does not import the mocks.
 */
export const DEMO_READ_ONLY_ALLOW_UI = new Set<string>([
  ...DEMO_ANONYMOUS_ALLOW,
  'servers.create',
  'evals.createRun',
  // read-only: the start-run dialog's estimate
  'evals.estimateRun',
  'overlays.updateDraft',
  'suggestions.verify',
  // read-only: the cost of generating test tasks for a suggestion's tool
  'suggestions.estimateTasks',
  'audit.verify',
  // read-only POSTs of the overlay editor (publish impact, search preview)
  'overlays.impact',
  'overlays.searchPreview',
]);
