import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangleIcon, CheckCircle2Icon, CircleSlashIcon, DownloadIcon, Undo2Icon } from 'lucide-react';
import type { OverlayEnvironmentOutcome, OverlayImpact, OverlayPublishResult } from '@/contract';
import { GatedButton } from '@/components/app/gated';
import { DiffView } from '@/components/code/diff-view';
import { CopyButton } from '@/components/code/copy-button';
import { EnvBadge, Pill } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { environmentsQuery } from '@/features/environments/queries';
import { draftQuery, overlayDiffQuery, overlayImpactQuery, usePublish, useRevert } from '@/features/tools/queries';
import { ApiError } from '@/lib/api-client';
import { plural } from '@/lib/format';
import { errorMessage, notifyError, notifySuccess } from '@/lib/notify';
import { changedSelectorsPatch } from './form-model';
import { downloadText } from './draft-status';

/** Why an environment did not move to the new build, in words. */
export function notMovedReason(e: Pick<OverlayEnvironmentOutcome, 'reason' | 'slug'>): string {
  switch (e.reason) {
    case 'prod_manual':
      return 'stays on its build until you promote it (prod without auto-promote)';
    case 'policy_blocked':
      return 'kept its build: its published policies fail on the new build (see Policies)';
    case 'not_selected':
      return 'not selected';
    default:
      return 'did not move';
  }
}

export function EnvironmentOutcomes({ items, future = false }: { items: OverlayEnvironmentOutcome[]; future?: boolean }) {
  if (!items.length) return null;
  return (
    <ul className="flex flex-col gap-1 text-[13.5px]" aria-label={future ? 'Environments this publish moves' : 'Environments after the publish'}>
      {items.map((e) => (
        <li key={e.id} className="flex items-center gap-2">
          {e.moved ? <CheckCircle2Icon aria-hidden="true" className="size-4 text-success" /> : <CircleSlashIcon aria-hidden="true" className="size-4 text-muted-foreground" />}
          <EnvBadge slug={e.slug} kind={e.kind === 'prod' ? 'prod' : e.kind === 'qa' ? 'qa' : 'dev'} />
          <span className={e.moved ? '' : 'text-muted-foreground'}>{e.moved ? (future ? 'moves to the new build' : 'runs the new build now') : notMovedReason(e)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Renamed tools and what still names them (spec §10.1). */
export function RenameImpact({ impact }: { impact: OverlayImpact | undefined }) {
  if (!impact?.renames.length) return null;
  return (
    <section aria-label="Renamed tools" className="flex flex-col gap-1.5">
      <h3 className="text-sm font-semibold">Renamed tools</h3>
      <ul className="flex flex-col gap-1.5 text-[13.5px]">
        {impact.renames.map((r) => (
          <li key={r.key}>
            <span className="font-mono">{r.from}</span> → <span className="font-mono">{r.to}</span>
            {r.references.length ? (
              <ul className="mt-1 ml-4 flex flex-col gap-0.5">
                {r.references.map((ref, i) => (
                  <li key={i} className="flex items-center gap-1.5 text-[13px]">
                    <Pill tone={ref.blocking ? 'err' : 'warn'}>{ref.blocking ? 'blocks publish' : 'warning'}</Pill>
                    <span>{ref.detail}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="text-muted-foreground"> · nothing else names it</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Risk flag changes and their effects (spec §10.2). `acks`: optional acknowledgement checkboxes. */
export function RiskImpact({ impact, acks, onAck }: { impact: OverlayImpact | undefined; acks?: Set<string>; onAck?: (id: string, on: boolean) => void }) {
  if (!impact?.riskChanges.length) return null;
  return (
    <section aria-label="Risk changes" className="flex flex-col gap-1.5">
      <h3 className="text-sm font-semibold">Risk changes</h3>
      <ul className="flex flex-col gap-1.5 text-[13.5px]">
        {impact.riskChanges.map((r) => (
          <li key={`${r.key}:${r.field}`} className="flex flex-col gap-0.5">
            <span>
              <span className="font-mono">{r.name}</span>: {r.field} {String(r.from)} → {String(r.to)}
            </span>
            {r.effects.map((e) => (
              <span key={e} className="ml-4 text-[13px] text-muted-foreground">
                {e}
              </span>
            ))}
            {r.acknowledgement && onAck ? (
              <label className="ml-4 inline-flex items-center gap-2 text-[13px] font-medium">
                <Checkbox checked={!!acks?.has(r.acknowledgement)} onCheckedChange={(v) => onAck(r.acknowledgement!, !!v)} /> I understand: publish this risk change
              </label>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Publish (spec §8, §10, A-OVERLAY-LIFECYCLE): change note, the YAML diff, what the publish affects (renames still
 * referenced, risk changes to acknowledge, environments that move or not) and, after publishing, the outcome with
 * Undo. `onPublished` lets the tool page follow its tool to the new build.
 */
export function PublishDialog({ serverId, open, onClose, changes, tools, onPublished }: { serverId: string; open: boolean; onClose: () => void; changes: number; tools: number; onPublished?: (r: OverlayPublishResult) => void }) {
  const qc = useQueryClient();
  const draft = useQuery(draftQuery(serverId));
  const envs = useQuery(environmentsQuery(serverId));
  const diff = useQuery({ ...overlayDiffQuery(serverId, String(draft.data?.basedOnRev ?? 0), 'draft'), enabled: open && !!draft.data });
  const publish = usePublish(serverId);
  const revert = useRevert(serverId);
  const [message, setMessage] = useState('');
  const [pins, setPins] = useState<Record<string, boolean> | null>(null);
  const [fix, setFix] = useState(false);
  const [acks, setAcks] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<OverlayPublishResult | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const list = envs.data?.items ?? [];
  const pinned = pins ?? Object.fromEntries(list.map((e) => [e.id, e.kind !== 'prod']));
  const pinTo = Object.entries(pinned).filter(([, v]) => v).map(([k]) => k);
  const impact = useQuery({ ...overlayImpactQuery(serverId, [], pinTo), enabled: open && !result && !!envs.data });
  const next = (draft.data?.basedOnRev ?? 0) + 1;
  const blocking = !!impact.data?.blocking;
  const missingAcks = (impact.data?.acknowledgements ?? []).filter((a) => !acks.has(a));
  const close = () => {
    setResult(null);
    setConflict(null);
    setFix(false);
    setAcks(new Set());
    onClose();
  };
  const reload = () => {
    setConflict(null);
    void qc.invalidateQueries({ queryKey: ['overlay', serverId] });
  };
  const undo = (r: OverlayPublishResult) => {
    // the first publish is undone by publishing "no overlay" (revision 0)
    const to = r.revision.basedOnRev ?? 0;
    revert.mutate(
      { toRev: to, expectedRev: r.revision.rev, message: `Undo v${r.revision.rev}` },
      {
        onSuccess: (u) => {
          notifySuccess(to ? `Published v${u.revision.rev}: back to v${to}` : `Published v${u.revision.rev}: no overlay, as before v${r.revision.rev}`);
          onPublished?.(u);
          close();
        },
        onError: (e) => notifyError(e, 'Could not undo'),
      },
    );
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="sm:max-w-3xl">
        {result ? (
          <>
            <DialogHeader>
              <DialogTitle>Published overlay v{result.revision.rev}</DialogTitle>
              <DialogDescription>Agents on the environments that moved see the new definitions on their next tools/list (clients that cache the list re-list within 10 s).</DialogDescription>
            </DialogHeader>
            <div className="flex max-h-[60vh] flex-col gap-3 overflow-auto">
              <EnvironmentOutcomes items={result.environments} />
              {result.fixed.length ? (
                <section aria-label="References updated" className="flex flex-col gap-1">
                  <h3 className="text-sm font-semibold">References updated</h3>
                  <ul className="list-disc pl-5 text-[13.5px]">
                    {result.fixed.map((f) => (
                      <li key={f}>{f}</li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {result.warnings.length ? (
                <section aria-label="Warnings" className="flex flex-col gap-1">
                  <h3 className="text-sm font-semibold">Warnings</h3>
                  <ul className="flex flex-col gap-0.5 text-[13.5px]">
                    {result.warnings.map((w, i) => (
                      <li key={i} className="flex items-start gap-1.5">
                        <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 text-warning" /> {w.message}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              <Link to="/evals" search={{ server: serverId, new: 1 }} className="text-[13.5px] font-medium text-primary underline">
                Run the eval suite on dev
              </Link>
            </div>
            <DialogFooter>
              <GatedButton cap="overlays:write" variant="outline" disabled={revert.isPending} onClick={() => undo(result)}>
                <Undo2Icon /> Undo
              </GatedButton>
              <Button onClick={close}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Publish overlay v{next}</DialogTitle>
              <DialogDescription>
                {plural(changes, 'change')} to {plural(tools, 'tool')}.
              </DialogDescription>
            </DialogHeader>
            <form
              id="publish-form"
              className="flex max-h-[62vh] flex-col gap-4 overflow-auto"
              onSubmit={(e) => {
                e.preventDefault();
                setConflict(null);
                publish.mutate(
                  { message, pinTo, ...(acks.size ? { acknowledge: [...acks] } : {}), ...(fix ? { fixReferences: true } : {}) },
                  {
                    onSuccess: (r) => {
                      setMessage('');
                      setResult(r);
                      onPublished?.(r);
                    },
                    onError: (err) => {
                      if (err instanceof ApiError && err.code === 'overlay_conflict') return setConflict(err.detail ?? 'Another publish came first.');
                      if (err instanceof ApiError && (err.code === 'overlay_rename_referenced' || err.code === 'overlay_ack_required')) void impact.refetch();
                      notifyError(err, 'Could not publish');
                    },
                  },
                );
              }}
            >
              {conflict ? (
                <div role="alert" className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive-muted px-3 py-2 text-[13.5px]">
                  <span className="flex-1">The overlay changed since this draft was based on it (another publish, a revert or a sync came first). Reload to see the current version, then publish again. {conflict}</span>
                  <Button type="button" size="sm" variant="outline" onClick={reload}>
                    Reload
                  </Button>
                </div>
              ) : null}
              <div className="max-h-[28vh] overflow-auto">{diff.data ? <DiffView layout="unified" oldText={diff.data.fromYaml} newText={diff.data.toYaml} labels={[`v${draft.data?.basedOnRev ?? '–'} (published)`, 'Draft']} /> : <Skeleton className="h-32" />}</div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="pub-note">Change note</Label>
                <Textarea id="pub-note" rows={2} required maxLength={500} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Rewrite the search description; cap list sizes" />
              </div>
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 text-sm font-medium">Pin to environments</legend>
                <div className="flex flex-wrap gap-4">
                  {list.map((e) => (
                    <label key={e.id} className="inline-flex items-center gap-2 text-[13.5px]">
                      <Checkbox checked={!!pinned[e.id]} onCheckedChange={(v) => setPins({ ...pinned, [e.id]: !!v })} />
                      <EnvBadge slug={e.slug} kind={e.isMock ? 'mock' : e.kind} />
                      {e.kind === 'prod' ? <span className="text-xs text-muted-foreground">promote when ready</span> : null}
                    </label>
                  ))}
                </div>
              </fieldset>
              {impact.data ? (
                <>
                  <section aria-label="Where it applies" className="flex flex-col gap-1.5">
                    <h3 className="text-sm font-semibold">Where it applies</h3>
                    <EnvironmentOutcomes items={impact.data.environments} future />
                  </section>
                  <RenameImpact impact={impact.data} />
                  {blocking ? (
                    <label className="inline-flex items-center gap-2 text-[13.5px] font-medium">
                      <Checkbox checked={fix} onCheckedChange={(v) => setFix(!!v)} /> Also update these references (published together with the overlay, or not at all)
                    </label>
                  ) : null}
                  <RiskImpact impact={impact.data} acks={acks} onAck={(id, on) => setAcks((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; })} />
                </>
              ) : impact.isError ? (
                <span className="text-[13px] text-muted-foreground">Could not check the impact: {errorMessage(impact.error)}</span>
              ) : (
                <Skeleton className="h-16" />
              )}
            </form>
            <DialogFooter>
              <Button variant="outline" onClick={close}>
                Cancel
              </Button>
              <GatedButton
                cap="overlays:write"
                type="submit"
                form="publish-form"
                disabled={!message.trim() || publish.isPending || (blocking && !fix) || missingAcks.length > 0}
                disabledReason={blocking && !fix ? 'A renamed tool is still referenced: update the references or fix them first' : missingAcks.length ? 'Acknowledge the risk changes first' : null}
              >
                Publish v{next}
              </GatedButton>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * File-managed servers (spec §11 rule 2): Publish becomes "Export draft": download the full draft file, or copy a
 * YAML patch of just the changed selectors, to commit.
 */
export function ExportDraftDialog({ serverId, open, onClose }: { serverId: string; open: boolean; onClose: () => void }) {
  const draft = useQuery(draftQuery(serverId));
  const d = draft.data;
  const name = d?.managedBy?.overlayPath?.split('/').pop() ?? 'overlay.yaml';
  const patch = d ? changedSelectorsPatch(d.yaml, d.changes) : '';
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Export draft</DialogTitle>
          <DialogDescription>This overlay is published from {d?.managedBy?.path ?? 'neurouter.yaml'}. Commit the draft to the overlay file; the next config sync publishes it.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">Changed selectors</h3>
          <pre aria-label="Draft patch" className="max-h-[40vh] overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-[12.5px]">
            {patch}
          </pre>
        </div>
        <DialogFooter>
          <CopyButton value={patch} label="Copy patch" variant="outline" size="sm" />
          <Button size="sm" disabled={!d} onClick={() => d && downloadText(name, d.yaml)}>
            <DownloadIcon /> Download {name}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
