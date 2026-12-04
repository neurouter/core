import { useId } from 'react';
import { KeyRoundIcon, PlusIcon, XIcon } from 'lucide-react';
import { CREDENTIAL_HEADER_RE, STATIC_HEADER_SECRET_RE, looksLikeSecretValue, staticHeaderProblem } from '@/contract';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/**
 * One row of the static headers editor (P1-16). `storedRef`: the header already sends a stored secret (`secret:NAME`);
 * its value is never shown, only replaced.
 */
export interface HeaderRow {
  key: string;
  name: string;
  value: string;
  /** Store the value as an encrypted environment secret (sent as `secret:NAME`). */
  secret: boolean;
  storedRef?: string;
}

let seq = 0;
const rowKey = () => `h${++seq}`;

export function headerRowsFrom(headers: Record<string, string>): HeaderRow[] {
  return Object.entries(headers).map(([name, value]) => (STATIC_HEADER_SECRET_RE.test(value) ? { key: rowKey(), name, value: '', secret: true, storedRef: value } : { key: rowKey(), name, value, secret: false }));
}

/** The secret name a header's value is stored under (per environment): `header_x_api_key`. */
export function headerSecretName(name: string): string {
  return `header_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`.slice(0, 128);
}

/** Why a row must be a secret: a credential-like name, or a value that looks like a key (null: the user decides). */
export function forcedSecretReason(row: Pick<HeaderRow, 'name' | 'value'>): string | null {
  if (row.name && CREDENTIAL_HEADER_RE.test(row.name)) return 'The name looks like a credential, so the value is stored as a secret.';
  if (looksLikeSecretValue(row.value)) return 'The value looks like a key or token, so it is stored as a secret.';
  return null;
}

/** What saving the rows sends: the headers (secrets as references), the secret values to store first, and problems by row. */
export function planHeaders(rows: HeaderRow[]): { headers: Record<string, string>; secrets: Array<{ name: string; value: string }>; problems: Map<string, string> } {
  const headers: Record<string, string> = {};
  const secrets: Array<{ name: string; value: string }> = [];
  const problems = new Map<string, string>();
  const seen = new Set<string>();
  for (const r of rows) {
    const name = r.name.trim();
    if (!name && !r.value && !r.storedRef) continue;
    if (!name) {
      problems.set(r.key, 'Enter the header name.');
      continue;
    }
    if (seen.has(name.toLowerCase())) {
      problems.set(r.key, `${name} is listed twice.`);
      continue;
    }
    seen.add(name.toLowerCase());
    const secret = r.secret || !!forcedSecretReason(r);
    let value: string;
    let store: { name: string; value: string } | null = null;
    if (r.storedRef && !r.value) value = r.storedRef;
    else if (secret) {
      if (!r.value) {
        problems.set(r.key, 'Enter the value to store.');
        continue;
      }
      value = `secret:${headerSecretName(name)}`;
      store = { name: headerSecretName(name), value: r.value };
    } else value = r.value;
    const problem = staticHeaderProblem(name, value);
    if (problem) {
      problems.set(r.key, problem.charAt(0).toUpperCase() + problem.slice(1) + '.');
      continue;
    }
    headers[name] = value;
    if (store) secrets.push(store);
  }
  return { headers, secrets, problems };
}

/**
 * Static headers editor (P1-16): sent with every upstream call of the environment (an API's required
 * `User-Agent`-style header, an API version). Credentials belong under Authentication; values that look secret
 * are stored as write-only environment secrets, as the Authentication secrets are.
 */
export function StaticHeadersEditor({ rows, onChange, locked, problems }: { rows: HeaderRow[]; onChange: (rows: HeaderRow[]) => void; locked?: boolean; problems?: Map<string, string> }) {
  const id = useId();
  const set = (key: string, patch: Partial<HeaderRow>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  return (
    <fieldset className="flex flex-col gap-2" disabled={locked}>
      <legend className="mb-1 text-sm font-medium">Static headers</legend>
      <p className="text-[12.5px] text-muted-foreground">
        Sent with every call to the API, for example a required <code>User-Agent</code>-style header or an API version. The credential goes under
        Authentication: <code>Authorization</code> and <code>Cookie</code> cannot be set here.
      </p>
      {rows.length ? (
        <ul aria-label="Static headers" className="flex flex-col gap-2">
          {rows.map((r, i) => {
            const forced = forcedSecretReason(r);
            const secret = r.secret || !!forced;
            const problem = problems?.get(r.key) ?? null;
            const errId = `${id}-err-${r.key}`;
            return (
              <li key={r.key} className="flex flex-col gap-1">
                <div className="flex items-start gap-2">
                  <Input aria-label={`Header ${i + 1} name`} value={r.name} placeholder="Header-Name" className="w-[42%] font-mono" onChange={(e) => set(r.key, { name: e.target.value.trim() })} aria-invalid={problem ? true : undefined} aria-describedby={problem ? errId : undefined} />
                  {r.storedRef && !r.value ? (
                    <span className="flex h-8 flex-1 items-center gap-1.5 rounded-lg border border-dashed px-2.5 text-[13px] text-muted-foreground">
                      <KeyRoundIcon aria-hidden="true" className="size-3.5" />
                      Stored secret
                      <span className="truncate font-mono text-xs">{r.storedRef}</span>
                    </span>
                  ) : (
                    <Input aria-label={`Header ${i + 1} value`} type={secret ? 'password' : 'text'} autoComplete="off" value={r.value} placeholder={r.storedRef ? 'New value (replaces the stored secret)' : 'value'} className="flex-1 font-mono" onChange={(e) => set(r.key, { value: e.target.value })} aria-invalid={problem ? true : undefined} />
                  )}
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove header ${r.name || i + 1}`} onClick={() => onChange(rows.filter((x) => x.key !== r.key))}>
                    <XIcon />
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-0.5 text-[12.5px] text-muted-foreground">
                  {r.storedRef && !r.value ? (
                    <button type="button" className="text-primary hover:underline" onClick={() => set(r.key, { value: '', storedRef: undefined, secret: true })}>
                      Replace the value
                    </button>
                  ) : (
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" className="accent-[var(--primary)]" checked={secret} disabled={!!forced || locked} onChange={(e) => set(r.key, { secret: e.target.checked })} />
                      Store as a secret (write-only, never shown again)
                    </label>
                  )}
                  {forced && !(r.storedRef && !r.value) ? <span>{forced}</span> : null}
                </div>
                {problem ? (
                  <p id={errId} role="alert" className="text-[12.5px] text-destructive">
                    {problem}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => onChange([...rows, { key: rowKey(), name: '', value: '', secret: false }])}>
        <PlusIcon /> Add a header
      </Button>
    </fieldset>
  );
}
