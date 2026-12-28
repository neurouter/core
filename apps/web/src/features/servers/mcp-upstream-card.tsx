import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCwIcon } from 'lucide-react';
import { api, type McpUpstreamView } from '@/contract';
import { GatedButton } from '@/components/app/gated';
import { EnvBadge, Pill } from '@/components/status/status';
import { apiFetch } from '@/lib/api-client';
import { formatRelative } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';

/**
 * An MCP-upstream server (docs/mcp-upstreams.md): the protocol it speaks, the last and next tool sync, and per
 * environment what waits for review (a newer build) or is blocked (a tool whose risk rose since its build).
 */
export function McpUpstreamCard({ serverId }: { serverId: string }) {
  const qc = useQueryClient();
  const view = useQuery({ queryKey: ['mcp-upstream', serverId], queryFn: () => apiFetch(api.mcpUpstreams.get, { params: { id: serverId } }) });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['mcp-upstream', serverId] });
    void qc.invalidateQueries({ queryKey: ['servers', serverId] });
  };
  const sync = useMutation({
    mutationFn: async () => {
      const job = await apiFetch(api.mcpUpstreams.sync, { params: { id: serverId } });
      for (let i = 0; i < 120; i++) {
        const j = await apiFetch(api.jobs.get, { params: { id: job.jobId } });
        if (j.status === 'succeeded') return j;
        if (j.status === 'failed') throw new Error(typeof j.problem?.detail === 'string' ? j.problem.detail : (j.error ?? 'The sync failed'));
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error('The sync is taking long; check back later');
    },
    onSuccess: () => {
      notifySuccess('Tools synced');
      refresh();
    },
    onError: (e) => notifyError(e, 'Could not sync'),
  });
  const accept = useMutation({
    mutationFn: (v: { buildId: string; envId: string }) => apiFetch(api.mcpUpstreams.accept, { params: { id: serverId }, body: { buildId: v.buildId, environments: [v.envId] } }),
    onSuccess: () => {
      notifySuccess('Accepted');
      refresh();
    },
    onError: (e) => notifyError(e, 'Could not accept'),
  });
  const v: McpUpstreamView | undefined = view.data;
  if (!v) return null;
  return (
    <section aria-labelledby="mcp-upstream-title" className="flex flex-col gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="mcp-upstream-title" className="flex-1 text-base font-semibold">
          MCP upstream
        </h2>
        <GatedButton cap="servers:write" variant="outline" disabled={sync.isPending} onClick={() => sync.mutate()}>
          <RefreshCwIcon /> {sync.isPending ? 'Syncing…' : 'Sync now'}
        </GatedButton>
      </div>
      <dl className="grid gap-x-6 gap-y-1 text-[13.5px] sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">URL</dt>
        <dd className="font-mono break-all">{v.config.url}</dd>
        <dt className="text-muted-foreground">Protocol</dt>
        <dd>{v.probe ? `${v.probe.protocolVersion} over ${v.probe.transport === 'sse' ? 'HTTP+SSE (deprecated)' : 'streamable HTTP'}${v.probe.serverInfo ? ` · ${v.probe.serverInfo.title ?? v.probe.serverInfo.name}${v.probe.serverInfo.version ? ` ${v.probe.serverInfo.version}` : ''}` : ''}` : 'Not probed yet'}</dd>
        <dt className="text-muted-foreground">Tool sync</dt>
        <dd>
          {v.lastSyncAt ? `Last ${formatRelative(v.lastSyncAt)}` : 'Never'}
          {v.nextSyncAt ? ` · next ${formatRelative(v.nextSyncAt)}` : v.config.sync.interval === 'never' ? ' · manual only' : ''} · new tools {v.config.sync.accept === 'none' ? 'wait for review' : v.config.sync.accept === 'all' ? 'and changes are accepted on dev and qa' : 'are accepted on dev and qa'}
        </dd>
        <dt className="text-muted-foreground">Annotations</dt>
        <dd>{v.config.annotationTrust === 'verify' ? 'Checked against the tool name and description (tools without annotations are writes)' : v.config.annotationTrust === 'trust' ? "The server's annotations are trusted" : 'Ignored: every tool is a write'}</dd>
      </dl>
      {v.lastSyncError ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive-muted px-3 py-2 text-[13.5px]">
          {v.lastSyncError}
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {v.environments.map((e) => (
          <li key={e.id} className="flex flex-col gap-1 rounded-lg border px-3 py-2 text-[13.5px]">
            <div className="flex flex-wrap items-center gap-2">
              <EnvBadge slug={e.slug} kind={e.kind} />
              {e.blockedTools.length ? <Pill tone="err">{e.blockedTools.length} blocked</Pill> : null}
              {e.pendingBuildId ? <Pill tone="warn">Review waiting</Pill> : <span className="text-muted-foreground">Up to date</span>}
              <span className="flex-1" />
              {e.pendingBuildId ? (
                <GatedButton cap="environments:write" size="sm" disabled={accept.isPending} onClick={() => accept.mutate({ buildId: e.pendingBuildId!, envId: e.id })}>
                  Accept for {e.slug}
                </GatedButton>
              ) : null}
            </div>
            {e.blockedTools.length ? <p className="text-destructive">Blocked until reviewed (their risk rose): {e.blockedTools.join(', ')}</p> : null}
            {e.pendingChanges.length ? (
              <ul className="ml-4 list-disc text-muted-foreground">
                {e.pendingChanges.slice(0, 20).map((c) => (
                  <li key={c.tool}>
                    <span className="font-mono">{c.tool}</span>: {c.kinds.join(', ').replaceAll('_', ' ')}
                    {c.personRequired ? ' (needs a person)' : ''}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
      {v.instructions ? (
        <details className="text-[13px]">
          <summary className="cursor-pointer text-muted-foreground">Server instructions (shown here only; never passed to agents)</summary>
          <p className="mt-1 whitespace-pre-wrap">{v.instructions}</p>
        </details>
      ) : null}
    </section>
  );
}
