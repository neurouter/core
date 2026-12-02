/** Console fixes from the 0.5.0 staging bug hunt (onboarding admin, viewer, agent developer). */
import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ConnectConfig, OpsToolRow, SpecPreview, Timeseries } from '@/contract';
import { isDeletedRef, toolSource } from '@/components/app/labels';
import { isRetryable } from '@/components/feedback/states';
import { agentSurface } from '@/features/connect/agent-summary';
import { dayRange } from '@/features/overview/queries';
import { axisLabels, callsByDay } from '@/features/servers/calls-chart';
import { ApiError } from '@/lib/api-client';
import { ENV_TEST_DRAFT_BASE_URL, envTestBody } from '@/lib/env-test';
import { markSignedOut, signedOutSinceTabStart } from '@/lib/signed-out';
import { createDb } from '@/mocks/db';
import { linkToken } from '@/routes/auth/login';
import { diagnosticsSummary, displayStages, nameProblem, slugProblem, sourceErrorMessage, toolNameProblem } from '@/routes/_app/servers/new';
import { renderRoute } from '@/test/render';

const stage = (name: SpecPreview['stages'][number]['name'], status: SpecPreview['stages'][number]['status']) => ({ name, status, durationMs: 0 });
const SERVER_FAILED_STAGES = [stage('fetch', 'ok'), stage('parse', 'ok'), stage('validate', 'failed'), stage('normalize', 'failed'), stage('generate', 'failed')];

describe('import wizard: a failed compile', () => {
  it('marks Parse failed when the spec could not be read at all (no format), later stages not run', () => {
    const out = displayStages({ status: 'failed', format: null, stages: SERVER_FAILED_STAGES });
    expect(out.map((s) => `${s.name}:${s.status}`)).toEqual(['fetch:ok', 'parse:failed', 'validate:skipped', 'normalize:skipped', 'generate:skipped']);
  });
  it('keeps the first failed stage when the spec parsed (it has a format)', () => {
    const out = displayStages({ status: 'failed', format: 'openapi-3.1', stages: SERVER_FAILED_STAGES });
    expect(out.map((s) => s.status)).toEqual(['ok', 'ok', 'failed', 'skipped', 'skipped']);
  });
  it('leaves a ready preview alone', () => {
    const stages = SERVER_FAILED_STAGES.map((s) => ({ ...s, status: 'ok' as const }));
    expect(displayStages({ status: 'ready', format: 'openapi-3.1', stages })).toBe(stages);
  });
  it('counts info items apart from warnings', () => {
    expect(diagnosticsSummary([{ severity: 'info', code: 'x', message: 'm' }, { severity: 'warning', code: 'y', message: 'm' }])).toBe('0 errors, 1 warning, 1 info');
    expect(diagnosticsSummary([])).toBe('0 errors, 0 warnings');
  });
});

describe('import wizard: name, slug and tool names', () => {
  it('limits the server name to 100 characters and checks the slug before saving', () => {
    expect(nameProblem('x'.repeat(101))).toMatch(/at most 100 characters/);
    expect(nameProblem('  ')).toMatch(/Enter a server name/);
    expect(nameProblem('Todos')).toBeNull();
    expect(slugProblem('bh-onboard-todos')).toBeNull();
    expect(slugProblem('-bad')).not.toBeNull();
  });
  it('restoring the original tool name is never "already used"', () => {
    const t = (name: string, path: string) => ({ name, title: name, method: 'GET', path, field: null, write: false, hidden: false, descriptionQuality: 'ok' as const, suggestedHide: [] });
    const tools = [t('add_pet', '/pet'), t('update_pet', '/pet/{id}')];
    expect(toolNameProblem(tools, tools[0]!, 'update_pet')).toBe('update_pet is already used by another tool');
    expect(toolNameProblem(tools, tools[0]!, 'add_pet')).toBeNull();
    expect(toolNameProblem(tools, tools[0]!, 'Bad-Name')).toMatch(/snake_case/);
  });
});

describe('import wizard: spec URL errors', () => {
  const fetchFailed = (detail: string, reason: string) => new ApiError({ status: 502, code: 'spec_fetch_failed', title: 'Could not fetch the spec', detail, extensions: { reason } });
  it('says what the URL answered', () => {
    expect(sourceErrorMessage(fetchFailed('The spec URL answered 404', 'unreachable'))).toBe('The spec URL answered 404. Check the URL and that the Neurouter server can reach it.');
  });
  it('keeps the explained messages for blocked hosts', () => {
    expect(sourceErrorMessage(fetchFailed('blocked', 'blocked_host'))).toMatch(/private networks/);
  });
  it('lists the diagnostics of a 422 spec_invalid', () => {
    const err = new ApiError({ status: 422, code: 'spec_invalid', title: 'Invalid spec', detail: 'The spec has 1 error(s)', extensions: { diagnostics: [{ severity: 'error', code: 'spec_invalid', message: 'the spec has no paths' }] } });
    expect(sourceErrorMessage(err)).toBe('The spec has 1 error(s). the spec has no paths.');
  });
});

describe('tool source labels', () => {
  it('never renders "POST null" for a GraphQL tool', () => {
    expect(toolSource({ method: 'POST', path: null, key: 'graphql:Query.country' })).toBe('query country');
    expect(toolSource({ method: 'POST', path: null, key: 'graphql:Mutation.addPet' })).toBe('mutation addPet');
    expect(toolSource({ method: 'GET', path: '/pets', key: 'operationId:listPets' })).toBe('GET /pets');
    expect(toolSource({ method: null, path: null, key: 'composite:x' })).toBe('composite:x');
  });
});

describe('"Console link" sign-in field', () => {
  it('takes the token out of a pasted link', () => {
    expect(linkToken('https://console.example.test/auth/link#t=abc123')).toBe('abc123');
    expect(linkToken('https://console.example.test/auth/login?token=abc123')).toBe('abc123');
    expect(linkToken('/auth/link?t=abc123')).toBe('abc123');
    expect(linkToken('  abc123  ')).toBe('abc123');
  });
});

describe('sign-out in another tab', () => {
  it('is "signed out" only for a sign-out after this tab loaded', () => {
    markSignedOut(1_000);
    expect(signedOutSinceTabStart(500)).toBe(true);
    expect(signedOutSinceTabStart(2_000)).toBe(false);
  });
});

describe('environment Test connection', () => {
  it('sends the unsaved base URL only when it differs from the saved one', () => {
    expect(envTestBody({ baseUrl: 'https://a.test' }, { baseUrl: 'https://a.test' })).toEqual({});
    expect(envTestBody({ baseUrl: 'https://a.test' }, { baseUrl: ' https://b.invalid ' })).toEqual({ [ENV_TEST_DRAFT_BASE_URL]: 'https://b.invalid' });
    expect(envTestBody({ baseUrl: 'https://a.test' })).toEqual({});
  });
});

describe('not-found and retries', () => {
  it('does not offer Retry for a 4xx other than 408/429', () => {
    expect(isRetryable(new ApiError({ status: 404, code: 'not_found', title: 'Not found' }))).toBe(false);
    expect(isRetryable(new ApiError({ status: 422, code: 'validation_failed', title: 'x' }))).toBe(false);
    expect(isRetryable(new ApiError({ status: 429, code: 'rate_limited', title: 'x' }))).toBe(true);
    expect(isRetryable(new ApiError({ status: 503, code: 'bad_gateway', title: 'x' }))).toBe(true);
  });
  it('renders a malformed server id as "not found" with a way out and no Retry', async () => {
    await renderRoute('/servers/not-a-real-id');
    expect(await screen.findByText('Server not found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to the overview' })).toBeInTheDocument();
  });
});

describe('"What agents will see"', () => {
  const config = (summary: Partial<ConnectConfig['summary']>): ConnectConfig => ({
    mcpUrl: 'https://x/mcp/s/dev', setupPageUrl: 'https://x/mcp/s/dev', access: 'members', resourceMetadataUrl: 'https://x', environment: { id: 'e', slug: 'dev', kind: 'dev' }, auth: { apiKey: true, oauth: true, externalAs: null },
    summary: { exposure: 'auto', discovery: 'auto', listedTools: 6, codeMode: true, writesEnabled: false, ...summary }, clients: [],
  });
  const ops: OpsToolRow[] = (['begin_task', 'end_task', 'report_unmet_need', 'log_decision', 'report_issue', 'explain_error', 'get_examples', 'whoami'] as const).map((n) => ({
    name: `neurouter_${n}`, pyName: `ops.${n}`, title: n, description: '', enabled: true, toggleable: true, visibility: ['begin_task', 'end_task', 'report_unmet_need'].includes(n) ? 'pinned' : 'search', calls7d: 0,
  }));
  it('contract 2, code mode on: the API tools, neurouter_report and run_script (no begin_task)', () => {
    const a = agentSurface(config({}), { exposure: { mode: 'auto', discovery: 'auto', pinned: [], contract: 2 } }, undefined, ops);
    expect(a.apiTools).toEqual({ kind: 'all', count: 6 });
    expect(a.extra).toEqual(['neurouter_report', 'run_script']);
  });
  it('contract 1, tools only: pinned and searchable ops tools plus read_result', () => {
    const a = agentSurface(config({ exposure: 'tools', codeMode: false }), { exposure: { mode: 'tools', discovery: 'auto', pinned: [] } }, undefined, ops);
    expect(a.mode).toBe('tools');
    expect(a.extra).toContain('neurouter_begin_task');
    expect(a.extra).toContain('neurouter_read_result');
    expect(a.extra).not.toContain('run_script');
  });
  it('code mode: search_tools and run_script, no API tools listed', () => {
    const a = agentSurface(config({ exposure: 'code' }), { exposure: { mode: 'code', discovery: 'auto', pinned: [], contract: 2 } }, undefined, ops);
    expect(a.apiTools.kind).toBe('none');
    expect(a.extra).toEqual(['search_tools', 'run_script', 'neurouter_report']);
  });
  it('a long list switches to search_tools and call_tool', () => {
    const a = agentSurface(config({ listedTools: 120 }), { exposure: { mode: 'auto', discovery: 'auto', pinned: ['a', 'b'], contract: 2 } }, undefined, ops);
    expect(a.apiTools).toEqual({ kind: 'pinned', count: 2 });
    expect(a.extra.slice(0, 2)).toEqual(['search_tools', 'call_tool']);
  });
});

describe('server Overview "Calls per day"', () => {
  const now = Date.parse('2026-11-30T15:00:00Z');
  const range = dayRange(14, now);
  it('covers 14 calendar days, today included', () => {
    expect(range.from).toBe('2026-11-17T00:00:00.000Z');
  });
  it('fills days without calls and sums the modes; labels never repeat', () => {
    const data: Timeseries = { metric: 'calls', bucket: 'day', series: [{ key: 'tool', points: [{ t: '2026-11-29T00:00:00.000Z', v: 10 }, { t: '2026-11-30T00:00:00.000Z', v: 14 }] }, { key: 'code', points: [{ t: '2026-11-30T00:00:00.000Z', v: 204 }] }] };
    const days = callsByDay(data, range);
    expect(days).toHaveLength(14);
    expect(days.reduce((a, d) => a + d.tool + d.code, 0)).toBe(228);
    expect(days.at(-1)).toMatchObject({ tool: 14, code: 204 });
    expect(axisLabels(days.slice(-2))).toHaveLength(2);
    expect(new Set(axisLabels(days)).size).toBe(3);
  });
});

describe('inbox issue of a deleted server', () => {
  it('shows a clear label, no empty environment badge, and no literal "null" evidence', async () => {
    const db = createDb({ speed: 0 });
    const issue = db.issues[0]!;
    Object.assign(issue, { server: { id: issue.server.id, slug: '', name: '(deleted)' }, environment: { ...issue.environment, slug: '', name: '(deleted)' }, evidence: null });
    await renderRoute(`/inbox/issues/${issue.id}`, { db });
    expect(await screen.findByText('Deleted server')).toBeInTheDocument();
    expect(screen.getByText('The agent attached no evidence.')).toBeInTheDocument();
    expect(screen.queryByText('null')).not.toBeInTheDocument();
    expect(isDeletedRef({ slug: 'acme', name: 'Acme' })).toBe(false);
  });
});
