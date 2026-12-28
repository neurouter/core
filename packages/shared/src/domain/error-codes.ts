/**
 * Error catalog codes (backend §11.4), shared by the data plane (`neurouter_explain_error`) and the
 * console. Templates use `{placeholder}` filled from `error_events.detail`.
 */
export const ERROR_CODES = [
  'unknown_tool',
  'not_permitted',
  'writes_disabled',
  'invalid_args',
  'policy_denied',
  'rate_limited',
  'confirmation_declined',
  'confirmation_unsupported',
  'credential_missing',
  'upstream_auth',
  'upstream_auth_required',
  'upstream_not_found',
  'upstream_conflict',
  'upstream_validation',
  'upstream_rate_limited',
  'upstream_error',
  'timeout',
  'response_too_large',
  'script_rejected',
  'script_type_error',
  'script_error',
  'script_limit',
  'executor_unavailable',
  'executor_busy',
  'kill_switch',
  'audit_unavailable',
  'quota_exceeded',
  'internal_error',
  'approval_pending',
  'upstream_tool_error',
  'upstream_input_required',
  'upstream_changed',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorCatalogEntry {
  title: string;
  explanation: string;
  howToFix: string;
}

export const ERROR_CATALOG: Record<ErrorCode, ErrorCatalogEntry> = {
  unknown_tool: { title: 'Tool not found or not permitted', explanation: 'No tool named "{tool}" is available to you in this environment.', howToFix: 'Call search_tools with what you want to do and use the exact tool name it returns.' },
  not_permitted: { title: 'Not permitted', explanation: 'Your credential lacks the scope {scope} needed for "{tool}".', howToFix: 'Call neurouter_whoami to see your scopes; ask the operator for a key with {scope}.' },
  writes_disabled: { title: 'Writes are disabled', explanation: 'Write tools are off in the {environment} environment{allowList}.', howToFix: 'Use a read-only alternative, or ask the operator to enable writes for "{tool}" in {environment}.' },
  invalid_args: { title: 'Invalid arguments', explanation: 'The arguments for "{tool}" do not match its input schema: {errors}', howToFix: 'Fix the listed fields. Expected schema fragment: {schema}' },
  policy_denied: { title: 'Blocked by policy', explanation: 'The policy "{policy}" denied this call. {message}', howToFix: 'Do not retry the same call; choose another approach or tell the user it is not allowed.' },
  rate_limited: { title: 'Rate limited', explanation: 'Too many calls from your credential{scopeDetail}.', howToFix: 'Wait {retryAfterSec}s before retrying; batch work with run_script where possible.' },
  confirmation_declined: { title: 'Confirmation declined', explanation: 'The user declined the production change "{tool}".', howToFix: 'Do not retry. Ask the user what they want instead.' },
  confirmation_unsupported: { title: 'Confirmation not possible', explanation: 'This client cannot ask the user to confirm writes in this environment, so nothing was changed.', howToFix: 'Show the user the planned change if one was returned; they can run it from a client with MCP elicitation support (protocol 2026-07-28), or in a non-production environment.' },
  credential_missing: { title: 'Upstream credential missing', explanation: 'The {environment} environment has no credential configured ({ref}).', howToFix: 'Tell the user the operator must configure the credential; retrying will not help.' },
  // a 403 is no verdict on the credential (Twilio's test credentials, a missing scope): see `errorTitle` for a 401
  upstream_auth: { title: 'Upstream denied access', explanation: 'The API answered {status} for "{tool}".', howToFix: 'Call neurouter_whoami; the operator may need to update the credential or grant access.' },
  upstream_auth_required: { title: 'Connect your account', explanation: 'This environment calls the API with your own account, which is not connected yet.', howToFix: 'Ask the user to open {connectUrl} and connect their account, then retry.' },
  upstream_not_found: { title: 'Not found', explanation: 'The API answered 404 for "{tool}".', howToFix: 'Check identifiers (list the parent resource first to find valid ids).' },
  upstream_conflict: { title: 'Conflict', explanation: 'The API reported a conflict: {detail}', howToFix: 'Re-read the current state and retry with updated values.' },
  upstream_validation: { title: 'Rejected by the API', explanation: 'The API rejected the request: {detail}', howToFix: 'Fix the fields the API names and retry.' },
  upstream_rate_limited: { title: 'API rate limit', explanation: 'The API answered 429.', howToFix: 'Wait {retryAfterSec}s before retrying.' },
  upstream_error: { title: 'Upstream error', explanation: 'The API failed: {detail}', howToFix: 'Retry later; if it persists, call neurouter_report_issue.' },
  timeout: { title: 'Timed out', explanation: 'The API did not answer within {timeoutMs} ms.', howToFix: 'Retry with a narrower request (filters, smaller page size).' },
  response_too_large: { title: 'Response too large', explanation: 'The API response exceeded {maxBytes} bytes.', howToFix: 'Request fewer items or use filters.' },
  script_rejected: { title: 'Script rejected', explanation: '{message} (line {line}, column {col}).', howToFix: '{hint}' },
  script_type_error: { title: 'Script type error', explanation: '{message}', howToFix: 'Check function names and keyword arguments against search_tools(format="python").' },
  script_error: { title: 'Script error', explanation: '{message}', howToFix: 'Fix the script and run it again; use mode="dry_run" first for writes.' },
  script_limit: { title: 'Script limit exceeded', explanation: '{message}', howToFix: 'Do less work per script (fewer calls, smaller results) or split it.' },
  executor_unavailable: { title: 'Code mode unavailable', explanation: 'The code-mode executor is not available.', howToFix: 'Use the API tools directly instead of run_script.' },
  executor_busy: { title: 'Code mode busy', explanation: 'All code-mode workers are busy.', howToFix: 'Retry in {retryAfterSec}s.' },
  kill_switch: { title: 'Disabled by the operator', explanation: '{target} is disabled ({kind}){reason}.', howToFix: 'Do not retry; tell the user this capability is switched off.' },
  audit_unavailable: { title: 'Audit unavailable', explanation: 'The audit log cannot accept records right now, so calls are refused.', howToFix: 'Retry in a few seconds.' },
  quota_exceeded: { title: 'Usage limit reached', explanation: '{message}', howToFix: 'Tell the user a usage limit of this deployment was reached.{retryHint}{upgradeHint}' },
  internal_error: { title: 'Neurouter internal error', explanation: 'Neurouter failed while handling "{tool}" (not the API): {detail}', howToFix: 'Do not retry the same call; call neurouter_report_issue with the error_id so the operator can fix it.' },
  upstream_tool_error: { title: 'The MCP tool reported an error', explanation: 'The upstream MCP server ran "{tool}" and reported an error: {detail}', howToFix: 'Read the error; fix the arguments and retry. A failed write may or may not have changed something: read the target before retrying it.' },
  upstream_input_required: { title: 'The MCP server asked for input', explanation: 'The upstream MCP server needs more input to run "{tool}" ({detail}), and Neurouter does not relay that request yet.', howToFix: 'Tell the user; they may need to complete the step in the upstream service itself.' },
  upstream_changed: { title: 'The MCP tool changed upstream', explanation: 'The upstream MCP server changed "{tool}" since this environment was built, and the change raised its risk.', howToFix: 'Do not retry; an operator must review the change (Upstream tools) before the tool is callable again.' },
  approval_pending: { title: 'Waiting for an approval', explanation: 'The script\'s writes need a batch approval ({detail}); nothing was changed yet.', howToFix: 'Give the user the approval link. When it is approved, resume with run_script(resume=<approval_id>); neurouter_approval_status tells the state.' },
};

/**
 * The title of an error, by its detail where that says more than the code (P1b-12): `upstream_auth` covers a 401 (the
 * API rejected the credential) and a 403 (the credential was accepted, but may not do this).
 */
export function errorTitle(code: string, detail: Record<string, unknown> = {}): string {
  if (code === 'upstream_auth' && Number(detail.status) === 401) return 'Upstream rejected the credential';
  return (ERROR_CATALOG as Record<string, ErrorCatalogEntry | undefined>)[code]?.title ?? code;
}

/** Fills `{name}` placeholders; unknown placeholders become empty strings. */
export function fillTemplate(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => {
    const v = vars[k];
    if (v === undefined || v === null) return '';
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
}
