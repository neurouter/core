import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileCodeIcon, UsersIcon } from 'lucide-react';
import type { OverlayDraft } from '@/contract';
import { Button } from '@/components/ui/button';
import { consumeOwnDraftChange, isOwnEtag, watchedDraftQuery } from '@/features/tools/queries';
import { useMe } from '@/hooks/use-me';
import { formatRelative } from '@/lib/format';

/**
 * "Managed by code" (spec §11 rule 2): the overlay is defined in neurouter.yaml, so console edits stay drafts and
 * publishing happens by committing the file.
 */
export function ManagedByBanner({ draft, compact = false }: { draft: OverlayDraft | undefined; compact?: boolean }) {
  const m = draft?.managedBy ?? (draft?.fileManaged ? { kind: 'file' as const, path: 'neurouter.yaml', line: null, overlayPath: null } : null);
  if (!m) return null;
  return (
    <div role="note" className="flex items-start gap-2 rounded-lg border border-info/40 bg-info-muted px-3 py-2 text-[13.5px]">
      <FileCodeIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>
        Overlay managed by <code className="font-mono">{m.path}</code>
        {m.overlayPath ? (
          <>
            {' '}
            → <code className="font-mono">{m.overlayPath}</code>
          </>
        ) : null}
        {m.line ? ` (line ${m.line})` : ''}.{compact ? ' Changes here are drafts.' : ' Changes here are drafts; commit them to publish.'}
      </span>
    </div>
  );
}

/** "Last edited by Maya, 4 min ago". */
export function DraftEditedBy({ draft }: { draft: OverlayDraft | undefined }) {
  if (!draft?.updatedAt || !draft.changeCount) return null;
  return (
    <span className="text-[12.5px] text-muted-foreground">
      Last edited{draft.updatedBy ? ` by ${draft.updatedBy.name}` : ''}, {formatRelative(draft.updatedAt)}
    </span>
  );
}

/**
 * Watches the shared draft (refetched every 15 s while the page is open, spec §8) and reports when its ETag changed
 * because someone else saved it (this tab's own saves are remembered and ignored).
 */
export function useDraftWatch(serverId: string) {
  const draft = useQuery(watchedDraftQuery(serverId));
  const me = useMe();
  const qc = useQueryClient();
  const seen = useRef<string | null>(null);
  const [elsewhere, setElsewhere] = useState<{ by: string | null } | null>(null);
  const etag = draft.data?.etag ?? null;
  useEffect(() => {
    if (!etag) return;
    const changed = !!seen.current && seen.current !== etag;
    const own = isOwnEtag(qc, etag) || (changed && consumeOwnDraftChange(qc, serverId)) || draft.data?.updatedBy?.id === me.user.id;
    if (changed && !own) setElsewhere({ by: draft.data?.updatedBy?.name ?? null });
    seen.current = etag;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [etag]);
  return { draft, elsewhere, dismiss: () => setElsewhere(null) };
}

export function EditedElsewhereBanner({ elsewhere, onDismiss }: { elsewhere: { by: string | null } | null; onDismiss: () => void }) {
  if (!elsewhere) return null;
  return (
    <div role="status" className="flex items-center gap-2 rounded-lg border border-warning/40 bg-warning-muted px-3 py-2 text-[13.5px]">
      <UsersIcon aria-hidden="true" className="size-4 shrink-0" />
      <span className="flex-1">The draft was edited by {elsewhere.by ?? 'someone else'}. What you see is up to date; your next save builds on their changes.</span>
      <Button variant="ghost" size="xs" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  );
}

/** Saves text as a file in the browser (Export draft). */
export function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/yaml' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
