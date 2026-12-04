import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CallDetail, ScriptRunDetail, TaskDetail } from '@/contract';
import { createDb, taskDetail } from '@/mocks/db';
import { errorCodeLabel } from '@/features/tasks/error-view';
import { renderRoute } from '@/test/render';

/** P1-17: a failed call and a failed run_script are legible at a glance (waterfall, cards, drawer). */
describe('trace errors (P1-17)', () => {
  const db = createDb({ speed: 0 });
  const base = taskDetail(db, 'task_flag_unpaid')!;
  const t0 = Date.parse(base.startedAt);
  const at = (ms: number) => new Date(t0 + ms).toISOString();
  const unreachable = 'The API is unreachable (transport): getaddrinfo ENOTFOUND rata.example.test';
  const task: TaskDetail = {
    ...base,
    callCount: 2,
    scriptCount: 1,
    errorCount: 2,
    timeline: [
      { id: 'c1', kind: 'call', ts: at(1000), durationMs: 678, tool: 'trains_by_departure_date', decision: 'allowed', status: 'upstream_error', summary: 'trains_by_departure_date → upstream_error', auditId: 'aud_c1', errorId: 'err_abc123', error: { code: 'upstream_error', message: unreachable } },
      {
        id: 's1', kind: 'script', ts: at(3000), durationMs: 292, tool: 'run_script', decision: 'allowed', status: 'script_error', summary: 'run_script (execute)', auditId: 'aud_s1', scriptRunId: 'scr_failed', error: { code: 'script_error', message: 'UpstreamError: upstream_error: The API failed with 502' },
        children: [{ id: 'c2', kind: 'call', ts: at(3100), durationMs: 7, tool: 'stations', decision: 'allowed', status: 'upstream_error', via: 'script', summary: 'stations → upstream_error', auditId: 'aud_c2', error: { code: 'upstream_error', message: 'The API failed with 502: Bad Gateway' } }],
      },
    ],
  };
  const script: ScriptRunDetail = {
    id: 'scr_failed', taskId: base.id, server: base.server, environment: base.environment, mode: 'execute', status: 'script_error', code: 'st = rail.stations()\nreturn st', codeHash: 'h',
    error: { type: 'UpstreamError', message: 'upstream_error: The API failed with 502: Bad Gateway', line: 1, hint: 'Retry later; if it persists, call neurouter_report_issue.' },
    resultPreview: null, resultBytes: null, resultHandle: null, stdout: null, plannedChanges: [], stats: { wallMs: 292, toolCalls: 1, blockedCalls: 0, suspensions: 1 }, phases: [], calls: task.timeline[1]!.children!, auditId: 'aud_s1', traceId: null, startedAt: at(3000), endedAt: at(3292), recipeCount: 1,
  };
  const call = (auditId: string): CallDetail => ({
    ...(db.calls.values().next().value as CallDetail),
    auditId, tool: 'trains_by_departure_date', decision: 'allowed', status: 'upstream_error', errorId: 'err_abc123', upstreamStatus: null,
    error: { code: 'upstream_error', title: 'Upstream error', explanation: 'The API failed: getaddrinfo ENOTFOUND rata.example.test', message: 'The API is unreachable (transport).', howToFix: 'Retry later; if it persists, call neurouter_report_issue.', retryAfterSec: 30 },
  });
  const fixtures = { 'tasks.get': () => task, 'scripts.get': () => script, 'calls.get': (ctx: unknown) => call((ctx as { params: { auditId: string } }).params.auditId) };

  it('shows the message next to the code in the waterfall and on the call card', async () => {
    await renderRoute(`/traces/${base.id}`, { db, fixtures });
    const fall = await screen.findByRole('list', { name: 'Timing waterfall' });
    expect(within(fall).getByRole('button', { name: new RegExp(`trains_by_departure_date, failed: ${unreachable.replace(/[()]/g, '\\$&')}`) })).toBeInTheDocument();
    expect(within(fall).getAllByText(unreachable, { exact: false }).length).toBeGreaterThan(0);
    const timeline = screen.getByRole('list', { name: 'Trace timeline' });
    expect(within(timeline).getByText(unreachable)).toBeInTheDocument();
    expect(within(timeline).queryByText('trains_by_departure_date → upstream_error')).not.toBeInTheDocument();
  });

  it('shows a failed run_script’s exception, hint and failing inner call without expanding it', async () => {
    const { user } = await renderRoute(`/traces/${base.id}`, { db, fixtures });
    const note = await screen.findByRole('note', { name: 'Script error' });
    await waitFor(() => expect(within(note).getByText('UpstreamError')).toBeInTheDocument());
    expect(within(note).getByText('upstream_error: The API failed with 502: Bad Gateway')).toBeInTheDocument();
    expect(within(note).getByText(/Retry later/)).toBeInTheDocument();
    const failing = within(note).getByRole('button', { name: /Failing inner call: stations/ });
    await user.click(failing);
    const box = await screen.findByRole('note', { name: 'Call error' });
    expect(within(box).getByText('The API is unreachable (transport).')).toBeInTheDocument();
    expect(within(box).getByText(/getaddrinfo ENOTFOUND/)).toBeInTheDocument();
    expect(within(box).getByText(/Retry later; if it persists/)).toBeInTheDocument();
    expect(within(box).getByText(/Retry after 30 s/)).toBeInTheDocument();
    expect(within(box).getByText('err_abc123')).toBeInTheDocument();
  });

  it('labels error codes, including codes newer than the console', () => {
    expect(errorCodeLabel('upstream_error')).toBe('Upstream error');
    expect(errorCodeLabel('internal_error')).toBe('Neurouter internal error (not the API)');
    expect(errorCodeLabel('some_future_code')).toBe('Some future code');
    expect(errorCodeLabel(undefined)).toBe('Error');
  });
});
