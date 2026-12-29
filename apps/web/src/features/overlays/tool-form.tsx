import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRightIcon, PlusIcon, RotateCcwIcon, TriangleAlertIcon, XIcon } from 'lucide-react';
import type { Diagnostic, OverlayPatchOp, OverlayToolEntry, OverlayToolField, ToolDetail } from '@/contract';
import { Pill } from '@/components/status/status';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toolQuery, type PatchInput } from '@/features/tools/queries';
import { useDebouncedSave, useServerState } from '@/hooks/use-debounced-save';
import { cn } from '@/lib/utils';
import { RISK_FIELDS, RISK_LABEL, argRows, couplingNote, effectiveRisk, hideBlockedReason, includesField, nextRisk, parseDefault, pruneArgs, pruneResponse, responseDiagnostics, responseFieldsOf, responsePathProblem, riskState, withKey, type ArgRow, type OverlayResponseValue, type RiskField, type TriState } from './form-model';

type Send = (ops: OverlayPatchOp[]) => void;
interface SectionProps {
  tool: ToolDetail;
  entry: OverlayToolEntry;
  send: Send;
  disabled: boolean;
}

const setOp = (tool: ToolDetail, field: OverlayToolField, value: unknown): OverlayPatchOp => ({ op: 'set', selector: tool.key, field, value });
const unsetOp = (tool: ToolDetail, field: OverlayToolField): OverlayPatchOp => ({ op: 'unset', selector: tool.key, field });

/** A dot that says "the overlay overrides this field", and the reset-to-spec button (an `unset` op). */
export function OverrideMark({ changed, label, onReset, disabled }: { changed: boolean; label: string; onReset: () => void; disabled: boolean }) {
  if (!changed) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <span title="Changed by the overlay" className="size-1.5 rounded-full bg-primary" />
      <span className="sr-only">Changed by the overlay</span>
      <button type="button" disabled={disabled} aria-label={`Reset ${label} to the spec`} onClick={onReset} className="inline-flex items-center gap-0.5 text-[12px] text-muted-foreground hover:text-foreground disabled:opacity-50">
        <RotateCcwIcon aria-hidden="true" className="size-3" /> spec
      </button>
    </span>
  );
}

function Section({ id, title, children, hint }: { id: string; title: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2.5 rounded-xl border bg-card p-4">
      <div className="flex flex-col gap-0.5">
        <h2 id={id} className="text-base font-semibold">
          {title}
        </h2>
        {hint ? <span className="text-[12.5px] text-muted-foreground">{hint}</span> : null}
      </div>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ title, deprecated */

export function TitleField({ tool, entry, send, disabled }: SectionProps) {
  const server = entry.title ?? '';
  const [title, setTitle] = useServerState(server);
  useDebouncedSave(title, server, 600, (v) => send([v ? setOp(tool, 'title', v) : unsetOp(tool, 'title')]));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Label htmlFor="ov-title" className="flex-1">
          Title
        </Label>
        <OverrideMark changed={entry.title !== undefined} label="title" disabled={disabled} onReset={() => { setTitle(''); send([unsetOp(tool, 'title')]); }} />
      </div>
      <Input id="ov-title" value={title} maxLength={200} disabled={disabled} placeholder={tool.title || 'No title in the spec'} onChange={(e) => setTitle(e.target.value)} />
    </div>
  );
}

export function DeprecatedField({ tool, entry, send, disabled }: SectionProps) {
  const on = entry.deprecated ?? tool.deprecated;
  return (
    <label className="inline-flex items-center gap-2 text-[13.5px]">
      <Switch checked={on} disabled={disabled} onCheckedChange={(v) => send([setOp(tool, 'deprecated', v)])} /> Deprecated
      <OverrideMark changed={entry.deprecated !== undefined} label="deprecated" disabled={disabled} onReset={() => send([unsetOp(tool, 'deprecated')])} />
    </label>
  );
}

/* ------------------------------------------------------------------ risk */

/**
 * The spec's value of a flag, when it is known: the tool's built risk where the overlay overrides neither the flag
 * nor its coupled partner (read-only / write); null when the build already carries an override.
 */
function specValue(tool: ToolDetail, entry: OverlayToolEntry, f: RiskField): boolean | null {
  const r = entry.risk ?? {};
  const touched = r[f] !== undefined || (f === 'write' && r.readOnly !== undefined) || (f === 'readOnly' && r.write !== undefined);
  return touched ? null : tool.risk[f];
}

export function RiskEditor({ tool, entry, send, disabled }: SectionProps) {
  const risk = entry.risk;
  const eff = effectiveRisk(risk, tool.risk);
  const set = (f: RiskField, s: TriState) => {
    const next = nextRisk(risk, f, s);
    send([next ? setOp(tool, 'risk', next) : unsetOp(tool, 'risk')]);
  };
  return (
    <Section id="risk-title" title="Risk" hint="What agents and policies are told about this tool. Policies, write confirmation and dry runs follow these flags.">
      <div className="flex flex-col gap-2" role="group" aria-label="Risk flags">
        {RISK_FIELDS.map((f) => {
          const st = riskState(risk, f);
          const note = couplingNote(risk, f);
          return (
            <div key={f} className="flex flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2 text-[13.5px]">
                <span className="w-28 font-medium">{RISK_LABEL[f]}</span>
                <div role="radiogroup" aria-label={RISK_LABEL[f]} className="inline-flex rounded-lg border p-0.5">
                  {(['spec', 'on', 'off'] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      role="radio"
                      aria-checked={st === s}
                      disabled={disabled}
                      onClick={() => set(f, s)}
                      className={cn('rounded-md px-2 py-0.5 text-[12.5px] disabled:opacity-50', st === s ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted')}
                    >
                      {s === 'spec' ? (specValue(tool, entry, f) === null ? 'Spec' : `Spec (${specValue(tool, entry, f) ? 'on' : 'off'})`) : s === 'on' ? 'On' : 'Off'}
                    </button>
                  ))}
                </div>
                <span className="text-[12.5px] text-muted-foreground">agents see: {eff[f] ? 'on' : 'off'}</span>
              </div>
              {note ? <span className="ml-30 text-[12.5px] text-muted-foreground">{note}</span> : null}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------------ arguments */

export function ArgsEditor({ tool, entry, send, disabled }: SectionProps) {
  const args = entry.args ?? {};
  const rows = argRows(tool, args);
  const save = (next: OverlayToolEntry['args']) => {
    const p = pruneArgs(next);
    send([p ? setOp(tool, 'args', p) : unsetOp(tool, 'args')]);
  };
  return (
    <Section id="args-title" title="Arguments" hint="As the spec names them. Hidden arguments are sent with their default.">
      {rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]" aria-label="Arguments">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th scope="col" className="py-1 pr-2 font-medium">Argument</th>
                <th scope="col" className="px-2 py-1 font-medium">Agent name</th>
                <th scope="col" className="px-2 py-1 font-medium">Description</th>
                <th scope="col" className="px-2 py-1 font-medium">Default</th>
                <th scope="col" className="px-2 py-1 font-medium">Enum</th>
                <th scope="col" className="px-2 py-1 font-medium">Required</th>
                <th scope="col" className="px-2 py-1 font-medium">Hidden</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <ArgRowEditor key={r.name} row={r} args={args} save={save} disabled={disabled} />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <span className="text-[13px] text-muted-foreground">This tool takes no arguments.</span>
      )}
      {entry.args ? (
        <div>
          <OverrideMark changed label="arguments" disabled={disabled} onReset={() => send([unsetOp(tool, 'args')])} />
        </div>
      ) : null}
    </Section>
  );
}

function ArgRowEditor({ row, args, save, disabled }: { row: ArgRow; args: NonNullable<OverlayToolEntry['args']>; save: (a: OverlayToolEntry['args']) => void; disabled: boolean }) {
  const n = row.name;
  const serverRename = args.rename?.[n] ?? '';
  const serverDescribe = args.describe?.[n] ?? '';
  const serverDefault = args.defaults && n in args.defaults ? (row.type === 'string' && typeof args.defaults[n] === 'string' ? String(args.defaults[n]) : JSON.stringify(args.defaults[n])) : '';
  const [rename, setRename] = useServerState(serverRename);
  const [describe, setDescribe] = useServerState(serverDescribe);
  const [def, setDef] = useServerState(serverDefault);
  const [defError, setDefError] = useState<string | null>(null);
  const [enumText, setEnumText] = useState('');
  useDebouncedSave(rename, serverRename, 600, (v) => save({ ...args, rename: withKey(args.rename, n, v && v !== n ? v : undefined) }));
  useDebouncedSave(describe, serverDescribe, 600, (v) => save({ ...args, describe: withKey(args.describe, n, v || undefined) }));
  useDebouncedSave(def, serverDefault, 600, (v) => {
    if (!v) {
      setDefError(null);
      return save({ ...args, defaults: withKey(args.defaults, n, undefined) });
    }
    const p = parseDefault(v, row.type);
    setDefError(p.ok ? null : p.error);
    if (p.ok) save({ ...args, defaults: withKey(args.defaults, n, p.value) });
  });
  const blocked = hideBlockedReason(row);
  const enumValues = args.enum?.[n] ?? null;
  const shownEnum = enumValues ?? row.enum ?? [];
  const specRequired = row.required && !(args.required ?? []).includes(n);
  return (
    <tr className="border-t align-top">
      <td className="py-1.5 pr-2 font-mono">
        {n}
        <span className="block font-sans text-[11.5px] text-muted-foreground">{row.type}</span>
      </td>
      <td className="px-2 py-1.5">
        <Input aria-label={`Agent name of ${n}`} value={rename} disabled={disabled} placeholder={n} onChange={(e) => setRename(e.target.value)} className="h-7 w-32 font-mono text-[12.5px]" />
      </td>
      <td className="px-2 py-1.5">
        <Input aria-label={`Description of ${n}`} value={describe} disabled={disabled} placeholder={row.description || 'No description'} onChange={(e) => setDescribe(e.target.value)} className="h-7 min-w-40 text-[12.5px]" />
      </td>
      <td className="px-2 py-1.5">
        <Input aria-label={`Default of ${n}`} value={def} disabled={disabled} placeholder={row.default !== undefined && !(args.defaults && n in args.defaults) ? JSON.stringify(row.default) : row.type === 'string' ? 'text' : 'JSON'} onChange={(e) => setDef(e.target.value)} aria-invalid={defError ? true : undefined} className="h-7 w-24 font-mono text-[12.5px]" />
        {defError ? <span role="alert" className="block text-[11.5px] text-destructive">{defError}</span> : null}
      </td>
      <td className="px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {shownEnum.map((v, i) => (
            <span key={i} className="inline-flex items-center gap-0.5 rounded-full border px-1.5 font-mono text-[11.5px]">
              {String(v)}
              {enumValues ? (
                <button type="button" disabled={disabled} aria-label={`Remove ${String(v)} from ${n}`} onClick={() => { const rest = enumValues.filter((_, j) => j !== i); save({ ...args, enum: withKey(args.enum, n, rest.length ? rest : undefined) }); }}>
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              ) : null}
            </span>
          ))}
          <Input
            aria-label={`Add an allowed value to ${n}`}
            value={enumText}
            disabled={disabled}
            placeholder="+ value"
            onChange={(e) => setEnumText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !enumText.trim()) return;
              e.preventDefault();
              const p = row.type === 'string' ? { ok: true as const, value: enumText.trim() } : parseDefault(enumText.trim(), row.type);
              if (!p.ok) return;
              save({ ...args, enum: withKey(args.enum, n, [...(enumValues ?? row.enum ?? []), p.value] as never) });
              setEnumText('');
            }}
            className="h-6 w-20 text-[12px]"
          />
        </div>
      </td>
      <td className="px-2 py-1.5">
        <Checkbox
          checked={row.required}
          disabled={disabled || specRequired}
          aria-label={`${n} required`}
          onCheckedChange={(v) => save({ ...args, required: v ? [...new Set([...(args.required ?? []), n])] : (args.required ?? []).filter((x) => x !== n) })}
        />
      </td>
      <td className="px-2 py-1.5">
        <span title={!row.hidden && blocked ? blocked : undefined} className="inline-flex">
          <Checkbox
            checked={row.hidden}
            disabled={disabled || (!row.hidden && !!blocked)}
            aria-label={`Hide ${n}`}
            aria-describedby={!row.hidden && blocked ? `hide-why-${n}` : undefined}
            onCheckedChange={(v) => save({ ...args, hide: v ? [...new Set([...(args.hide ?? []), n])] : (args.hide ?? []).filter((x) => x !== n) })}
          />
        </span>
        {!row.hidden && blocked ? (
          <span id={`hide-why-${n}`} className="sr-only">
            {blocked}
          </span>
        ) : null}
      </td>
    </tr>
  );
}

/* ------------------------------------------------------------------ tags */

export function TagsEditor({ tool, entry, send, disabled }: SectionProps) {
  const added = entry.tags ?? [];
  const spec = tool.tags.filter((t) => !added.includes(t));
  const [text, setText] = useState('');
  const save = (next: string[]) => send([next.length ? setOp(tool, 'tags', next) : unsetOp(tool, 'tags')]);
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-medium">Tags</span>
      <div className="flex flex-wrap items-center gap-1.5" aria-label="Tags">
        {spec.map((t) => (
          <Pill key={t} tone="muted" title="From the spec (an overlay can add tags, not remove them)">
            {t}
          </Pill>
        ))}
        {added.map((t) => (
          <Pill key={t} tone="brand">
            {t}
            <button type="button" disabled={disabled} aria-label={`Remove tag ${t}`} onClick={() => save(added.filter((x) => x !== t))}>
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          </Pill>
        ))}
        <Input
          aria-label="Add a tag"
          value={text}
          disabled={disabled}
          placeholder="+ tag"
          maxLength={64}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !text.trim()) return;
            e.preventDefault();
            save([...new Set([...added, text.trim()])]);
            setText('');
          }}
          className="h-7 w-28 text-[12.5px]"
        />
      </div>
      <span className="text-[12.5px] text-muted-foreground">Spec tags are read-only; the overlay adds tags.</span>
    </div>
  );
}

/* ------------------------------------------------------------------ response */

/**
 * The overlay's `response` (what agents receive) and, on GraphQL tools, the selection: field quick picks, include /
 * exclude / redact path lists, strict, flatten, item and byte caps. Every change sends the whole `response` value
 * (a `set`; an empty one is an `unset`). `diagnostics`: the draft's validation, for the path warnings.
 */
export function ResponseEditor({ tool, entry, send, edit, disabled, diagnostics = [], inherited = [] }: SectionProps & { edit?: (input: PatchInput) => Promise<unknown>; diagnostics?: readonly Diagnostic[]; inherited?: readonly string[] }) {
  const r = useSerializedResponse(tool, entry, send, edit);
  const view = r.view;
  const { list, fields } = responseFieldsOf(tool);
  const include = view.include ?? [];
  const redact = view.redact ?? [];
  const warnings = responseDiagnostics(diagnostics, tool.key);
  const strictLocked = include.length === 0 && !view.strict && inherited.length === 0;
  const strictHelp =
    include.length > 0
      ? 'Agents cannot ask for fields outside include: not with fields, where or scripts, and GraphQL queries stay inside it.'
      : inherited.length
        ? `This entry has no include of its own: strict uses the include of ${inherited.join(', ')} when that rule sets one, and limits nothing otherwise.`
        : view.strict
          ? 'This entry has no include: strict limits nothing until there is one (here or in a broader rule).'
          : 'Add include paths first: strict limits calls to them.';
  return (
    <Section
      id="response-title"
      title="Response"
      hint={`What agents receive. Paths are dot paths${list ? '; on this list a plain key applies to each item (id = [].id)' : ''}. Include keeps only the listed fields, exclude removes fields, redact replaces values.`}
    >
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[13px] font-medium">Fields{list ? ' (per item)' : ''}</span>
        <OverrideMark changed={entry.response !== undefined} label="response" disabled={disabled} onReset={() => r.reset()} />
      </div>
      {fields.length ? (
        <ul className="flex flex-col gap-1 font-mono text-[13px]" aria-label="Response fields">
          {fields.map((f) => {
            const on = include.length === 0 || includesField(include, f.path, list);
            const secret = includesField(redact, f.path, list);
            return (
              <li key={f.path} className="flex items-center gap-2 py-0.5">
                <Checkbox
                  checked={on}
                  disabled={disabled}
                  aria-label={`Keep ${f.path}`}
                  onCheckedChange={(v) =>
                    r.update((cur) => {
                      const inc = cur.include ?? [];
                      const base = inc.length ? inc : fields.map((x) => x.path);
                      return { ...cur, include: v ? (includesField(base, f.path, list) ? base : [...base, f.path]) : base.filter((x) => x !== f.path && x !== `[].${f.path}`) };
                    })
                  }
                />
                <span className="flex-1">{f.path}</span>
                <span className="font-sans text-xs text-muted-foreground">{f.type}</span>
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={secret}
                  aria-label={`Mark ${f.path} secret`}
                  onClick={() =>
                    r.update((cur) => {
                      const red = cur.redact ?? [];
                      return { ...cur, redact: includesField(red, f.path, list) ? red.filter((x) => x !== f.path && x !== `[].${f.path}`) : [...red, f.path] };
                    })
                  }
                  className={cn('rounded-full px-2 py-px font-sans text-[11.5px]', secret ? 'bg-destructive-muted text-destructive' : 'border text-muted-foreground')}
                >
                  secret
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <span className="text-[13px] text-muted-foreground">The spec does not describe the response fields; add paths below.</span>
      )}
      <PathList id="resp-include" label="Include" hint="Only these fields reach the agent (its default view)." paths={include} disabled={disabled} onAdd={(p) => r.update((cur) => ({ ...cur, include: [...new Set([...(cur.include ?? []), p])] }))} onRemove={(p) => r.update((cur) => ({ ...cur, include: (cur.include ?? []).filter((x) => x !== p) }))} />
      <div className="flex flex-col gap-0.5">
        <label className="inline-flex items-center gap-2 text-[13.5px]">
          <Switch checked={!!view.strict} disabled={disabled || strictLocked} aria-describedby="resp-strict-help" onCheckedChange={(v) => r.update((cur) => ({ ...cur, strict: v }))} /> Strict: include is the most a call returns
        </label>
        <span id="resp-strict-help" className="text-[12.5px] text-muted-foreground">
          {strictHelp}
        </span>
      </div>
      <PathList id="resp-exclude" label="Exclude" hint="Removed from every response, also when an agent asks for them." paths={view.exclude ?? []} disabled={disabled} onAdd={(p) => r.update((cur) => ({ ...cur, exclude: [...new Set([...(cur.exclude ?? []), p])] }))} onRemove={(p) => r.update((cur) => ({ ...cur, exclude: (cur.exclude ?? []).filter((x) => x !== p) }))} />
      <PathList id="resp-redact" label="Redact" hint="Values replaced with a redaction marker (also when flatten moves them)." paths={redact} disabled={disabled} onAdd={(p) => r.update((cur) => ({ ...cur, redact: [...new Set([...(cur.redact ?? []), p])] }))} onRemove={(p) => r.update((cur) => ({ ...cur, redact: (cur.redact ?? []).filter((x) => x !== p) }))} />
      <FlattenEditor
        flatten={view.flatten ?? {}}
        disabled={disabled}
        onAdd={(path, name) => r.update((cur) => ({ ...cur, flatten: { ...(cur.flatten ?? {}), [path]: name } }))}
        onRemove={(path) => r.update((cur) => ({ ...cur, flatten: Object.fromEntries(Object.entries(cur.flatten ?? {}).filter(([k]) => k !== path)) }))}
      />
      <LimitsEditor r={view} list={list} disabled={disabled} update={r.update} />
      {tool.binding.type === 'graphql' ? <GraphqlSelectionField tool={tool} entry={entry} send={send} disabled={disabled} /> : null}
      {warnings.length ? (
        <ul aria-label="Response warnings" className="flex flex-col gap-1">
          {warnings.map((d, i) => (
            <li key={i} className="flex items-start gap-1.5 rounded-lg border border-warning/40 bg-warning-muted px-2.5 py-1.5 text-[12.5px]">
              <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>{d.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

type ResponseUpdate = (fn: (cur: OverlayResponseValue) => OverlayResponseValue) => void;

/**
 * Edits of the whole `response` field, one at a time: each edit is a change (`fn`) applied to the value the previous
 * edit saved, not to the props at click time, so quick edits (two redacts, a debounced cap) don't overwrite each
 * other. After a draft conflict the change is applied again to the draft as it is now. The view shows the edits at
 * once and follows the server again when nothing is pending.
 */
function useSerializedResponse(tool: ToolDetail, entry: OverlayToolEntry, send: Send, edit?: (input: PatchInput) => Promise<unknown>): { view: OverlayResponseValue; update: ResponseUpdate; reset: () => void } {
  const server: OverlayResponseValue = entry.response ?? {};
  const serverKey = JSON.stringify(server);
  const qc = useQueryClient();
  const [view, setView] = useState(server);
  const confirmed = useRef(server);
  const pending = useRef(0);
  const chain = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (pending.current) return;
    confirmed.current = JSON.parse(serverKey) as OverlayResponseValue;
    setView(confirmed.current);
  }, [serverKey]);
  const opFor = (next: OverlayResponseValue): OverlayPatchOp => {
    const p = pruneResponse(next);
    return p ? setOp(tool, 'response', p) : unsetOp(tool, 'response');
  };
  const run = (fn: (cur: OverlayResponseValue) => OverlayResponseValue) => async () => {
    let next = fn(confirmed.current);
    if (!edit) {
      send([opFor(next)]);
      confirmed.current = next;
      return;
    }
    await edit(async (fresh) => {
      if (fresh) {
        const t = await qc.fetchQuery({ ...toolQuery(tool.id), staleTime: 0 });
        next = fn(t.overlayEntry?.response ?? {});
      }
      return [opFor(next)];
    });
    confirmed.current = next;
  };
  const enqueue = (job: () => Promise<void>) => {
    pending.current++;
    chain.current = chain.current
      .then(job)
      .catch(() => undefined)
      .finally(() => {
        pending.current--;
        if (!pending.current) setView(confirmed.current);
      });
  };
  return {
    view,
    update: (fn) => {
      setView((v) => fn(v));
      enqueue(run(fn));
    },
    reset: () => {
      setView({});
      enqueue(async () => {
        if (edit) await edit([unsetOp(tool, 'response')]);
        else send([unsetOp(tool, 'response')]);
        confirmed.current = {};
      });
    },
  };
}

/** An editable list of response paths: chips with remove buttons and an input that adds on Enter. */
function PathList({ id, label, hint, paths, disabled, onAdd, onRemove }: { id: string; label: string; hint: string; paths: string[]; disabled: boolean; onAdd: (p: string) => void; onRemove: (p: string) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const p = text.trim();
    const problem = responsePathProblem(p);
    setError(problem);
    if (problem) return;
    onAdd(p);
    setText('');
  };
  return (
    <div className="flex flex-col gap-1">
      <span id={`${id}-label`} className="text-[13px] font-medium">
        {label}
      </span>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-labelledby={`${id}-label`}>
        {paths.map((p) => (
          <Pill key={p} tone="brand">
            <span className="font-mono">{p}</span>
            <button type="button" disabled={disabled} aria-label={`Remove ${p} from ${label.toLowerCase()}`} onClick={() => onRemove(p)}>
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          </Pill>
        ))}
        <Input
          aria-label={`Add a path to ${label.toLowerCase()}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-help`}
          value={text}
          disabled={disabled}
          placeholder="+ path"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !text.trim()) return;
            e.preventDefault();
            add();
          }}
          className="h-7 w-40 font-mono text-[12.5px]"
        />
      </div>
      <span id={`${id}-help`} role={error ? 'alert' : undefined} className={cn('text-[12px]', error ? 'text-destructive' : 'text-muted-foreground')}>
        {error ?? hint}
      </span>
    </div>
  );
}

/** `flatten`: a nested value moved up under a new name (`user.login` → `author`). */
function FlattenEditor({ flatten, disabled, onAdd, onRemove }: { flatten: Record<string, string>; disabled: boolean; onAdd: (path: string, name: string) => void; onRemove: (path: string) => void }) {
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const problem = responsePathProblem(path) ?? (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim()) ? null : 'Name the new field (letters, digits, _)');
    setError(problem);
    if (problem) return;
    onAdd(path.trim(), name.trim());
    setPath('');
    setName('');
  };
  return (
    <div className="flex flex-col gap-1">
      <span id="resp-flatten-label" className="text-[13px] font-medium">
        Flatten
      </span>
      <ul aria-labelledby="resp-flatten-label" className="flex flex-col gap-1">
        {Object.entries(flatten).map(([p, n]) => (
          <li key={p} className="flex items-center gap-1.5 font-mono text-[12.5px]">
            <span>{p}</span>
            <span aria-hidden="true" className="text-muted-foreground">→</span>
            <span className="sr-only">becomes</span>
            <span>{n}</span>
            <button type="button" disabled={disabled} aria-label={`Remove flatten ${p}`} onClick={() => onRemove(p)} className="text-muted-foreground hover:text-destructive disabled:opacity-50">
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-1.5">
        <Input aria-label="Flatten path" value={path} disabled={disabled} placeholder="user.login" onChange={(e) => setPath(e.target.value)} className="h-7 w-36 font-mono text-[12.5px]" />
        <span aria-hidden="true" className="text-muted-foreground">→</span>
        <Input aria-label="Flatten to field" value={name} disabled={disabled} placeholder="author" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} className="h-7 w-28 font-mono text-[12.5px]" />
        <button type="button" disabled={disabled || !path.trim()} onClick={add} className="inline-flex h-7 items-center gap-1 rounded-lg border border-dashed border-brand-border px-2 text-[12.5px] text-primary disabled:opacity-50">
          <PlusIcon aria-hidden="true" className="size-3.5" /> Add
        </button>
      </div>
      <span role={error ? 'alert' : undefined} className={cn('text-[12px]', error ? 'text-destructive' : 'text-muted-foreground')}>
        {error ?? 'Moves a nested value up under a new name and drops the original.'}
      </span>
    </div>
  );
}

function LimitsEditor({ r, list, disabled, update }: { r: OverlayResponseValue; list: boolean; disabled: boolean; update: ResponseUpdate }) {
  const items = r.maxItems ? String(r.maxItems) : '';
  const bytes = r.maxBytes ? String(r.maxBytes) : '';
  const [maxItems, setMaxItems] = useServerState(items);
  const [maxBytes, setMaxBytes] = useServerState(bytes);
  useDebouncedSave(maxItems, items, 600, (v) => {
    const n = Number(v);
    if (!v) update((cur) => ({ ...cur, maxItems: undefined }));
    else if (Number.isInteger(n) && n >= 1 && n <= 10_000) update((cur) => ({ ...cur, maxItems: n }));
  });
  useDebouncedSave(maxBytes, bytes, 600, (v) => {
    const n = Number(v);
    if (!v) update((cur) => ({ ...cur, maxBytes: undefined }));
    else if (Number.isInteger(n) && n >= 256 && n <= 16 * 1024 * 1024) update((cur) => ({ ...cur, maxBytes: n }));
  });
  const bytesBad = maxBytes !== '' && (Number(maxBytes) < 256 || Number(maxBytes) > 16 * 1024 * 1024);
  return (
    <div className="flex flex-col gap-1 border-t pt-2.5">
      <div className="flex flex-wrap items-center gap-4 text-[13.5px]">
        {list ? (
          <label className="inline-flex items-center gap-2">
            Max list items
            <Input aria-label="Max list items" inputMode="numeric" value={maxItems} disabled={disabled} onChange={(e) => setMaxItems(e.target.value.replace(/\D/g, ''))} className="h-7 w-16" placeholder="none" />
          </label>
        ) : null}
        <label className="inline-flex items-center gap-2">
          Max bytes
          <Input aria-label="Max response bytes" inputMode="numeric" value={maxBytes} disabled={disabled} aria-invalid={bytesBad ? true : undefined} onChange={(e) => setMaxBytes(e.target.value.replace(/\D/g, ''))} className="h-7 w-24" placeholder="default" />
        </label>
      </div>
      <span role={bytesBad ? 'alert' : undefined} className={cn('text-[12.5px]', bytesBad ? 'text-destructive' : 'text-muted-foreground')}>
        {bytesBad ? 'Max bytes is between 256 and 16777216.' : `${list ? 'Items beyond the cap go behind a page handle (read_result). ' : ''}Larger responses are cut to the byte cap; the rest stays readable with read_result.`}
      </span>
    </div>
  );
}

/** GraphQL tools: the selection set the tool sends (`graphql.selection`), replacing the compiler's default. */
function GraphqlSelectionField({ tool, entry, send, disabled }: SectionProps) {
  const server = entry.graphql?.selection ?? '';
  const [selection, setSelection] = useServerState(server);
  useDebouncedSave(selection, server, 800, (v) => send([v.trim() ? setOp(tool, 'graphql', { selection: v }) : unsetOp(tool, 'graphql')]));
  return (
    <div className="flex flex-col gap-1 border-t pt-2.5">
      <div className="flex items-center gap-2">
        <Label htmlFor="ov-gql-selection" className="flex-1">
          GraphQL selection
        </Label>
        <OverrideMark changed={entry.graphql !== undefined} label="GraphQL selection" disabled={disabled} onReset={() => { setSelection(''); send([unsetOp(tool, 'graphql')]); }} />
      </div>
      <Textarea id="ov-gql-selection" rows={4} value={selection} disabled={disabled} placeholder="{ id name }" onChange={(e) => setSelection(e.target.value)} aria-describedby="ov-gql-selection-help" className="font-mono text-[12.5px]" />
      <span id="ov-gql-selection-help" className="text-[12.5px] text-muted-foreground">
        The fields the query selects by default. Calls with fields still ask for just those, never for excluded or redacted paths.
      </span>
    </div>
  );
}

/* ------------------------------------------------------------------ advanced */

export function AdvancedEditor({ tool, entry, send, disabled }: SectionProps) {
  const [open, setOpen] = useState(false);
  const rb = entry.readBack;
  const server = typeof rb === 'string' ? rb : (rb?.tool ?? '');
  const [readBack, setReadBack] = useServerState(server);
  useDebouncedSave(readBack, server, 600, (v) => send([v ? setOp(tool, 'readBack', v) : unsetOp(tool, 'readBack')]));
  return (
    <div className="flex flex-col gap-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="inline-flex items-center gap-1 self-start text-[13.5px] font-medium">
        <ChevronRightIcon aria-hidden="true" className={cn('size-4 transition-transform', open && 'rotate-90')} /> Advanced
      </button>
      {open ? (
        <div className="flex flex-col gap-2 pl-5">
          {tool.write ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ov-readback">Read-back tool</Label>
              <Input id="ov-readback" value={readBack} disabled={disabled} placeholder="e.g. get_order" onChange={(e) => setReadBack(e.target.value)} className="font-mono" />
              <span className="text-[12.5px] text-muted-foreground">The read tool that names this write's target: dry-run plans and confirmations show it, and a write answers before and after.</span>
            </div>
          ) : null}
          <span className="text-[12.5px] text-muted-foreground">Idempotency header and mock order: edit them in the YAML editor. Response limits and the GraphQL selection are in the Response section.</span>
        </div>
      ) : null}
    </div>
  );
}
