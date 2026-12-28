import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import type { OverlayPublishResult } from '@/contract';
import { GatedButton } from '@/components/app/gated';
import { draftQuery, useDiscardDraft } from '@/features/tools/queries';
import { environmentsQuery } from '@/features/environments/queries';
import { bottomBarRef } from '@/lib/bottom-bar';
import { plural } from '@/lib/format';
import { notifySuccess } from '@/lib/notify';
import { DraftEditedBy } from './draft-status';
import { ExportDraftDialog, PublishDialog } from './publish-dialog';

/**
 * Sticky draft bar (prototype ToolOverlay): "3 unpublished changes · Review & publish". Publishing pins the new build
 * to the non-prod environments by default. With `onPublished` the publish dialog opens in place (the tool page follows
 * its tool to the new build); otherwise "Review & publish" goes to the overlay page. A file-managed overlay offers
 * "Export draft" instead.
 */
export function OverlayDraftBar({ serverId, onPublished }: { serverId: string; onPublished?: (r: OverlayPublishResult) => void }) {
  const draft = useQuery(draftQuery(serverId));
  const envs = useQuery(environmentsQuery(serverId));
  const discard = useDiscardDraft(serverId);
  const [dialog, setDialog] = useState<'publish' | 'export' | null>(null);
  const n = draft.data?.changeCount ?? 0;
  const managed = !!(draft.data?.managedBy ?? draft.data?.fileManaged);
  const tools = new Set(draft.data?.changes.map((c) => c.target)).size;
  const dialogs = (
    <>
      {onPublished ? <PublishDialog serverId={serverId} open={dialog === 'publish'} onClose={() => setDialog(null)} changes={n} tools={tools} onPublished={onPublished} /> : null}
      {managed ? <ExportDraftDialog serverId={serverId} open={dialog === 'export'} onClose={() => setDialog(null)} /> : null}
    </>
  );
  // the publish dialog stays mounted after the draft empties so it can show the outcome and Undo: it keeps its place in
  // the tree with or without the bar (moving it under another parent remounted it and lost the outcome)
  if (!n) return <>{null}{dialogs}</>;
  const next = (draft.data?.basedOnRev ?? 0) + 1;
  const pins = envs.data?.items.filter((e) => e.kind !== 'prod' && !e.isMock).map((e) => e.slug) ?? ['dev', 'qa'];
  const prod = envs.data?.items.some((e) => e.kind === 'prod');
  return (
    <>
      <div role="region" aria-label="Unpublished overlay changes" ref={bottomBarRef} data-bottom-bar className="sticky bottom-0 z-[5] -mx-4 mt-auto flex flex-wrap items-center gap-3 border-t border-brand-border bg-brand-muted px-4 py-3 md:-mx-8 md:px-8">
        <span className="flex flex-col">
          <span className="font-semibold" aria-live="polite">
            {plural(n, 'unpublished change')}
          </span>
          <DraftEditedBy draft={draft.data} />
        </span>
        <span className="flex-1 text-[13px] text-muted-foreground">
          {managed
            ? `Overlay managed by ${draft.data?.managedBy?.path ?? 'neurouter.yaml'}${draft.data?.managedBy?.overlayPath ? ` → ${draft.data.managedBy.overlayPath}` : ''}${draft.data?.managedBy?.line ? ` (line ${draft.data.managedBy.line})` : ''}. Changes here are drafts; commit them to publish.`
            : `Publishing creates overlay v${next} and pins it to ${pins.join(' and ') || 'the non-prod environments'}.${prod ? ` Prod stays on v${draft.data?.basedOnRev ?? '–'} until you promote it.` : ''}`}
        </span>
        <GatedButton cap="overlays:write" variant="outline" size="lg" className="bg-card" disabled={discard.isPending} onClick={() => discard.mutate(undefined, { onSuccess: () => notifySuccess('Draft discarded') })}>
          Discard
        </GatedButton>
        {managed ? (
          <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" size="lg" onClick={() => setDialog('export')}>
            Export draft
          </GatedButton>
        ) : onPublished ? (
          <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" size="lg" onClick={() => setDialog('publish')}>
            Review &amp; publish
          </GatedButton>
        ) : (
          <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" size="lg" render={<Link to="/servers/$serverId/overlay" params={{ serverId }} search={{ publish: 1 }} />} nativeButton={false}>
            Review &amp; publish
          </GatedButton>
        )}
      </div>
      {dialogs}
    </>
  );
}
