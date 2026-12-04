import { api, type SpecPreview } from '@/contract';
import { ApiError, apiFetch } from '@/lib/api-client';

/** The 409 `reason` while another server replica is still compiling the preview (P1-22). */
export const PREVIEW_COMPILING = 'preview_compiling';

export const isPreviewCompiling = (e: unknown): boolean => e instanceof ApiError && e.status === 409 && e.reason === PREVIEW_COMPILING;

/**
 * Runs `call` (Finish, an overlay edit). While the server answers that the preview is still compiling (on another
 * replica, or again after its replica stopped), polls the preview with backoff, reporting it through `onWaiting`
 * for the progress view, and tries again once it settles. `onWaiting(null)` when the wait is over.
 */
export async function retryWhileCompiling<T>(
  previewId: string,
  call: () => Promise<T>,
  onWaiting: (preview: SpecPreview | null) => void,
  opts: { maxWaitMs?: number; firstDelayMs?: number; maxDelayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const { maxWaitMs = 10 * 60_000, firstDelayMs = 1_000, maxDelayMs = 5_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts;
  const started = Date.now();
  let delay = firstDelayMs;
  try {
    for (;;) {
      try {
        return await call();
      } catch (e) {
        if (!isPreviewCompiling(e) || Date.now() - started > maxWaitMs) throw e;
      }
      for (;;) {
        const pv = await apiFetch(api.specs.draft, { params: { id: previewId } });
        onWaiting(pv);
        if (pv.status !== 'compiling') break;
        if (Date.now() - started > maxWaitMs) throw new ApiError({ status: 409, code: 'conflict', title: 'Still compiling', detail: 'The spec is still compiling. Try again in a minute.', extensions: { reason: PREVIEW_COMPILING } });
        await sleep(delay);
        delay = Math.min(Math.round(delay * 1.5), maxDelayMs);
      }
    }
  } finally {
    onWaiting(null);
  }
}
