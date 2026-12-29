import { Suspense, lazy, useState } from 'react';
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import * as z from 'zod';
import { DownloadIcon, Undo2Icon } from 'lucide-react';
import type { OverlayChange, OverlayComposite, OverlaySource } from '@/contract';
import { GatedButton } from '@/components/app/gated';
import { ButtonTabs } from '@/components/app/link-tabs';
import { describeChange, keyName } from '@/components/app/labels';
import { DiffView } from '@/components/code/diff-view';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { EmptyState, ErrorState } from '@/components/feedback/states';
import { Segmented } from '@/components/filters/segmented';
import { EnvBadge, Pill, type Tone } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { environmentsQuery } from '@/features/environments/queries';
import { DraftEditedBy, EditedElsewhereBanner, ManagedByBanner, useDraftWatch } from '@/features/overlays/draft-status';
import { draftBadges } from '@/features/overlays/form-model';
import { ExportDraftDialog, PublishDialog } from '@/features/overlays/publish-dialog';
import { YamlTab } from '@/features/overlays/yaml-tab';
import { overlayDiffQuery, toolsQuery, useDiscardDraft, usePatchDraft, useRevert, versionsQuery } from '@/features/tools/queries';
import { overlayDownloadUrl } from '@/lib/download';
import { formatRelative, plural } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';

const search = z.object({
  publish: z.coerce.number().optional().catch(undefined),
  compare: z.coerce.number().optional().catch(undefined),
  tab: z.enum(['changes', 'yaml', 'composites']).optional().catch(undefined),
});

/** Where a published revision came from (Versions table). */
export const SOURCE_LABEL: Record<OverlaySource, { label: string; tone: Tone }> = {
  console: { label: 'console', tone: 'muted' },
  file: { label: 'file', tone: 'info' },
  suggestion: { label: 'suggestion', tone: 'brand' },
  revert: { label: 'revert', tone: 'warn' },
  api: { label: 'API', tone: 'outline' },
  mcp: { label: 'MCP', tone: 'outline' },
};

const CompositesTab = lazy(() => import('@/features/overlays/composites-tab'));

export const Route = createFileRoute('/_app/servers/$serverId/overlay')({
  validateSearch: search,
  component: OverlayPage,
});

/** Groups draft changes by tool selector (overlay draft → change list, spec §14 unit test). */
export function changesByTool(changes: OverlayChange[]): { target: string; changes: OverlayChange[] }[] {
  const map = new Map<string, OverlayChange[]>();
  // composites and the lib are grouped apart from tools (a composite may share a name with a tool selector)
  for (const c of changes) {
    const k = c.kind === 'tool' ? c.target : `${c.kind}\u0000${c.target}`;
    map.set(k, [...(map.get(k) ?? []), c]);
  }
  return [...map.values()].map((list) => ({ target: list[0]!.target, changes: list }));
}

/** Overlay draft (changes and the YAML editor), publish, versions and revert (spec §9.7). */
function OverlayPage() {
  const { serverId } = Route.useParams();
  const s = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const watch = useDraftWatch(serverId);
  const draft = watch.draft;
  const versions = useQuery(versionsQuery(serverId));
  const envs = useQuery(environmentsQuery(serverId));
  const tools = useQuery(toolsQuery(serverId, {}));
  const from = String(draft.data?.basedOnRev ?? 0);
  const diff = useQuery({ ...overlayDiffQuery(serverId, from, 'draft'), enabled: !!draft.data });
  const [layout, setLayout] = useState<'split' | 'unified'>('split');
  const [showingResult, setShowingResult] = useState(false);
  const [exporting, setExporting] = useState(false);
  const patch = usePatchDraft(serverId);
  const discard = useDiscardDraft(serverId);
  const revert = useRevert(serverId);
  const [revertTo, setRevertTo] = useState<number | null>(null);
  const nameOf = (key: string) => tools.data?.items.find((t) => t.key === key)?.name ?? keyName(key);
  const idOf = (key: string) => tools.data?.items.find((t) => t.key === key)?.id;
  const groups = draft.data ? changesByTool(draft.data.changes) : [];
  const n = draft.data?.changeCount ?? 0;
  const managed = !!(draft.data?.managedBy ?? draft.data?.fileManaged);
  const tab = s.tab ?? 'changes';
  if (draft.isError) return <ErrorState error={draft.error} onRetry={() => void draft.refetch()} />;
  const discardOne = (c: OverlayChange) => {
    if (c.kind === 'composite') return patch.mutate([c.before === undefined ? { op: 'remove_composite', name: c.target } : { op: 'set_composite', name: c.target, value: c.before as OverlayComposite }]);
    if (c.kind === 'lib') return patch.mutate([typeof c.before === 'string' && c.before ? { op: 'set_lib', value: c.before } : { op: 'unset_lib' }]);
    const field = (c.field ?? '').split('.')[0] as 'name';
    if (c.field?.startsWith('response.')) {
      const rest = Object.fromEntries(draft.data!.changes.filter((x) => x.target === c.target && x.field?.startsWith('response.') && x !== c).map((x) => [x.field!.slice(9), x.after]));
      return patch.mutate([Object.keys(rest).length ? { op: 'set', selector: c.target, field: 'response', value: rest } : { op: 'unset', selector: c.target, field: 'response' }]);
    }
    patch.mutate([c.before === undefined ? { op: 'unset', selector: c.target, field } : { op: 'set', selector: c.target, field, value: c.before }]);
  };
  const envKind = (slug: string) => envs.data?.items.find((e) => e.slug === slug)?.kind;
  return (
    <div className="flex flex-col gap-5">
      <ManagedByBanner draft={draft.data} />
      {draft.data?.fileDrift ? (
        <div role="note" className="rounded-lg border border-warning/40 bg-warning-muted px-3 py-2 text-[13.5px]">
          The published overlay{draft.data.fileDrift.publishedRev ? ` (v${draft.data.fileDrift.publishedRev})` : ''} differs from the overlay file. Config sync does not revert it; the next change to the file replaces it.
        </div>
      ) : null}
      <EditedElsewhereBanner elsewhere={watch.elsewhere} onDismiss={watch.dismiss} />
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-1 flex-col">
          <p className="text-[13.5px] text-muted-foreground">
            {n ? `${plural(n, 'unpublished change')} in the draft, based on overlay v${draft.data?.basedOnRev ?? '–'}. The draft never affects live traffic until you publish it.` : 'The draft matches the published overlay.'}
          </p>
          <DraftEditedBy draft={draft.data} />
        </div>
        <Button variant="outline" render={<a href={overlayDownloadUrl(serverId)} download="overlay.yaml" />} nativeButton={false}>
          <DownloadIcon /> Download overlay.yaml
        </Button>
        <GatedButton cap="overlays:write" variant="outline" disabled={!n || discard.isPending} onClick={() => discard.mutate(undefined, { onSuccess: () => notifySuccess('Draft discarded'), onError: (e) => notifyError(e) })}>
          Discard draft
        </GatedButton>
        {managed ? (
          <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" disabled={!n} onClick={() => setExporting(true)}>
            Export draft
          </GatedButton>
        ) : (
          <GatedButton cap="overlays:write" disabled={!n} onClick={() => void navigate({ search: (p) => ({ ...p, publish: 1 }) })}>
            Publish
          </GatedButton>
        )}
      </div>
      <ButtonTabs
        label="Overlay sections"
        value={tab}
        onChange={(v) => void navigate({ search: (p) => ({ ...p, tab: v === 'changes' ? undefined : v }), replace: true })}
        tabs={[
          { value: 'changes', label: 'Changes' },
          { value: 'composites', label: 'Composites' },
          { value: 'yaml', label: 'Edit YAML' },
        ]}
      />
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'yaml' ? (
          <YamlTab serverId={serverId} />
        ) : tab === 'composites' ? (
          <Suspense fallback={<Skeleton className="h-40" />}>
            <CompositesTab serverId={serverId} />
          </Suspense>
        ) : (
          <div className="grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <section aria-labelledby="changes-title" className="flex flex-col gap-2 rounded-xl border bg-card p-4">
              <h2 id="changes-title" className="text-base font-semibold">
                Draft changes
              </h2>
              {!draft.data ? <Skeleton className="h-32" /> : null}
              {draft.data && !groups.length ? <EmptyState title="No changes" description="Edit a tool on the Tools tab, composites on the Composites tab, or the whole overlay in Edit YAML." /> : null}
              <ul className="flex flex-col divide-y">
                {groups.map((g) => {
                  const b = draftBadges(g.changes, g.target);
                  return (
                    <li key={`${g.changes[0]?.kind}:${g.target}`} className="flex flex-col gap-1 py-2.5">
                      <span className="flex flex-wrap items-center gap-1.5">
                        {g.changes[0]?.kind === 'lib' ? (
                          <span className="text-[13px] font-medium">Shared code (lib)</span>
                        ) : g.changes[0]?.kind === 'composite' ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span className="font-mono text-[13px] font-medium">{g.target}</span>
                            <Pill tone="outline">composite</Pill>
                          </span>
                        ) : idOf(g.target) ? (
                          <Link to="/servers/$serverId/tools/$toolId" params={{ serverId, toolId: idOf(g.target)! }} search={{ tab: 'overlay' }} className="font-mono text-[13px] font-medium hover:underline">
                            {nameOf(g.target)}
                          </Link>
                        ) : (
                          <span className="font-mono text-[13px] font-medium">{nameOf(g.target)}</span>
                        )}
                        {b?.renamed ? <Pill tone="info">renamed</Pill> : null}
                        {b?.risk ? <Pill tone="warn">risk</Pill> : null}
                      </span>
                      <ul className="flex flex-col gap-1">
                        {g.changes.map((c, i) => (
                          <li key={i} className="flex items-center gap-2 text-[13px]">
                            <span className="flex-1">{describeChange(c)}</span>
                            <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" variant="ghost" size="xs" onClick={() => discardOne(c)} aria-label={`Discard: ${describeChange(c)}`}>
                              discard
                            </GatedButton>
                          </li>
                        ))}
                      </ul>
                    </li>
                  );
                })}
              </ul>
            </section>
            <section aria-labelledby="yaml-title" className="flex min-w-0 flex-col gap-2">
              <div className="flex items-center gap-2">
                <h2 id="yaml-title" className="flex-1 text-base font-semibold">
                  overlay.yaml: published vs draft
                </h2>
                <Segmented label="Diff layout" size="sm" value={layout} onChange={setLayout} options={[{ value: 'split', label: 'Split' }, { value: 'unified', label: 'Unified' }]} />
              </div>
              {diff.data ? <DiffView layout={layout} oldText={diff.data.fromYaml} newText={diff.data.toYaml} labels={[`v${draft.data?.basedOnRev ?? '–'} (published)`, 'Draft']} /> : <Skeleton className="h-64" />}
            </section>
          </div>
        )}
      </div>
      <section aria-labelledby="versions-title" className="flex min-w-0 flex-col gap-2 rounded-xl border bg-card">
        <h2 id="versions-title" className="px-4 pt-4 text-base font-semibold">
          Versions
        </h2>
        <div className="relative overflow-x-auto">
          <table className="w-full text-[13.5px]">
            <thead>
              <tr className="bg-muted/50 text-left text-muted-foreground">
                <th scope="col" className="px-4 py-2 font-medium">Version</th>
                <th scope="col" className="px-2 py-2 font-medium">Note</th>
                <th scope="col" className="px-2 py-2 font-medium">Source</th>
                <th scope="col" className="px-2 py-2 font-medium">Author</th>
                <th scope="col" className="px-2 py-2 font-medium">Running in</th>
                <th scope="col" className="px-2 py-2 font-medium">When</th>
                <th scope="col" className="px-4 py-2 text-right font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {versions.data?.items.map((v, i) => (
                <tr key={v.id} className="border-t">
                  <td className="px-4 py-2.5 font-medium">
                    v{v.rev} {i === 0 ? <Pill tone="brand">current</Pill> : null}
                  </td>
                  <td className="px-2 py-2.5">{v.message}</td>
                  <td className="px-2 py-2.5">
                    <Pill tone={SOURCE_LABEL[v.source].tone}>{SOURCE_LABEL[v.source].label}</Pill>
                  </td>
                  <td className="px-2 py-2.5 text-muted-foreground">{v.createdBy?.name ?? (v.source === 'file' ? 'neurouter.yaml' : '—')}</td>
                  <td className="px-2 py-2.5">
                    <span className="flex flex-wrap gap-1">
                      {v.environments.map((slug) => (
                        <EnvBadge key={slug} slug={slug} kind={envKind(slug)} />
                      ))}
                    </span>
                  </td>
                  <td className="px-2 py-2.5 text-muted-foreground">{formatRelative(v.createdAt)}</td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap">
                    {v.rev > 1 ? (
                      <Button variant="ghost" size="xs" onClick={() => void navigate({ search: (p) => ({ ...p, compare: v.rev }) })}>
                        Diff vs v{v.rev - 1}
                      </Button>
                    ) : null}
                    {i > 0 ? (
                      <GatedButton cap="overlays:write" variant="ghost" size="xs" disabled={managed} disabledReason={managed ? 'The overlay is managed by a file: revert it there' : null} onClick={() => setRevertTo(v.rev)}>
                        <Undo2Icon /> Revert to this
                      </GatedButton>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {s.compare ? <VersionDiffDialog serverId={serverId} rev={s.compare} onClose={() => void navigate({ search: (p) => ({ ...p, compare: undefined }) })} /> : null}
      {!managed ? (
        <PublishDialog
          serverId={serverId}
          open={!!s.publish && (n > 0 || showingResult)}
          onClose={() => {
            setShowingResult(false);
            void navigate({ search: (p) => ({ ...p, publish: undefined }) });
          }}
          onPublished={() => setShowingResult(true)}
          changes={n}
          tools={groups.length}
        />
      ) : null}
      {managed ? <ExportDraftDialog serverId={serverId} open={exporting} onClose={() => setExporting(false)} /> : null}
      <ConfirmDialog
        open={revertTo !== null}
        onOpenChange={(o) => !o && setRevertTo(null)}
        title={`Revert to v${revertTo}?`}
        description={`This publishes v${revertTo} again as a new version.${n ? ' Your draft is kept and rebased on it.' : ''}`}
        confirmLabel="Revert"
        onConfirm={() =>
          revert.mutate(
            { toRev: revertTo!, expectedRev: versions.data?.items[0]?.rev ?? null },
            {
              onSuccess: (r) => {
                notifySuccess(`Published v${r.revision.rev} (revert)`, r.draft?.kept ? 'Your draft was kept and rebased.' : undefined);
                setRevertTo(null);
              },
              onError: (e) => notifyError(e),
            },
          )
        }
      />
    </div>
  );
}

function VersionDiffDialog({ serverId, rev, onClose }: { serverId: string; rev: number; onClose: () => void }) {
  const diff = useQuery(overlayDiffQuery(serverId, String(rev - 1), String(rev)));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            v{rev - 1} → v{rev}
          </DialogTitle>
        </DialogHeader>
        <div className="max-h-[60vh] overflow-auto">{diff.data ? <DiffView layout="unified" oldText={diff.data.fromYaml} newText={diff.data.toYaml} labels={[`v${rev - 1}`, `v${rev}`]} /> : <Skeleton className="h-40" />}</div>
      </DialogContent>
    </Dialog>
  );
}
