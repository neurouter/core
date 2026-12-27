import { useState, type ReactNode } from 'react';
import { ChevronRightIcon, RotateCcwIcon, XIcon } from 'lucide-react';
import type { OverlayPatchOp, OverlayToolEntry, OverlayToolField, ToolDetail } from '@/contract';
import { Pill } from '@/components/status/status';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useDebouncedSave, useServerState } from '@/hooks/use-debounced-save';
import { cn } from '@/lib/utils';
import { RISK_FIELDS, RISK_LABEL, argRows, couplingNote, effectiveRisk, hideBlockedReason, nextRisk, parseDefault, pruneArgs, riskState, withKey, type ArgRow, type RiskField, type TriState } from './form-model';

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
          <span className="text-[12.5px] text-muted-foreground">Idempotency header, GraphQL selection and mock order: edit them in the YAML editor.</span>
        </div>
      ) : null}
    </div>
  );
}
