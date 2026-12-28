import { Suspense, lazy, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangleIcon, CircleAlertIcon, InfoIcon } from 'lucide-react';
import type { Diagnostic, OverlayDraft } from '@/contract';
import { GatedButton, useGate } from '@/components/app/gated';
import { DiffView } from '@/components/code/diff-view';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { draftQuery, overlayDiffQuery, overlayImpactQuery, selectorsQuery, useSaveDraftYaml, validateYamlQuery } from '@/features/tools/queries';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { ApiError } from '@/lib/api-client';
import { plural } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';
import { cn } from '@/lib/utils';
import { RenameImpact, RiskImpact } from './publish-dialog';
import type { YamlEditorHandle } from './yaml-editor';

const YamlEditor = lazy(() => import('./yaml-editor'));

export interface YamlConflict {
  mine: string;
  theirs: OverlayDraft;
  published: string;
}

/**
 * Someone saved the draft while this tab edited the YAML (409 draft_conflict): yours, the server's draft and the
 * published YAML side by side; "Take theirs" drops the local edits, "Keep mine" saves them over the server's draft.
 */
export function ConflictView({ conflict, onTakeTheirs, onKeepMine, busy }: { conflict: YamlConflict; onTakeTheirs: () => void; onKeepMine: () => void; busy: boolean }) {
  return (
    <section aria-label="Draft conflict" className="flex flex-col gap-3 rounded-xl border border-warning/50 bg-warning-muted/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <AlertTriangleIcon aria-hidden="true" className="size-4 text-warning" />
        <h2 className="flex-1 text-base font-semibold">
          {conflict.theirs.updatedBy ? `${conflict.theirs.updatedBy.name} saved the draft` : 'The draft was saved elsewhere'} while you were editing
        </h2>
        <Button variant="outline" size="sm" onClick={onTakeTheirs} disabled={busy}>
          Take theirs
        </Button>
        <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" size="sm" onClick={onKeepMine} disabled={busy}>
          Keep mine
        </GatedButton>
      </div>
      <div className="grid gap-3 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-semibold">Yours vs published</h3>
          <DiffView layout="unified" oldText={conflict.published} newText={conflict.mine} labels={['Published', 'Yours']} />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-semibold">Server draft vs published</h3>
          <DiffView layout="unified" oldText={conflict.published} newText={conflict.theirs.yaml} labels={['Published', 'Server draft']} />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-sm font-semibold">Published</h3>
          <pre aria-label="Published YAML" className="max-h-80 overflow-auto rounded-lg border bg-card p-2 font-mono text-[12px]">
            {conflict.published}
          </pre>
        </div>
      </div>
    </section>
  );
}

const SEVERITY_ICON = { error: CircleAlertIcon, warning: AlertTriangleIcon, info: InfoIcon } as const;

/** Problems list under the editor: one line per diagnostic, a click jumps to its line. */
export function ProblemsList({ diagnostics, onJump }: { diagnostics: readonly Diagnostic[]; onJump: (line: number) => void }) {
  if (!diagnostics.length) return <span className="text-[13px] text-muted-foreground">No problems.</span>;
  return (
    <ul aria-label="Problems" className="flex flex-col gap-0.5 text-[13px]">
      {diagnostics.map((d, i) => {
        const Icon = SEVERITY_ICON[d.severity];
        return (
          <li key={i}>
            <button type="button" onClick={() => onJump(d.line ?? 1)} className="flex w-full items-start gap-1.5 rounded px-1 py-0.5 text-left hover:bg-muted">
              <Icon aria-hidden="true" className={cn('mt-0.5 size-3.5 shrink-0', d.severity === 'error' ? 'text-destructive' : d.severity === 'warning' ? 'text-warning' : 'text-muted-foreground')} />
              <span className="w-14 shrink-0 text-muted-foreground tabular-nums">{d.line ? `line ${d.line}` : '—'}</span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{d.message}</span>
              <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">{d.code}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Edit YAML (spec §9): the whole draft in CodeMirror with schema and selector completion, validation 500 ms after the
 * last keystroke, Save with `If-Match` and the whole-draft preview (counts, renamed tools, risk changes).
 */
export function YamlTab({ serverId }: { serverId: string }) {
  const qc = useQueryClient();
  const draft = useQuery(draftQuery(serverId));
  const selectors = useQuery(selectorsQuery(serverId));
  const impact = useQuery(overlayImpactQuery(serverId));
  const gate = useGate('overlays:write', 'overlays.updateDraft');
  const save = useSaveDraftYaml(serverId);
  const [buffer, setBuffer] = useState<string | null>(null);
  const [base, setBase] = useState<{ yaml: string; etag: string } | null>(null);
  const [conflict, setConflict] = useState<YamlConflict | null>(null);
  const [saveDiagnostics, setSaveDiagnostics] = useState<Diagnostic[] | null>(null);
  const editor = useRef<YamlEditorHandle>(null);
  // adopt the server's draft when nothing is edited locally (first load, own save, someone else's save); state is
  // adjusted during render when the ETag changes (React's "storing information from previous renders" pattern)
  const [seenEtag, setSeenEtag] = useState<string | null>(null);
  const d = draft.data;
  if (d && d.etag !== seenEtag) {
    setSeenEtag(d.etag);
    if (buffer === null || (base && buffer === base.yaml)) {
      setBuffer(d.yaml);
      setBase({ yaml: d.yaml, etag: d.etag });
    }
  }
  const text = buffer ?? draft.data?.yaml ?? '';
  const dirty = !!base && text !== base.yaml;
  const debounced = useDebouncedValue(text, 500);
  const validation = useQuery({ ...validateYamlQuery(serverId, debounced), enabled: !!draft.data && debounced.length > 0 });
  const diagnostics = saveDiagnostics ?? validation.data?.diagnostics ?? draft.data?.validation.diagnostics ?? [];
  const counts = validation.data?.preview ?? draft.data?.preview;
  const changedTools = new Set(draft.data?.changes.filter((c) => c.kind === 'tool').map((c) => c.target)).size;
  const doSave = (etag: string) => {
    setSaveDiagnostics(null);
    save.mutate(
      { yaml: text, etag },
      {
        onSuccess: (d) => {
          setBase({ yaml: d.yaml, etag: d.etag });
          setBuffer(d.yaml);
          setConflict(null);
          notifySuccess('Draft saved');
        },
        onError: async (err) => {
          if (err instanceof ApiError && err.code === 'draft_conflict') {
            const theirs = await qc.fetchQuery({ ...draftQuery(serverId), staleTime: 0 });
            const diff = await qc.fetchQuery(overlayDiffQuery(serverId, String(theirs.basedOnRev ?? 0), 'draft')).catch(() => null);
            setConflict({ mine: text, theirs, published: diff?.fromYaml ?? '' });
            return;
          }
          if (err instanceof ApiError && err.status === 422) {
            const ds = Array.isArray(err.extensions.diagnostics) ? (err.extensions.diagnostics as Diagnostic[]) : null;
            if (ds?.length) setSaveDiagnostics(ds);
            notifyError(err, 'Not saved: fix the problems first');
            return;
          }
          notifyError(err, 'Could not save the draft');
        },
      },
    );
  };
  if (!draft.data) return <Skeleton className="h-80" />;
  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const c = impact.data?.counts;
  return (
    <div className="flex flex-col gap-4">
      {conflict ? (
        <ConflictView
          conflict={conflict}
          busy={save.isPending}
          onTakeTheirs={() => {
            setBuffer(conflict.theirs.yaml);
            setBase({ yaml: conflict.theirs.yaml, etag: conflict.theirs.etag });
            setConflict(null);
          }}
          onKeepMine={() => doSave(conflict.theirs.etag)}
        />
      ) : null}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex-1 text-[13px] text-muted-foreground" aria-live="polite">
              {plural(changedTools, 'tool')} changed
              {counts ? ` · visible ${counts.visibleCount} of ${counts.toolCount} · lint score ${counts.lintScore}` : ''}
              {validation.isFetching ? ' · checking…' : ''}
              {dirty ? ' · unsaved edits' : ''}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={!dirty || save.isPending}
              onClick={() => {
                setBuffer(base?.yaml ?? draft.data.yaml);
                setSaveDiagnostics(null);
              }}
            >
              Revert edits
            </Button>
            <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" size="sm" disabled={!dirty || save.isPending || !!conflict} disabledReason={conflict ? 'Resolve the conflict first' : null} onClick={() => base && doSave(base.etag)}>
              Save draft
            </GatedButton>
          </div>
          <Suspense fallback={<Skeleton className="h-80" />}>
            <YamlEditor
              handle={editor}
              label="Overlay draft YAML"
              value={text}
              onChange={(v) => {
                setBuffer(v);
                setSaveDiagnostics(null);
              }}
              diagnostics={diagnostics}
              selectors={selectors.data?.items ?? []}
              readOnly={gate.disabled}
            />
          </Suspense>
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <section aria-label="Problems" className="flex flex-col gap-1.5 rounded-xl border bg-card p-4">
            <h2 className="text-base font-semibold">Problems{diagnostics.length ? ` (${diagnostics.length}${errors ? `, ${plural(errors, 'error')}` : ''})` : ''}</h2>
            <ProblemsList diagnostics={diagnostics} onJump={(l) => editor.current?.jumpTo(l)} />
          </section>
          <section aria-label="Whole-draft preview" className="flex flex-col gap-2 rounded-xl border bg-card p-4">
            <h2 className="text-base font-semibold">Saved draft vs published</h2>
            {c ? (
              <dl className="grid grid-cols-3 gap-2 text-[13px]">
                <div>
                  <dt className="text-muted-foreground">Tools</dt>
                  <dd className="tabular-nums">
                    {c.before.toolCount} → {c.after.toolCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Visible</dt>
                  <dd className="tabular-nums">
                    {c.before.visibleCount} → {c.after.visibleCount}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Lint score</dt>
                  <dd className="tabular-nums">
                    {c.before.lintScore} → {c.after.lintScore}
                  </dd>
                </div>
              </dl>
            ) : (
              <Skeleton className="h-10" />
            )}
            <RenameImpact impact={impact.data} />
            <RiskImpact impact={impact.data} />
          </section>
        </div>
      </div>
    </div>
  );
}
