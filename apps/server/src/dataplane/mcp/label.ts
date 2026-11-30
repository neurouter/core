/** "Acme Orders API" stays as is; "Acme Orders" becomes "Acme Orders API" (no "API API" in agent-facing text). */
export function apiLabel(name: string): string {
  const n = name.trim();
  return /\bapi$/i.test(n) ? n : `${n} API`;
}
