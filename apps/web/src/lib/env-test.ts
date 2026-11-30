/**
 * The optional `environments.test` body field that carries the environment editor's unsaved base URL, so Test
 * connection checks what is in the form and not the saved URL (0.5.0 staging). One place for the name: an adapter
 * until the shared `EnvTestBody` declares the field (a server without it ignores the field and tests the saved
 * URL).
 */
export const ENV_TEST_DRAFT_BASE_URL = 'baseUrl';

/** The test request body: a probe of the saved environment, or of `draft.baseUrl` when it differs from it. */
export function envTestBody(saved: { baseUrl: string }, draft?: { baseUrl?: string | undefined }): Record<string, unknown> {
  const url = draft?.baseUrl?.trim();
  return url && url !== saved.baseUrl ? { [ENV_TEST_DRAFT_BASE_URL]: url } : {};
}
