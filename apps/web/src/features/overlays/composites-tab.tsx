/**
 * Overlay page → Composites tab: the draft's composite tools (scripts that call other tools) and the shared `lib`
 * code put before every composite script. Every edit is a patch op on the draft (`set_composite`,
 * `remove_composite`, `set_lib`, `unset_lib`), like the tool form, so the draft bar, change list and publish keep
 * working.
 */
import { Suspense, lazy, useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import type { OverlayComposite, OverlayPatchOp, ToolRow } from '@/contract';
import { GatedButton, useGate } from '@/components/app/gated';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { EmptyState, ErrorState } from '@/components/feedback/states';
import { Pill } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { draftQuery, toolsQuery, usePatchDraft } from '@/features/tools/queries';
import { ApiError } from '@/lib/api-client';
import { plural } from '@/lib/format';
import { notifySuccess } from '@/lib/notify';
import { OVERLAY_LIB_MAX_BYTES, compositeFromForm, emptyForm, formOf, readDraftComposites, utf8Bytes, type CompositeForm, type FormErrors } from './composites-model';

const PythonEditor = lazy(() => import('./python-editor'));

const SCRIPT_PLACEHOLDER = `# The input arguments are variables; tools are functions of the server's namespace
# (its slug, "-" as "_"), e.g. for a server "shop":
order = shop.get_order(order_id=order_id)
return {"status": order["status"], "local": ops.to_local(order["created_at"], "Europe/Berlin")}`;

const LIB_PLACEHOLDER = `# Helpers every composite script can use, e.g.
def office_time(iso):
    return ops.to_local(iso, "America/New_York")`;

/** The server's answer to a rejected save: its message, field errors and overlay diagnostics. */
function SaveError({ error }: { error: unknown }) {
  if (!error) return null;
  const e = error instanceof ApiError ? error : null;
  const diags = (Array.isArray(e?.extensions.diagnostics) ? e.extensions.diagnostics : []) as { message?: string; line?: number }[];
  return (
    <div role="alert" className="flex flex-col gap-1 rounded-lg border border-destructive/40 bg-destructive-muted px-3 py-2 text-[13.5px]">
      <span>{e ? (e.detail ?? e.title) : error instanceof Error ? error.message : 'Could not save the change'}</span>
      {e?.fieldErrors.length || diags.length ? (
        <ul className="list-disc pl-5 text-[13px]">
          {e?.fieldErrors.map((f, i) => (
            <li key={`f${i}`}>
              {f.path.length ? <span className="font-mono">{f.path.join('.')}: </span> : null}
              {f.message}
            </li>
          ))}
          {diags.map((d, i) => (
            <li key={`d${i}`}>
              {d.line ? `line ${d.line}: ` : ''}
              {d.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <span id={id} className="text-[12.5px] text-destructive">
      {message}
    </span>
  );
}

export default function CompositesTab({ serverId }: { serverId: string }) {
  const draft = useQuery(draftQuery(serverId));
  const tools = useQuery(toolsQuery(serverId, { visibility: 'all' }));
  const patch = usePatchDraft(serverId);
  const gate = useGate('overlays:write', 'overlays.updateDraft');
  const [editing, setEditing] = useState<{ mode: 'add' } | { mode: 'edit'; name: string; value: OverlayComposite } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const yaml = draft.data?.yaml;
  const parsed = useMemo(() => {
    if (yaml === undefined) return null;
    try {
      return { ok: true as const, ...readDraftComposites(yaml) };
    } catch (e) {
      return { ok: false as const, error: e as Error };
    }
  }, [yaml]);
  if (draft.isError) return <ErrorState error={draft.error} onRetry={() => void draft.refetch()} />;
  if (!parsed) return <Skeleton className="h-40" />;
  if (!parsed.ok) return <ErrorState error={new Error(`The draft YAML does not parse: ${parsed.error.message}. Fix it in Edit YAML.`)} />;
  const names = parsed.composites.map((c) => c.name);
  const send = (ops: OverlayPatchOp[], ok: string, done?: () => void) => patch.mutate(ops, { onSuccess: () => { notifySuccess(ok); done?.(); } });
  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="composites-title" className="flex flex-col gap-3 rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-start gap-2">
          <div className="flex flex-1 flex-col gap-0.5">
            <h2 id="composites-title" className="text-base font-semibold">
              Composite tools
            </h2>
            <span className="text-[12.5px] text-muted-foreground">
              A composite is one tool backed by a Python script that calls other tools. Tools it lists under Calls may be hidden: then only its script can call them.
            </span>
          </div>
          <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" size="sm" onClick={() => { patch.reset(); setEditing({ mode: 'add' }); }}>
            <PlusIcon /> Add composite
          </GatedButton>
        </div>
        {!parsed.composites.length ? (
          <EmptyState title="No composites" description="Add one to give agents a single tool for a multi-step task." />
        ) : (
          <ul aria-label="Composites" className="flex flex-col divide-y">
            {parsed.composites.map(({ name, value }) => (
              <li key={name} className="flex flex-wrap items-center gap-2 py-2.5">
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[13px] font-medium">{name}</span>
                    {value.title ? <span className="text-[13px] text-muted-foreground">{value.title}</span> : null}
                    {value.write ? <Pill tone="warn">write</Pill> : <Pill tone="muted">read</Pill>}
                    {value.pinned ? <Pill tone="brand">pinned</Pill> : null}
                    <Pill tone="outline">{plural(value.calls?.length ?? 0, 'call')}</Pill>
                  </span>
                  {value.description ? <span className="truncate text-[12.5px] text-muted-foreground">{value.description}</span> : null}
                </span>
                <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" variant="ghost" size="xs" aria-label={`Edit ${name}`} onClick={() => { patch.reset(); setEditing({ mode: 'edit', name, value }); }}>
                  <PencilIcon /> Edit
                </GatedButton>
                <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" variant="ghost" size="xs" aria-label={`Remove ${name}`} onClick={() => setRemoving(name)}>
                  <Trash2Icon /> Remove
                </GatedButton>
              </li>
            ))}
          </ul>
        )}
      </section>
      <LibSection key={parsed.lib ?? ''} lib={parsed.lib} disabled={gate.disabled} pending={patch.isPending} error={editing || removing ? null : patch.error} onSave={(v) => send([{ op: 'set_lib', value: v }], 'Shared code saved to the draft')} onClear={() => send([{ op: 'unset_lib' }], 'Shared code cleared in the draft')} />
      {editing ? (
        <CompositeDialog
          key={editing.mode === 'edit' ? editing.name : '+new'}
          initial={editing.mode === 'edit' ? formOf(editing.name, editing.value) : emptyForm()}
          adding={editing.mode === 'add'}
          taken={editing.mode === 'add' ? names : []}
          composites={names}
          tools={tools.data?.items}
          toolsLoading={tools.isPending}
          pending={patch.isPending}
          error={patch.error}
          disabled={gate.disabled}
          onClose={() => setEditing(null)}
          onSave={(name, value) => send([{ op: 'set_composite', name, value }], `${name} saved to the draft`, () => setEditing(null))}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove ${removing ?? ''}?`}
        description="The composite leaves the draft. Agents keep it until you publish."
        confirmLabel="Remove"
        pending={patch.isPending}
        onConfirm={() => send([{ op: 'remove_composite', name: removing! }], `${removing} removed from the draft`, () => setRemoving(null))}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ shared code (lib) */

function LibSection({ lib, disabled, pending, error, onSave, onClear }: { lib: string | undefined; disabled: boolean; pending: boolean; error: unknown; onSave: (v: string) => void; onClear: () => void }) {
  const [text, setText] = useState(lib ?? '');
  const bytes = utf8Bytes(text);
  const over = bytes > OVERLAY_LIB_MAX_BYTES;
  const dirty = text !== (lib ?? '');
  const sizeId = useId();
  return (
    <section aria-labelledby="lib-title" className="flex flex-col gap-2.5 rounded-xl border bg-card p-4">
      <div className="flex flex-col gap-0.5">
        <h2 id="lib-title" className="text-base font-semibold">
          Shared code (lib)
        </h2>
        <span className="text-[12.5px] text-muted-foreground">
          Python put before every composite script: helper functions and constants. Scripts also have <code>ops.to_local(iso, tz)</code>, <code>ops.from_local(local, tz)</code> and <code>ops.now_in(tz)</code> (IANA zones such as Europe/Berlin).
        </span>
      </div>
      <Suspense fallback={<Skeleton className="h-44" />}>
        <PythonEditor value={text} onChange={setText} label="Shared code (lib)" readOnly={disabled} placeholder={LIB_PLACEHOLDER} describedBy={sizeId} invalid={over} />
      </Suspense>
      <div className="flex flex-wrap items-center gap-2">
        <span id={sizeId} className={over ? 'flex-1 text-[12.5px] text-destructive' : 'flex-1 text-[12.5px] text-muted-foreground tabular-nums'}>
          {(bytes / 1024).toFixed(1)} KiB of {OVERLAY_LIB_MAX_BYTES / 1024} KiB{over ? ': too large to save' : ''}
        </span>
        <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" variant="outline" size="sm" disabled={lib === undefined || pending} onClick={onClear}>
          Clear shared code
        </GatedButton>
        <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" size="sm" disabled={!dirty || !text.trim() || over || pending} disabledReason={over ? 'The shared code is over 16 KiB' : null} onClick={() => onSave(text)}>
          Save shared code
        </GatedButton>
      </div>
      <SaveError error={error} />
    </section>
  );
}

/* ------------------------------------------------------------------ add / edit dialog */

function CompositeDialog({
  initial, adding, taken, composites, tools, toolsLoading, pending, error, disabled, onClose, onSave,
}: {
  initial: CompositeForm;
  adding: boolean;
  taken: string[];
  composites: string[];
  tools: ToolRow[] | undefined;
  toolsLoading: boolean;
  pending: boolean;
  error: unknown;
  disabled: boolean;
  onClose: () => void;
  onSave: (name: string, value: OverlayComposite) => void;
}) {
  const [f, setF] = useState(initial);
  const [errors, setErrors] = useState<FormErrors>({});
  const set = <K extends keyof CompositeForm>(k: K, v: CompositeForm[K]) => setF((p) => ({ ...p, [k]: v }));
  const id = useId();
  const submit = () => {
    const r = compositeFromForm(f, taken);
    setErrors(r.errors ?? {});
    if (r.value) onSave(f.name.trim(), r.value);
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{adding ? 'Add composite' : `Edit ${initial.name}`}</DialogTitle>
          <DialogDescription>Saved to the draft. Agents see it after you publish.</DialogDescription>
        </DialogHeader>
        <form
          id={`${id}-form`}
          noValidate
          className="flex max-h-[66vh] flex-col gap-4 overflow-auto pr-1"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-name`}>Name</Label>
              <Input id={`${id}-name`} value={f.name} readOnly={!adding} disabled={disabled} placeholder="order_summary" className="font-mono" aria-invalid={!!errors.name} aria-describedby={errors.name ? `${id}-name-err` : undefined} onChange={(e) => set('name', e.target.value)} />
              <FieldError id={`${id}-name-err`} message={errors.name} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-title`}>Title</Label>
              <Input id={`${id}-title`} value={f.title} maxLength={200} disabled={disabled} placeholder="Optional" onChange={(e) => set('title', e.target.value)} />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-desc`}>Description</Label>
            <Textarea id={`${id}-desc`} value={f.description} maxLength={4096} disabled={disabled} aria-invalid={!!errors.description} aria-describedby={errors.description ? `${id}-desc-err` : undefined} onChange={(e) => set('description', e.target.value)} />
            <FieldError id={`${id}-desc-err`} message={errors.description} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-schema`}>Input schema (JSON)</Label>
            <Textarea id={`${id}-schema`} value={f.inputSchema} disabled={disabled} spellCheck={false} className="font-mono text-[12.5px]" aria-invalid={!!errors.inputSchema} aria-describedby={errors.inputSchema ? `${id}-schema-err` : undefined} onChange={(e) => set('inputSchema', e.target.value)} />
            <FieldError id={`${id}-schema-err`} message={errors.inputSchema} />
          </div>
          <div className="flex flex-wrap items-end gap-4">
            <div className="flex min-w-48 flex-1 flex-col gap-1.5">
              <Label htmlFor={`${id}-tags`}>Tags</Label>
              <Input id={`${id}-tags`} value={f.tags} disabled={disabled} placeholder="orders, reports" aria-describedby={`${id}-tags-hint`} onChange={(e) => set('tags', e.target.value)} />
              <span id={`${id}-tags-hint`} className="text-[12px] text-muted-foreground">
                Comma-separated.
              </span>
            </div>
            <label className="inline-flex items-center gap-2 pb-6 text-[13.5px]">
              <Switch checked={f.write} disabled={disabled} aria-label="Write" onCheckedChange={(v) => set('write', v)} /> Write
            </label>
            <label className="inline-flex items-center gap-2 pb-6 text-[13.5px]">
              <Switch checked={f.pinned} disabled={disabled} aria-label="Pinned" onCheckedChange={(v) => set('pinned', v)} /> Pinned
            </label>
          </div>
          <CallsPicker selected={f.calls} onChange={(v) => set('calls', v)} tools={tools} loading={toolsLoading} exclude={[...composites, f.name.trim()]} disabled={disabled} />
          <div className="flex flex-col gap-1.5">
            <span id={`${id}-script-label`} className="text-sm leading-none font-medium">
              Script (Python)
            </span>
            <span id={`${id}-script-hint`} className="text-[12px] text-muted-foreground">
              The input arguments are plain variables; call tools as <code>&lt;namespace&gt;.&lt;tool&gt;(...)</code> (the namespace is the server slug); the shared code (lib) runs first. Helpers: <code>ops.to_local</code>, <code>ops.from_local</code>, <code>ops.now_in</code>.
            </span>
            <Suspense fallback={<Skeleton className="h-44" />}>
              <PythonEditor value={f.script} onChange={(v) => set('script', v)} label="Script (Python)" readOnly={disabled} placeholder={SCRIPT_PLACEHOLDER} describedBy={errors.script ? `${id}-script-err` : `${id}-script-hint`} invalid={!!errors.script} />
            </Suspense>
            <FieldError id={`${id}-script-err`} message={errors.script} />
          </div>
          <SaveError error={error} />
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <GatedButton cap="overlays:write" demoOp="overlays.updateDraft" type="submit" form={`${id}-form`} disabled={pending}>
            {adding ? 'Add composite' : 'Save composite'}
          </GatedButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ calls picker */

/**
 * The server's tools a composite script calls, hidden ones included (marked "hidden": only this composite's script
 * can call them). Composites are not offered. A listed name the current build does not know stays selectable.
 */
function CallsPicker({ selected, onChange, tools, loading, exclude, disabled }: { selected: string[]; onChange: (v: string[]) => void; tools: ToolRow[] | undefined; loading: boolean; exclude: string[]; disabled: boolean }) {
  const [q, setQ] = useState('');
  const id = useId();
  const offered = (tools ?? []).filter((t) => t.kind !== 'composite' && !exclude.includes(t.name));
  const unknown = selected.filter((n) => !offered.some((t) => t.name === n));
  const needle = q.trim().toLowerCase();
  const shown = offered.filter((t) => !needle || t.name.includes(needle) || t.title.toLowerCase().includes(needle));
  const toggle = (name: string, on: boolean) => onChange(on ? [...selected, name] : selected.filter((n) => n !== name));
  return (
    <fieldset className="flex flex-col gap-1.5" aria-describedby={`${id}-hint`}>
      <legend className="text-sm leading-none font-medium">Calls</legend>
      <span id={`${id}-hint`} className="text-[12px] text-muted-foreground">
        Tools the script calls ({selected.length} selected). Optional for visible tools; required for hidden ones.
      </span>
      <Input aria-label="Filter tools" value={q} placeholder="Filter tools" className="h-8" onChange={(e) => setQ(e.target.value)} />
      {loading ? <Skeleton className="h-24" /> : null}
      <ul aria-label="Tools the script calls" className="flex max-h-56 flex-col overflow-auto rounded-lg border p-1">
        {unknown.map((n) => (
          <li key={n}>
            <label className="flex items-center gap-2 rounded px-1.5 py-1 text-[13px] hover:bg-muted">
              <Checkbox checked disabled={disabled} aria-label={n} onCheckedChange={(v) => toggle(n, !!v)} />
              <span className="font-mono">{n}</span>
              <Pill tone="warn">not in the current build</Pill>
            </label>
          </li>
        ))}
        {shown.map((t) => (
          <li key={t.id}>
            <label className="flex items-center gap-2 rounded px-1.5 py-1 text-[13px] hover:bg-muted">
              <Checkbox checked={selected.includes(t.name)} disabled={disabled} aria-label={t.name} onCheckedChange={(v) => toggle(t.name, !!v)} />
              <span className="font-mono">{t.name}</span>
              {t.hidden ? <Pill tone="muted">hidden</Pill> : null}
              {t.write ? <Pill tone="warn">write</Pill> : null}
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{t.summary}</span>
            </label>
          </li>
        ))}
        {!loading && !shown.length && !unknown.length ? <li className="px-1.5 py-1 text-[13px] text-muted-foreground">No tools match.</li> : null}
      </ul>
    </fieldset>
  );
}
