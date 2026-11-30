import { readStorage, writeStorage } from './storage';

const KEY = 'neurouter-console-signed-out-at';
/** When this tab loaded: a sign-out after that (in any tab) explains this tab's next 401. */
const TAB_STARTED = Date.now();

/** Called on a deliberate sign-out; the console's other tabs read it from localStorage. */
export function markSignedOut(now = Date.now()): void {
  writeStorage(KEY, String(now));
}

/**
 * Whether the user signed out (in this or another tab) since this tab loaded, so the 401 that follows says
 * "You signed out" and not "Your session expired" (staging viewer friction).
 */
export function signedOutSinceTabStart(started = TAB_STARTED): boolean {
  const raw = readStorage(KEY);
  const at = raw === null ? NaN : Number(raw);
  return Number.isFinite(at) && at >= started;
}
