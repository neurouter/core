import { useState } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import * as z from 'zod';
import { LoaderCircleIcon, PlusIcon } from 'lucide-react';
import { api, LoginExchangeConfig, type EnvironmentDetail, type LoginExchangeConfigInput, type UpstreamAuthIn, type UpstreamAuthOut, type WriteSwitchMatrix } from '@/contract';
import { GatedButton, WithReason, useGate } from '@/components/app/gated';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { ErrorState } from '@/components/feedback/states';
import { EnvBadge, FileManagedNote, HealthText, Pill } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { customersQuery, environmentsQuery, loginDetectQuery, useCustomerAction, needsProdConfirm, useCreateEnvironment, useDeleteEnvironment, useSetSecret, useSetToolWrite, useSetWrites, useTestEnvironment, useUpdateEnvironment, writeSwitchesQuery } from '@/features/environments/queries';
import { StaticHeadersEditor, headerRowsFrom, planHeaders, type HeaderRow } from '@/features/environments/static-headers';
import { TestResultStatus } from '@/features/environments/test-result';
import { envBadgeKind } from '@/features/servers/env-summary';
import { serverQuery } from '@/features/servers/queries';
import { ApiError, apiFetch } from '@/lib/api-client';
import { formatRelative } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';
import { SetupPageLink } from '@/features/connect/setup-page-link';

const search = z.object({ env: z.string().optional().catch(undefined) });

export const Route = createFileRoute('/_app/servers/$serverId/environments')({
  validateSearch: search,
  component: EnvironmentsPage,
});

/** "API key · env:ACME_DEV_TOKEN", "OAuth passthrough (user token)", … (never a secret value). */
export function credentialLabel(e: Pick<EnvironmentDetail, 'auth' | 'isMock'>): string {
  const a = e.auth;
  if (e.isMock) return 'none (simulated data)';
  switch (a.type) {
    case 'none':
      return 'None';
    case 'header':
      return `API key · ${a.secretRef}`;
    case 'bearer':
      return `Bearer · ${a.secretRef}`;
    case 'query':
      return `Query key · ${a.secretRef}`;
    case 'basic':
      return `Basic · ${a.username} · ${a.secretRef}`;
    case 'oauth_client_credentials':
      return `Service account · ${a.clientSecretRef}`;
    case 'oauth_passthrough':
      return 'OAuth passthrough (user token)';
    case 'login_exchange':
      return 'User sign-in (API login)';
    case 'mcp_oauth':
      return a.mode === 'shared' ? 'MCP OAuth (one shared account)' : 'MCP OAuth (each user signs in)';
  }
}

function EnvironmentsPage() {
  const { serverId } = Route.useParams();
  const { env: open } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const envs = useQuery(environmentsQuery(serverId));
  const [adding, setAdding] = useState(false);
  const addGate = useGate('environments:write');
  if (envs.isError) return <ErrorState error={envs.error} onRetry={() => void envs.refetch()} />;
  const list = envs.data?.items ?? [];
  const selected = list.find((e) => e.slug === open);
  return (
    <div className="flex flex-col gap-5">
      <p className="text-muted-foreground">One server definition, several places to run it. Every agent key is bound to exactly one environment.</p>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {!envs.data ? Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-48 rounded-xl" />) : null}
        {list.map((e) => (
          <button
            key={e.id}
            type="button"
            onClick={() => void navigate({ search: { env: e.slug } })}
            className="flex min-w-0 flex-col gap-2 rounded-xl border bg-card p-4 text-left outline-none hover:border-primary/60 focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`${e.slug} environment: edit`}
          >
            <div className="flex items-center gap-2">
              <EnvBadge slug={e.slug} kind={envBadgeKind(e)} />
              {e.managedBy === 'file' ? <Pill tone="outline">neurouter.yaml</Pill> : null}
              <span className="flex-1" />
              <HealthText status={e.health.status} latencyMs={e.health.latencyMs} />
            </div>
            <span className="text-[12.5px] text-muted-foreground">Base URL</span>
            <span className="font-mono text-xs [overflow-wrap:anywhere]">{e.isMock ? 'built-in · used by evals' : e.baseUrl}</span>
            <span className="text-[12.5px] text-muted-foreground">Credentials</span>
            <span className="font-mono text-xs">{credentialLabel(e)}</span>
            {e.health.status === 'down' && e.health.error ? <span className="text-xs text-destructive">{e.health.error}</span> : null}
            <span className="border-t pt-2 text-[12.5px] text-muted-foreground">
              Checked {formatRelative(e.health.checkedAt)} · overlay {e.build?.overlayRev ? `v${e.build.overlayRev}` : '—'} · code mode {e.codeMode ? 'on' : 'off'}
            </span>
          </button>
        ))}
        {envs.data ? (
          <WithReason reason={addGate.reason}>
            <button type="button" disabled={addGate.disabled} onClick={() => setAdding(true)} className="flex min-h-40 flex-col items-center justify-center gap-1 rounded-xl border border-dashed text-[13.5px] text-primary hover:bg-brand-muted disabled:opacity-50">
              <PlusIcon aria-hidden="true" className="size-4" /> Add environment
            </button>
          </WithReason>
        ) : null}
      </div>
      <WriteSwitches serverId={serverId} envs={list} />
      <EnvironmentSheet serverId={serverId} env={selected ?? null} onClose={() => void navigate({ search: {} })} />
      <AddEnvironmentDialog serverId={serverId} open={adding} onClose={() => setAdding(false)} taken={list.map((e) => e.slug)} />
    </div>
  );
}

/* ================================================================== write switches */

function WriteSwitches({ serverId, envs }: { serverId: string; envs: EnvironmentDetail[] }) {
  const matrix = useQuery(writeSwitchesQuery(serverId));
  const setCell = useSetToolWrite(serverId);
  const setWrites = useSetWrites(serverId);
  const gate = useGate('writes:enable');
  const [confirm, setConfirm] = useState<{ tool: string; env: WriteSwitchMatrix['environments'][number] } | null>(null);
  const flip = (tool: string, env: WriteSwitchMatrix['environments'][number], enabled: boolean) => {
    if (needsProdConfirm(env, enabled)) return setConfirm({ tool, env });
    setCell.mutate({ env, toolName: tool, enabled }, { onError: (e) => notifyError(e, 'Could not change the write switch') });
  };
  const m = matrix.data;
  // nothing to enable on a server without write tools (0.5.0 staging)
  const devLike = m?.tools.length ? m.environments.filter((e) => e.kind !== 'prod' && !envs.find((x) => x.id === e.id)?.isMock) : [];
  return (
    <section aria-labelledby="writes-title" className="overflow-hidden rounded-xl border bg-card">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-4">
        <h2 id="writes-title" className="text-base font-semibold">
          Write switches
        </h2>
        <span className="flex-1 text-[13px] text-muted-foreground">Read-only by default. Prod writes always need confirmation at call time.</span>
        {devLike.map((e) => (
          <GatedButton key={e.id} cap="writes:enable" variant="outline" size="sm" disabled={setWrites.isPending} onClick={() => setWrites.mutate({ id: e.id, enabled: true }, { onSuccess: () => notifySuccess(`All writes on in ${e.slug}`), onError: (err) => notifyError(err) })}>
            Enable all writes in {e.slug}
          </GatedButton>
        ))}
      </div>
      {!m ? (
        <Skeleton className="mx-5 mb-4 h-40" />
      ) : !m.tools.length ? (
        <p className="px-5 pb-4 text-[13.5px] text-muted-foreground">This server has no write tools.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-[13.5px]">
            <caption className="sr-only">Write tools by environment</caption>
            <thead>
              <tr className="bg-muted/50 text-left text-muted-foreground">
                <th scope="col" className="px-5 py-2 font-medium">Write tool</th>
                {m.environments.map((e) => (
                  <th key={e.id} scope="col" className="px-2 py-2 text-center font-medium">
                    {e.slug}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {m.tools.map((t) => (
                <tr key={t.name} className="border-t">
                  <th scope="row" className="px-5 py-2 text-left font-mono text-[13px] font-normal">
                    {t.name} {t.destructive ? <Pill tone="err">destructive</Pill> : null}
                  </th>
                  {m.environments.map((e) => {
                    const mock = envs.find((x) => x.id === e.id)?.isMock;
                    const on = mock ? true : !!t.cells[e.slug];
                    const fileManaged = e.managedBy === 'file';
                    const reason = mock ? 'The mock environment simulates writes' : fileManaged ? 'Defined in neurouter.yaml' : gate.reason;
                    return (
                      <td key={e.id} className="px-2 py-2 text-center">
                        <WithReason reason={reason}>
                          <Switch checked={on} disabled={!!reason || setCell.isPending} aria-label={`${t.name} in ${e.slug}`} onCheckedChange={(v) => flip(t.name, e, v)} />
                        </WithReason>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {confirm ? (
        <ProdWriteConfirmDialog
          tool={confirm.tool}
          env={confirm.env}
          host={envs.find((x) => x.id === confirm.env.id)?.baseUrl ?? ''}
          pending={setCell.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={(slug) =>
            setCell.mutate(
              { env: confirm.env, toolName: confirm.tool, enabled: true, confirmSlug: slug },
              {
                onSuccess: () => {
                  notifySuccess(`${confirm.tool} enabled in ${confirm.env.slug}`);
                  setConfirm(null);
                },
                onError: (e) => notifyError(e, 'Could not enable the write'),
              },
            )
          }
        />
      ) : null}
    </section>
  );
}

/** Prod write confirmation (spec §9.8): the user must type the environment slug. */
export function ProdWriteConfirmDialog({ tool, env, host, onCancel, onConfirm, pending }: { tool: string; env: { slug: string }; host: string; onCancel: () => void; onConfirm: (typed: string) => void; pending?: boolean }) {
  const [typed, setTyped] = useState('');
  const [touched, setTouched] = useState(false);
  const ok = typed === env.slug;
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>
            Enable <span className="font-mono">{tool}</span> in {env.slug}?
          </DialogTitle>
          <DialogDescription>
            Agents with {env.slug} keys will be able to call this write tool against <span className="font-mono">{host.replace(/^https?:\/\//, '')}</span>. Each call still asks the user to confirm in their client, and every call is audited.
          </DialogDescription>
        </DialogHeader>
        <form
          id="prod-confirm"
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (ok) onConfirm(typed);
          }}
          className="flex flex-col gap-1.5"
        >
          <Label htmlFor="prod-typed">
            Type <span className="rounded bg-env-prod-muted px-1 font-mono text-env-prod">{env.slug}</span> to confirm
          </Label>
          <Input id="prod-typed" autoComplete="off" placeholder={env.slug} value={typed} onChange={(e) => setTyped(e.target.value)} className="font-mono" aria-invalid={touched && !ok ? true : undefined} aria-describedby="prod-typed-error" />
          <span id="prod-typed-error" role="alert" className="min-h-4 text-xs text-destructive">
            {touched && !ok ? `Type ${env.slug} exactly to enable the write.` : ''}
          </span>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" form="prod-confirm" disabled={pending} className="bg-env-prod text-white hover:bg-env-prod/90">
            Enable in {env.slug}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ================================================================== environment sheet */

/** Every auth type the API stores (P1b-04: a type missing here used to show as "None" and be wiped on Save). */
type AuthKind = UpstreamAuthOut['type'];
const AUTH_LABEL: Record<AuthKind, string> = {
  none: 'None',
  header: 'API key header',
  bearer: 'Bearer token',
  query: 'API key in a query parameter',
  basic: 'Basic (username and password)',
  oauth_client_credentials: 'Service account (OAuth client credentials)',
  oauth_passthrough: "OAuth passthrough (the user's own token)",
  login_exchange: "User sign-in (each user signs in with the API's own login)",
  mcp_oauth: "MCP OAuth (the MCP server's own sign-in)",
};

/** `mcp_oauth`: who signs in, the registration Neurouter made, and the shared account (admins connect it). */
function McpOAuthFields({ env, mode, onMode, locked }: { env: EnvironmentDetail; mode: 'per_user' | 'shared'; onMode: (m: 'per_user' | 'shared') => void; locked: boolean }) {
  const a = env.auth.type === 'mcp_oauth' ? env.auth : null;
  const connect = useMutation({ mutationFn: () => apiFetch(api.mcpUpstreams.sharedConnect, { params: { id: env.id } }), onSuccess: (r) => window.location.assign(r.authorizeUrl), onError: (e) => notifyError(e, 'Could not start the sign-in') });
  return (
    <fieldset className="flex flex-col gap-2 rounded-lg border p-3" disabled={locked}>
      <legend className="px-1 text-sm font-medium">Who signs in</legend>
      {(['per_user', 'shared'] as const).map((m) => (
        <label key={m} className="inline-flex items-center gap-2 text-[13.5px]">
          <input type="radio" name="mcp-mode" checked={mode === m} onChange={() => onMode(m)} className="accent-[var(--primary)]" />
          {m === 'per_user' ? 'Each user signs in with their own account' : 'One shared account an administrator connects'}
        </label>
      ))}
      {a?.registered ? <p className="text-[12.5px] text-muted-foreground">Registered with the authorization server by {a.registered.method === 'cimd' ? 'client ID metadata document' : a.registered.method === 'dcr' ? 'dynamic registration' : 'a pre-registered client'}.</p> : null}
      {a && a.mode === 'per_user' && mode === 'per_user' && a.connectUrl ? (
        <p className="text-[13px]">
          {a.connected ? 'You are signed in to this MCP server.' : 'You are not signed in to this MCP server yet.'}{' '}
          <a className="underline" href={`${a.connectUrl}?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`}>
            {a.connected ? 'Sign in again' : 'Sign in now'}
          </a>
        </p>
      ) : null}
      {a && a.mode === 'shared' && mode === 'shared' ? (
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span>{a.shared?.connected ? `Connected${a.shared.by ? ` by ${a.shared.by}` : ''}.` : 'Not connected yet.'}</span>
          <GatedButton cap="settings:write" variant="outline" size="sm" disabled={connect.isPending} onClick={() => connect.mutate()}>
            {a.shared?.connected ? 'Connect again' : 'Connect the shared account'}
          </GatedButton>
        </div>
      ) : null}
    </fieldset>
  );
}

/** `login_exchange`: the detected sign-in call (one click), the stored config, and an advanced JSON editor. */
function LoginExchangeFields({ envId, value, onChange, locked }: { envId: string; value: LoginExchangeConfigInput | null; onChange: (v: LoginExchangeConfigInput | null) => void; locked: boolean }) {
  const detect = useQuery(loginDetectQuery(envId));
  const [advanced, setAdvanced] = useState(false);
  const [text, setText] = useState(value ? JSON.stringify(value, null, 2) : '');
  const [bad, setBad] = useState<string | null>(null);
  const best = detect.data?.candidates[0] ?? null;
  const summary = (c: LoginExchangeConfigInput) => `${c.query?.match(/\{\s*(\w+)\s*\(/)?.[1] ?? c.url ?? 'login'}${c.refresh ? ` · refresh via ${c.refresh.query?.match(/\{\s*(\w+)\s*\(/)?.[1] ?? 'refresh call'}` : ' · no refresh'}`;
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3 text-[13px]">
      <p className="text-muted-foreground">Each user signs in once on Neurouter's sign-in page; Neurouter keeps only the API's token for that user. Agents never see passwords, and the API's login calls are hidden from them.</p>
      {value ? (
        <p>
          Sign-in call: <span className="font-mono">{summary(value)}</span>
        </p>
      ) : (
        <p className="text-amber-700 dark:text-amber-400">No sign-in call chosen yet.</p>
      )}
      {detect.isPending ? <p className="text-muted-foreground">Looking for the API's sign-in call…</p> : null}
      {best && (!value || JSON.stringify(best.config) !== JSON.stringify(value)) ? (
        <div className="flex items-center justify-between gap-2">
          <span>
            Detected: <span className="font-mono">{summary(best.config)}</span>
          </span>
          <Button size="sm" variant="outline" disabled={locked} onClick={() => { onChange(best.config); setText(JSON.stringify(best.config, null, 2)); setBad(null); }}>
            Use
          </Button>
        </div>
      ) : null}
      {detect.data && !best && !value ? <p className="text-muted-foreground">No sign-in call was detected in this API's spec. Describe it under Advanced.</p> : null}
      <button type="button" className="self-start text-[12.5px] underline" onClick={() => setAdvanced((x) => !x)}>
        {advanced ? 'Hide advanced' : 'Advanced'}
      </button>
      {advanced ? (
        <>
          <textarea
            aria-label="Sign-in configuration (JSON)"
            className="min-h-40 rounded-md border bg-transparent p-2 font-mono text-[12px]"
            value={text}
            disabled={locked}
            onChange={(e) => {
              setText(e.target.value);
              try {
                const parsed = LoginExchangeConfig.safeParse(JSON.parse(e.target.value));
                setBad(parsed.success ? null : (parsed.error.issues[0]?.message ?? 'invalid'));
                if (parsed.success) onChange(JSON.parse(e.target.value) as LoginExchangeConfigInput);
              } catch {
                setBad('not valid JSON');
              }
            }}
          />
          {bad ? <p className="text-[12.5px] text-destructive">{bad}</p> : null}
        </>
      ) : null}
    </div>
  );
}

/** Who may connect to a `login_exchange` environment: anyone with an account at the API, or organization members. */
function AccessFields({ value, onChange, locked, serverName }: { value: 'members' | 'customers'; onChange: (v: 'members' | 'customers') => void; locked: boolean; serverName: string }) {
  return (
    <fieldset className="flex flex-col gap-2 rounded-lg border p-3 text-[13px]" disabled={locked}>
      <legend className="px-1 text-sm font-medium">Who can connect</legend>
      <label className="inline-flex items-start gap-2">
        <input type="radio" name="env-access" checked={value === 'customers'} onChange={() => onChange('customers')} className="mt-1 accent-[var(--primary)]" />
        <span>
          Anyone with a {serverName} account <span className="text-muted-foreground">(your customers: they sign in with {serverName}'s own login; no Neurouter account needed)</span>
        </span>
      </label>
      <label className="inline-flex items-start gap-2">
        <input type="radio" name="env-access" checked={value === 'members'} onChange={() => onChange('members')} className="mt-1 accent-[var(--primary)]" />
        <span>
          Members of this organization only <span className="text-muted-foreground">(they sign in to Neurouter, then to {serverName})</span>
        </span>
      </label>
    </fieldset>
  );
}

/** Customers who connected (customer access): sign out or block. */
function CustomersList({ envId }: { envId: string }) {
  const q = useQuery(customersQuery(envId));
  const act = useCustomerAction(envId);
  const gate = useGate('environments:write');
  const items = q.data?.items ?? [];
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never');
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3 text-[13px]">
      <p className="font-medium">Customers {q.data ? <span className="text-muted-foreground">({items.length})</span> : null}</p>
      {q.isPending ? <p className="text-muted-foreground">Loading…</p> : null}
      {q.data && !items.length ? <p className="text-muted-foreground">Nobody has connected yet. Share the MCP URL: opened in a browser, it shows how to set up an AI agent.</p> : null}
      {items.length ? (
        <ul className="flex flex-col divide-y">
          {items.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-2 py-1.5">
              <span className="min-w-0">
                <span className="block truncate font-medium">
                  {c.label} {c.status === 'blocked' ? <span className="text-destructive">(blocked)</span> : null}
                </span>
                <span className="block text-[12px] text-muted-foreground">
                  {c.connections} connection{c.connections === 1 ? '' : 's'} · last used {when(c.lastUsedAt)}
                </span>
              </span>
              <span className="flex shrink-0 gap-1">
                {c.status === 'active' ? (
                  <>
                    <Button size="sm" variant="outline" disabled={gate.disabled || act.isPending} onClick={() => act.mutate({ customerId: c.id, action: 'sign_out' }, { onSuccess: () => notifySuccess(`${c.label} signed out`) })}>
                      Sign out
                    </Button>
                    <Button size="sm" variant="outline" disabled={gate.disabled || act.isPending} onClick={() => act.mutate({ customerId: c.id, action: 'block' }, { onSuccess: () => notifySuccess(`${c.label} blocked`) })}>
                      Block
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="outline" disabled={gate.disabled || act.isPending} onClick={() => act.mutate({ customerId: c.id, action: 'unblock' }, { onSuccess: () => notifySuccess(`${c.label} unblocked`) })}>
                    Unblock
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function EnvironmentSheet({ serverId, env, onClose }: { serverId: string; env: EnvironmentDetail | null; onClose: () => void }) {
  return (
    <Sheet open={!!env} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">{env ? <EnvironmentForm key={env.id} serverId={serverId} env={env} onClose={onClose} /> : null}</SheetContent>
    </Sheet>
  );
}

function EnvironmentForm({ serverId, env, onClose }: { serverId: string; env: EnvironmentDetail; onClose: () => void }) {
  const update = useUpdateEnvironment(serverId);
  const test = useTestEnvironment(serverId);
  const del = useDeleteEnvironment(serverId);
  const secret = useSetSecret(serverId);
  const gate = useGate('environments:write');
  const fileManaged = env.managedBy === 'file';
  const locked = gate.disabled || fileManaged || env.isMock;
  const a = env.auth;
  const [baseUrl, setBaseUrl] = useState(env.baseUrl);
  // the stored type, whatever it is (an unknown one from a newer server too): never shown as "None"
  const [authType, setAuthType] = useState<string>(a.type);
  const [login, setLogin] = useState<LoginExchangeConfigInput | null>(a.type === 'login_exchange' ? a.login : null);
  // new User sign-in environments default to customers (the product's main use: one MCP interface for a SaaS's customers)
  const [access, setAccess] = useState<'members' | 'customers'>(a.type === 'login_exchange' ? a.access : 'customers');
  const [mcpMode, setMcpMode] = useState<'per_user' | 'shared'>(a.type === 'mcp_oauth' ? a.mode : 'per_user');
  const serverName = useQuery(serverQuery(serverId)).data?.name ?? 'the API';
  const [headerName, setHeaderName] = useState(a.type === 'header' ? a.headerName : 'X-Api-Key');
  const [paramName, setParamName] = useState(a.type === 'query' ? a.paramName : 'api_key');
  const [username, setUsername] = useState(a.type === 'basic' ? a.username : '');
  const [ref, setRef] = useState('secretRef' in a ? a.secretRef : '');
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>(() => headerRowsFrom(env.headers ?? {}));
  const [headerProblems, setHeaderProblems] = useState<Map<string, string>>(new Map());
  // what the auth fields were when the sheet opened: Save sends `auth` only when they changed (P1b-04)
  const authFields = JSON.stringify([authType, headerName, paramName, username, ref, login, access, mcpMode]);
  const [initialAuthFields] = useState(authFields);
  const authEdited = authFields !== initialAuthFields;
  const headersKey = (rows: HeaderRow[]) => JSON.stringify(rows.map((r) => [r.name, r.value, r.secret, r.storedRef ?? '']));
  const [initialHeaders] = useState(() => headersKey(headerRows));
  const [secretValue, setSecretValue] = useState('');
  const [rate, setRate] = useState(String(env.limits.rateLimit.perMinute));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const usesRef = authType === 'bearer' || authType === 'header' || authType === 'query' || authType === 'basic';
  const refOk = !usesRef || /^(env:[A-Za-z_][A-Za-z0-9_]{0,127}|secret:[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.test(ref);
  const auth = (): UpstreamAuthIn | null => {
    switch (authType) {
      case 'none':
        return { type: 'none' };
      case 'bearer':
        return { type: 'bearer', secretRef: ref };
      case 'header':
        return { type: 'header', headerName, secretRef: ref };
      case 'query':
        return { type: 'query', paramName, secretRef: ref };
      case 'basic':
        return { type: 'basic', username, secretRef: ref };
      case 'login_exchange':
        return login ? { type: 'login_exchange', login: LoginExchangeConfig.parse(login), access } : null;
      case 'oauth_passthrough':
        return { type: 'oauth_passthrough', mode: 'broker', scopes: [] };
      case 'mcp_oauth':
        // the registration, client and scopes are kept as stored (API / neurouter.yaml); the console switches the mode
        return a.type === 'mcp_oauth'
          ? { type: 'mcp_oauth', mode: mcpMode, registration: a.registration, ...(a.clientId ? { clientId: a.clientId } : {}), ...(a.clientSecretRef ? { clientSecretRef: a.clientSecretRef } : {}), scopes: a.scopes, ...(a.issuer ? { issuer: a.issuer } : {}), forwardInboundToken: a.forwardInboundToken, ...(a.upstreamAudience ? { upstreamAudience: a.upstreamAudience } : {}), access: 'members' }
          : { type: 'mcp_oauth', mode: mcpMode, registration: 'auto', access: 'members' };
      default:
        // a service account or an unknown type cannot be edited here: it is kept as stored
        return null;
    }
  };
  const save = async () => {
    setError(null);
    if (authEdited) {
      if (!refOk) return setError('The credential must be a reference: env:NAME or secret:NAME.');
      if (authType === 'basic' && !username.trim()) return setError('Enter the Basic auth username.');
      if (authType === 'login_exchange' && !login) return setError('Choose the sign-in call first (Use the detected one, or describe it under Advanced).');
    }
    const nextAuth = authEdited ? auth() : null;
    const headersEdited = headersKey(headerRows) !== initialHeaders;
    const plan = planHeaders(headerRows);
    setHeaderProblems(plan.problems);
    if (headersEdited && plan.problems.size) return setError('Fix the static headers first.');
    try {
      // secret header values first, so the saved headers never point at a secret that is not stored yet
      for (const s of headersEdited ? plan.secrets : []) await secret.mutateAsync({ id: env.id, name: s.name, value: s.value });
      await update.mutateAsync({
        id: env.id,
        body: {
          baseUrl,
          // unchanged auth is left out, so Save never drops a credential this form does not edit (P1b-04)
          ...(nextAuth ? { auth: nextAuth } : {}),
          ...(headersEdited ? { headers: plan.headers } : {}),
          limits: { rateLimit: { perMinute: Number(rate) || env.limits.rateLimit.perMinute, burst: env.limits.rateLimit.burst } },
        },
      });
      if (headersEdited) setHeaderRows(headerRowsFrom(plan.headers));
      notifySuccess(`${env.slug} saved`);
    } catch (e) {
      setError(e instanceof ApiError ? (e.fieldErrors[0]?.message ?? e.detail ?? e.title) : 'Could not save');
    }
  };
  const authOptions: string[] = (Object.keys(AUTH_LABEL) as AuthKind[]).filter((k) => k !== 'oauth_client_credentials' || a.type === k);
  if (!authOptions.includes(a.type)) authOptions.push(a.type);
  return (
    <>
      <SheetHeader>
        <SheetTitle className="flex items-center gap-2">
          <EnvBadge slug={env.slug} kind={envBadgeKind(env)} /> environment
        </SheetTitle>
        <SheetDescription>
          MCP URL <span className="font-mono">{env.mcpUrl}</span>
        </SheetDescription>
      </SheetHeader>
      <div className="flex flex-col gap-4 px-4 pb-6">
        {fileManaged && env.config ? <FileManagedNote path={env.config.path} line={env.config.line} yaml={`environments:\n  ${env.slug}:\n    baseUrl: ${env.baseUrl}`} /> : null}
        {env.isMock ? <p className="text-[13.5px] text-muted-foreground">The built-in mock serves seeded fake data generated from the spec. Evals run here by default.</p> : null}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="env-base">Base URL</Label>
          <Input id="env-base" value={baseUrl} disabled={locked} onChange={(e) => setBaseUrl(e.target.value)} className="font-mono" />
        </div>
        {!env.isMock ? (
          <fieldset className="flex flex-col gap-2" disabled={locked}>
            <legend className="mb-1 text-sm font-medium">Authentication</legend>
            {authOptions.map((k) => (
              <label key={k} className="inline-flex items-center gap-2 text-[13.5px]">
                <input type="radio" name="env-auth" checked={authType === k} onChange={() => setAuthType(k)} className="accent-[var(--primary)]" />
                {(AUTH_LABEL as Record<string, string>)[k] ?? `${k} (kept as is)`}
              </label>
            ))}
            {a.type === 'oauth_client_credentials' && authType === a.type ? <p className="text-[12.5px] text-muted-foreground">A service account ({a.clientId}). Saving keeps it; change it through the API or neurouter.yaml.</p> : null}
            {!(a.type in AUTH_LABEL) && authType === a.type ? <p className="text-[12.5px] text-muted-foreground">This console does not edit the {a.type} type yet. Saving keeps it as stored.</p> : null}
          </fieldset>
        ) : null}
        {authType === 'mcp_oauth' && !env.isMock ? <McpOAuthFields env={env} mode={mcpMode} onMode={setMcpMode} locked={locked} /> : null}
        {authType === 'login_exchange' && !env.isMock ? <LoginExchangeFields envId={env.id} value={login} onChange={setLogin} locked={locked} /> : null}
        {authType === 'login_exchange' && !env.isMock ? <AccessFields value={access} onChange={setAccess} locked={locked} serverName={serverName} /> : null}
        {a.type === 'login_exchange' && a.access === 'customers' && authType === 'login_exchange' && !env.isMock ? <CustomersList envId={env.id} /> : null}
        {!env.isMock ? <SetupPageLink url={env.mcpUrl} access={a.type === 'login_exchange' && a.access === 'customers' ? 'customers' : 'members'} serverName={serverName} /> : null}
        {((a.type === 'login_exchange' && a.access !== 'customers') || (a.type === 'oauth_passthrough' && a.connectUrl)) && authType === a.type && !env.isMock ? (
          <p className="text-[13px]">
            {a.connected ? 'You are signed in to this API.' : 'You are not signed in to this API yet.'}{' '}
            <a className="underline" href={`${a.connectUrl}?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`}>
              {a.connected ? 'Sign in again' : 'Sign in now'}
            </a>
          </p>
        ) : null}
        {authType === 'header' && !env.isMock ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="env-hn">Header name</Label>
            <Input id="env-hn" value={headerName} disabled={locked} onChange={(e) => setHeaderName(e.target.value)} className="font-mono" />
          </div>
        ) : null}
        {authType === 'query' && !env.isMock ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="env-qp">Query parameter</Label>
            <Input id="env-qp" value={paramName} disabled={locked} onChange={(e) => setParamName(e.target.value.trim())} className="font-mono" />
          </div>
        ) : null}
        {authType === 'basic' && !env.isMock ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="env-user">Username</Label>
            <Input id="env-user" value={username} disabled={locked} onChange={(e) => setUsername(e.target.value)} autoComplete="off" className="font-mono" />
          </div>
        ) : null}
        {usesRef && !env.isMock ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="env-ref2">{authType === 'basic' ? 'Password reference' : 'Credential reference'}</Label>
            <Input id="env-ref2" value={ref} disabled={locked} onChange={(e) => setRef(e.target.value.trim())} placeholder="env:ACME_DEV_TOKEN" className="font-mono" aria-invalid={!refOk ? true : undefined} />
            <p className="text-[12.5px] text-muted-foreground">
              <code>env:NAME</code> reads the server's environment. Or store a secret below; it becomes <code>secret:NAME</code>. Values are write-only and never shown again.
            </p>
            <div className="flex gap-2">
              <Input type="password" aria-label="Secret value" placeholder="Paste a secret to store it" value={secretValue} disabled={locked} onChange={(e) => setSecretValue(e.target.value)} autoComplete="off" />
              <GatedButton
                cap="environments:write"
                variant="outline"
                disabled={!secretValue || locked}
                onClick={() => {
                  const name = `${env.serverId.replace(/^srv_/, '').toUpperCase()}_${env.slug.toUpperCase()}_${authType === 'basic' ? 'PASSWORD' : 'TOKEN'}`.replace(/[^A-Za-z0-9._-]/g, '_');
                  secret.mutate(
                    { id: env.id, name, value: secretValue },
                    {
                      onSuccess: (r) => {
                        setRef(r.ref);
                        setSecretValue('');
                        notifySuccess('Secret stored', `Referenced as ${r.ref}`);
                      },
                      onError: (e) => notifyError(e),
                    },
                  );
                }}
              >
                Store a secret
              </GatedButton>
            </div>
          </div>
        ) : null}
        {!env.isMock ? <StaticHeadersEditor rows={headerRows} onChange={setHeaderRows} locked={locked} problems={headerProblems} /> : null}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="env-rate">Calls per minute (per key)</Label>
          <Input id="env-rate" inputMode="numeric" value={rate} disabled={locked} onChange={(e) => setRate(e.target.value.replace(/\D/g, ''))} className="w-32" />
          <p className="text-[12.5px] text-muted-foreground">
            Code mode: {env.limits.code.maxToolCalls} calls · {env.limits.code.wallTimeSec} s wall · {env.limits.code.cpuTimeSec} s CPU · {env.limits.code.maxMemoryMb} MB per script.
          </p>
        </div>
        {error ? (
          <p role="alert" className="text-[13.5px] text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {!env.isMock ? (
            <GatedButton cap="environments:write" disabled={locked || update.isPending || secret.isPending} disabledReason={fileManaged ? 'Defined in neurouter.yaml' : null} onClick={() => void save()}>
              Save
            </GatedButton>
          ) : null}
          {/* tests what is in the form: an unsaved base URL is sent along (0.5.0 staging: it tested the saved URL) */}
          <GatedButton cap="environments:read" demoOp="environments.test" variant="outline" disabled={test.isPending} onClick={() => test.mutate({ env, draft: { baseUrl } })}>
            {test.isPending ? <LoaderCircleIcon className="animate-spin" /> : null} Test connection
          </GatedButton>
          {test.data ? (
            <TestResultStatus result={test.data} okLabel="OK" failLabel="Failed" className="text-[13px]">
              {test.variables && test.variables.draft?.baseUrl?.trim() !== env.baseUrl ? <span className="text-muted-foreground"> · unsaved URL</span> : null}
            </TestResultStatus>
          ) : null}
          {test.isError ? (
            <span role="status" className="text-[13px] text-destructive">
              {test.error instanceof ApiError ? (test.error.detail ?? test.error.title) : 'Could not run the test'}
            </span>
          ) : null}
        </div>
        {!env.builtin && !fileManaged && !gate.disabled ? (
          <div className="mt-4 flex flex-col gap-2 rounded-xl border border-destructive/40 p-3">
            <span className="text-sm font-semibold text-destructive">Danger zone</span>
            <span className="text-[13px] text-muted-foreground">Deleting an environment invalidates its MCP URL. Keys bound to it must be revoked first.</span>
            <Button variant="destructive" size="sm" className="self-start" onClick={() => setConfirmDelete(true)}>
              Delete {env.slug}
            </Button>
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${env.slug}?`}
        description="Agents using this environment lose access."
        confirmLabel="Delete environment"
        confirmText={env.slug}
        pending={del.isPending}
        onConfirm={() =>
          del.mutate(env, {
            onSuccess: () => {
              notifySuccess(`${env.slug} deleted`);
              setConfirmDelete(false);
              onClose();
            },
            onError: (e) => {
              setConfirmDelete(false);
              notifyError(e, 'Could not delete the environment');
            },
          })
        }
      />
    </>
  );
}

function AddEnvironmentDialog({ serverId, open, onClose, taken }: { serverId: string; open: boolean; onClose: () => void; taken: string[] }) {
  const create = useCreateEnvironment(serverId);
  const setSecret = useSetSecret(serverId);
  const preset = (['dev', 'qa', 'prod'] as const).find((k) => !taken.includes(k)) ?? 'dev';
  const [slug, setSlug] = useState<string>(preset);
  const [kind, setKind] = useState<'dev' | 'qa' | 'prod'>(preset);
  const [baseUrl, setBaseUrl] = useState('');
  const [ref, setRef] = useState('');
  const [authKind, setAuthKind] = useState<'bearer' | 'basic'>('bearer');
  const [username, setUsername] = useState('');
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>([]);
  const [headerProblems, setHeaderProblems] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setError(null);
    const plan = planHeaders(headerRows);
    setHeaderProblems(plan.problems);
    if (plan.problems.size) return setError('Fix the static headers first.');
    if (ref && authKind === 'basic' && !username.trim()) return setError('Enter the Basic auth username.');
    const auth: UpstreamAuthIn = !ref ? { type: 'none' } : authKind === 'basic' ? { type: 'basic', username: username.trim(), secretRef: ref } : { type: 'bearer', secretRef: ref };
    try {
      const env = await create.mutateAsync({ slug, kind, baseUrl, auth, ...(Object.keys(plan.headers).length ? { headers: plan.headers } : {}) });
      // the headers reference their secrets by name; the values are stored on the new environment
      for (const s of plan.secrets) await setSecret.mutateAsync({ id: env.id, name: s.name, value: s.value });
      notifySuccess(`${env.slug} created`);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? (err.fieldErrors[0]?.message ?? err.detail ?? err.title) : 'Could not create');
    }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add an environment</DialogTitle>
          <DialogDescription>New environments are read-only: write tools stay off until you enable them.</DialogDescription>
        </DialogHeader>
        <form
          id="add-env"
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="flex gap-2">
            {(['dev', 'qa', 'prod'] as const).map((k) => (
              <Button key={k} type="button" size="sm" variant={kind === k ? 'default' : 'outline'} onClick={() => (setKind(k), setSlug(k))}>
                {k}
              </Button>
            ))}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ae-slug">Name</Label>
            <Input id="ae-slug" value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} className="font-mono" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ae-url">Base URL</Label>
            <Input id="ae-url" type="url" required value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://qa.api.example.com" />
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-sm font-medium">Credential (optional)</legend>
            <div className="flex gap-4 text-[13.5px]">
              {(['bearer', 'basic'] as const).map((k) => (
                <label key={k} className="inline-flex items-center gap-2">
                  <input type="radio" name="ae-auth" checked={authKind === k} onChange={() => setAuthKind(k)} className="accent-[var(--primary)]" />
                  {AUTH_LABEL[k]}
                </label>
              ))}
            </div>
            {authKind === 'basic' ? <Input aria-label="Username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Username" autoComplete="off" className="font-mono" /> : null}
            <Input id="ae-ref" aria-label={authKind === 'basic' ? 'Password reference' : 'Bearer token reference'} value={ref} onChange={(e) => setRef(e.target.value.trim())} placeholder={authKind === 'basic' ? 'env:QA_PASSWORD' : 'env:QA_TOKEN'} className="font-mono" />
            <p className="text-[12.5px] text-muted-foreground">
              A reference (<code>env:NAME</code> or <code>secret:NAME</code>). Store a secret value from the environment's settings after creating it.
            </p>
          </fieldset>
          <StaticHeadersEditor rows={headerRows} onChange={setHeaderRows} problems={headerProblems} />
          {error ? (
            <p role="alert" className="text-[13.5px] text-destructive">
              {error}
            </p>
          ) : null}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <GatedButton cap="environments:write" type="submit" form="add-env" disabled={!baseUrl || create.isPending || setSecret.isPending}>
            Add environment
          </GatedButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
