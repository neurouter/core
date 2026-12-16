import { useState } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import * as z from 'zod';
import { CircleCheckIcon, PencilIcon, TriangleAlertIcon, Undo2Icon } from 'lucide-react';
import type { PolicyIssue, PolicySetView } from '@/contract';
import { GatedButton } from '@/components/app/gated';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { EmptyState, ErrorState } from '@/components/feedback/states';
import { Segmented } from '@/components/filters/segmented';
import { FileManagedNote, Pill } from '@/components/status/status';
import { Skeleton } from '@/components/ui/skeleton';
import { environmentsQuery } from '@/features/environments/queries';
import { policyRevisionsQuery, policySetQuery, usePolicyRevert, type PolicyLayer } from '@/features/policies/queries';
import { useMe } from '@/hooks/use-me';
import { formatRelative, plural } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';
import { getTenantSlug } from '@/lib/tenant';

const search = z.object({ env: z.string().optional().catch(undefined) });

export const Route = createFileRoute('/_app/servers/$serverId/policies')({
  validateSearch: search,
  component: PoliciesPage,
});

/**
 * Policies of the server's environments and the organization layer (read-only view; Cedar design §14): the published
 * revision, its validation against the pinned builds, the compiled Cedar, revisions and revert. Policies are authored
 * through the API, the CLI or neurouter.yaml.
 */
function PoliciesPage() {
  const { serverId } = Route.useParams();
  const s = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const envs = useQuery(environmentsQuery(serverId));
  const list = envs.data?.items ?? [];
  const envId = list.find((e) => e.slug === s.env)?.id ?? list.find((e) => e.kind === 'prod')?.id ?? list[0]?.id;
  if (envs.isError) return <ErrorState error={envs.error} onRetry={() => void envs.refetch()} />;
  if (!envs.data) return <Skeleton className="h-64" />;
  return (
    <div className="flex flex-col gap-5">
      <p className="text-[13.5px] text-muted-foreground">
        Each call is checked against the built-in rules, the organization layer and the environment's layer. A forbid in any layer wins; an environment permit never undoes an organization forbid. Edit policies through the API, the
        CLI (<span className="font-mono">neurouter policy</span>) or neurouter.yaml.
      </p>
      {list.length ? (
        <Segmented label="Environment" value={envId ?? ''} onChange={(id) => void navigate({ search: (p) => ({ ...p, env: list.find((e) => e.id === id)?.slug }) })} options={list.map((e) => ({ value: e.id, label: e.slug }))} />
      ) : null}
      {envId ? <LayerSection title="Environment policies" layer={{ scope: 'environment', environmentId: envId }} /> : <EmptyState title="No environments" description="Add an environment to give it policies." />}
      <LayerSection title="Organization policies" layer={{ scope: 'org' }} />
    </div>
  );
}

/** The host's policy editor for a layer (`features.policyTools.editorUrl`), with the layer and the tab's organization. */
export function editorHref(base: string, layer: PolicyLayer, org: string | null): string {
  const q = new URLSearchParams({ scope: layer.scope, ...(layer.scope === 'environment' ? { environmentId: layer.environmentId } : {}), ...(org ? { org } : {}) });
  return `${base}${base.includes('?') ? '&' : '?'}${q.toString()}`;
}

function LayerSection({ title, layer }: { title: string; layer: PolicyLayer }) {
  const me = useMe();
  const editorUrl = me.features.policyTools?.editorUrl ?? null;
  const set = useQuery(policySetQuery(layer));
  const revisions = useQuery(policyRevisionsQuery(layer));
  const revert = usePolicyRevert(layer);
  const [revertTo, setRevertTo] = useState<number | null>(null);
  const id = layer.scope === 'org' ? 'org' : 'env';
  if (set.isError) return <ErrorState error={set.error} onRetry={() => void set.refetch()} />;
  const v = set.data;
  return (
    <section aria-labelledby={`${id}-policies-title`} className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={`${id}-policies-title`} className="flex-1 text-base font-semibold">
          {title}
        </h2>
        {v ? <Pill tone={v.defaultEffect === 'deny' ? 'warn' : 'muted'}>default: {v.defaultEffect}</Pill> : null}
        {v?.published ? <Pill tone="brand">v{v.published.rev}</Pill> : null}
        {v ? <ValidationPill set={v} /> : null}
        {editorUrl && v && !v.fileManaged ? (
          <GatedButton cap="policies:write" variant="outline" size="xs" render={<a href={editorHref(editorUrl, layer, getTenantSlug())} />} nativeButton={false}>
            <PencilIcon /> Edit
          </GatedButton>
        ) : null}
      </div>
      {!v ? <Skeleton className="h-24" /> : <LayerBody set={v} />}
      <div className="relative overflow-x-auto">
        <table className="w-full text-[13.5px]">
          <caption className="sr-only">{title}: revisions</caption>
          <thead>
            <tr className="bg-muted/50 text-left text-muted-foreground">
              <th scope="col" className="px-3 py-2 font-medium">Revision</th>
              <th scope="col" className="px-2 py-2 font-medium">Note</th>
              <th scope="col" className="px-2 py-2 font-medium">Rules</th>
              <th scope="col" className="px-2 py-2 font-medium">Author</th>
              <th scope="col" className="px-2 py-2 font-medium">When</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {revisions.data?.items.map((r, i) => (
              <tr key={r.id} className="border-t">
                <td className="px-3 py-2.5 font-medium">
                  v{r.rev} {i === 0 ? <Pill tone="brand">current</Pill> : null} {r.source !== 'console' && r.source !== 'api' ? <Pill tone="muted">{r.source}</Pill> : null}
                </td>
                <td className="px-2 py-2.5">{r.message}</td>
                <td className="px-2 py-2.5 text-muted-foreground">
                  {plural(r.ruleCount, 'rule')}
                  {r.hasCedar ? ' + Cedar' : ''}
                  {r.defaultEffect === 'deny' ? ', default deny' : ''}
                </td>
                <td className="px-2 py-2.5 text-muted-foreground">{r.createdBy?.name ?? (r.source === 'file' ? 'neurouter.yaml' : 'system')}</td>
                <td className="px-2 py-2.5 text-muted-foreground">{formatRelative(r.createdAt)}</td>
                <td className="px-3 py-2.5 text-right whitespace-nowrap">
                  {i > 0 ? (
                    <GatedButton cap="policies:write" variant="ghost" size="xs" disabled={v?.fileManaged} disabledReason={v?.fileManaged ? 'File-managed: change neurouter.yaml instead' : null} onClick={() => setRevertTo(r.rev)}>
                      <Undo2Icon /> Revert to this
                    </GatedButton>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {revisions.data && !revisions.data.items.length ? <p className="px-3 py-3 text-[13px] text-muted-foreground">No revisions yet.</p> : null}
      </div>
      <ConfirmDialog
        open={revertTo !== null}
        onOpenChange={(o) => !o && setRevertTo(null)}
        title={`Revert to v${revertTo}?`}
        description="This publishes the old policies as a new revision. They are validated again against today's builds first."
        confirmLabel="Revert"
        onConfirm={() =>
          revert.mutate(revertTo!, {
            onSuccess: (r) => {
              if (r.status === 'pending') notifySuccess('Revert waits for approval', r.pending.message);
              else notifySuccess(`Published v${r.revision.rev} (revert)`, r.warnings.length ? plural(r.warnings.length, 'warning') : undefined);
              setRevertTo(null);
            },
            onError: (e) => notifyError(e, 'Could not revert'),
          })
        }
      />
    </section>
  );
}

function ValidationPill({ set }: { set: PolicySetView }) {
  if (!set.current) return null;
  const errors = set.current.issues.filter((i) => i.severity === 'error').length + set.current.builds.reduce((n, b) => n + b.errors.length, 0);
  return errors ? (
    <Pill tone="err" icon={TriangleAlertIcon}>
      {plural(errors, 'error')}
    </Pill>
  ) : (
    <Pill tone="ok" icon={CircleCheckIcon}>
      valid
    </Pill>
  );
}

function LayerBody({ set }: { set: PolicySetView }) {
  const issues: PolicyIssue[] = set.current ? [...set.current.issues, ...set.current.builds.flatMap((b) => [...b.errors, ...b.warnings].map((i) => ({ ...i, message: `${b.serverSlug} (${b.environments.join(', ')}): ${i.message}` })))] : [];
  return (
    <div className="flex flex-col gap-3">
      {set.fileManaged && set.config ? <FileManagedNote path={set.config.path} line={set.config.line} /> : null}
      {set.engine.notEnforced.map((m) => (
        <p key={m} role="note" className="flex items-center gap-2 rounded-lg border border-warning/40 px-3 py-2 text-[12.5px] text-warning">
          <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" /> {m}
        </p>
      ))}
      {set.promotionBlocked ? (
        <div role="alert" className="flex flex-col gap-1 rounded-lg border border-destructive/40 px-3 py-2 text-[12.5px]">
          <span className="font-medium text-destructive">Policies need attention: build {set.promotionBlocked.buildHash.slice(0, 8)} was not promoted here because the published policies fail on it.</span>
          <ul className="list-disc pl-5 text-muted-foreground">
            {set.promotionBlocked.errors.slice(0, 5).map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {!set.published ? <p className="text-[13px] text-muted-foreground">No policies published: every call the built-in rules allow is allowed.</p> : null}
      {set.current?.policies.length ? (
        <ul className="flex flex-col divide-y rounded-lg border">
          {set.current.policies.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[13px]">
              <span className="flex-1 font-mono">{p.id}</span>
              <Pill tone={p.effect === 'forbid' ? 'err' : 'ok'}>{p.effect}</Pill>
              <Pill tone="muted">{p.source}</Pill>
              <span className="text-muted-foreground">{p.appliesTo === null ? 'applies to all tools' : `applies to ${plural(p.appliesTo, 'tool')}`}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {issues.length ? (
        <ul aria-label="Validation findings" className="flex flex-col gap-1 text-[13px]">
          {issues.map((i, n) => (
            <li key={n} className="flex items-start gap-2">
              <Pill tone={i.severity === 'error' ? 'err' : 'warn'}>{i.severity}</Pill>
              <span>
                {i.policyId ? <span className="font-mono">{i.policyId}: </span> : null}
                {i.message}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {set.current?.compiled ? (
        <details className="rounded-lg border">
          <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">Compiled Cedar</summary>
          <pre className="max-h-[40vh] overflow-auto border-t bg-muted/30 px-3 py-2 font-mono text-[12px] leading-5">{set.current.compiled}</pre>
        </details>
      ) : null}
    </div>
  );
}
