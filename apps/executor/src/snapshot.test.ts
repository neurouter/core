import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SocketExecutor } from './client.js';
import { LocalExecutor } from './local-executor.js';
import { MontyRunner } from './monty-runner.js';
import { ExecutorServer } from './server.js';
import { fakeHost, request, STALE_SCRIPT } from './test/helpers.js';
import type { Executor, HostCallResult, RunRequest } from './types.js';

/**
 * Checkpoints and resumes (batch approvals): the host asks for a checkpoint on its answer to a call; the run is dumped
 * paused at that call, before it sees the answer. A run resumed from the dump makes that call again first (for real
 * this time), and none of the calls before it.
 */
const signal = () => new AbortController().signal;

/** A dry-run host: the first add_labels asks for a checkpoint; writes answer a placeholder. */
function dryHost() {
  return fakeHost((fn, kwargs): HostCallResult => {
    if (fn === 'github.list_issues') return { ok: true, value: Array.from({ length: 30 }, (_, i) => ({ number: i + 1, updated_at: i < 2 ? '2026-09-01T00:00:00Z' : '2026-11-20T00:00:00Z' })) };
    if (fn === 'github.add_labels') return { ok: true, value: { planned: kwargs.issue_number }, checkpoint: true };
    return { ok: false, error: { code: 'unknown_tool', message: 'no' } };
  });
}

function cases(name: string, make: () => Promise<{ ex: Executor; close: () => Promise<void> }>) {
  describe(name, () => {
    let ex: Executor;
    let close: () => Promise<void>;
    beforeAll(async () => {
      ({ ex, close } = await make());
    });
    afterAll(async () => {
      await close();
    });

    it('identity: versions and the snapshots feature', async () => {
      expect(await ex.identity!()).toMatchObject({ montyVersion: '1.7.0', snapshots: true, montyBinarySha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    });

    it('takes one checkpoint at the first call asking, and the run goes on', async () => {
      const host = dryHost();
      const req = request(STALE_SCRIPT);
      const r = await ex.run(req, host, signal());
      expect(r.status).toBe('ok');
      expect(r.value).toEqual({ checked: 30, labelled: [1, 2] });
      expect(r.checkpoint).toMatchObject({ atCall: 2, bytes: expect.any(Number) });
      const cp = r.checkpoint!;
      expect('snapshot' in cp && cp.snapshot.byteLength === cp.bytes).toBe(true);
    });

    it('resumes at the paused call: the write is made again, the read before it is not', async () => {
      const req = request(STALE_SCRIPT);
      const dry = await ex.run(req, dryHost(), signal());
      const snap = dry.checkpoint && 'snapshot' in dry.checkpoint ? dry.checkpoint.snapshot : null;
      expect(snap).not.toBeNull();
      const live = fakeHost();
      const resumed: RunRequest = { ...req, runId: `${req.runId}_r`, resume: { snapshot: snap! } };
      const r = await ex.run(resumed, live, signal());
      expect(r.status).toBe('ok');
      expect(r.value).toEqual({ checked: 30, labelled: [1, 2] });
      expect(live.calls.map((c) => `${c.fn}:${String(c.kwargs.issue_number ?? '')}`)).toEqual(['github.add_labels:1', 'github.add_labels:2']);
    });

    it('a snapshot over the limit is reported, not sent', async () => {
      const r = await ex.run(request(STALE_SCRIPT, { maxSnapshotBytes: 100 }), dryHost(), signal());
      expect(r.checkpoint).toMatchObject({ tooLarge: true, bytes: expect.any(Number) });
    });

    it('ops.parallel: the checkpoint is the parallel call; a resume makes all of its calls', async () => {
      const req = request('rs = ops.parallel([("github.add_labels", {"owner": "o", "repo": "r", "issue_number": n, "labels": ["x"]}) for n in [7, 8]])\nreturn len(rs)');
      const dry = await ex.run(req, dryHost(), signal());
      expect(dry.status).toBe('ok');
      const snap = dry.checkpoint && 'snapshot' in dry.checkpoint ? dry.checkpoint.snapshot : null;
      const live = fakeHost();
      const r = await ex.run({ ...req, runId: `${req.runId}_r`, resume: { snapshot: snap! } }, live, signal());
      expect(r.value).toBe(2);
      expect(live.calls.map((c) => c.kwargs.issue_number).sort()).toEqual([7, 8]);
    });
  });
}

cases('LocalExecutor', async () => {
  const ex = await LocalExecutor.create({ poolMax: 2, prewarm: 1 });
  return { ex, close: () => ex.close() };
});

cases('SocketExecutor (snapshot_part frames)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nr-snap-'));
  const runner = await MontyRunner.create({ poolMax: 2, prewarm: 1 });
  const server = new ExecutorServer({ runner, token: 't'.repeat(40) });
  await server.listen({ socketPath: join(dir, 'e.sock') });
  const ex = new SocketExecutor({ address: { socketPath: join(dir, 'e.sock') }, token: 't'.repeat(40) });
  return {
    ex,
    close: async () => {
      await ex.close();
      await server.close();
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});
