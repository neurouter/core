import { useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { BotIcon, KeyRoundIcon, OctagonXIcon, PlusIcon } from 'lucide-react';
import { ADMIN_SCOPE_DESCRIPTIONS, type AdminGrantRow, type AdminKeyCreated, type AdminKeyRow, type AdminMcpView, type AdminOAuthScope, type AdminScopeName } from '@/contract';
import { guard } from '@/app/route-guards';
import { GatedButton, useGate } from '@/components/app/gated';
import { CopyButton } from '@/components/code/copy-button';
import { DataTable, type ColumnSpec } from '@/components/data-table/data-table';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { EmptyState, ErrorState, PageSkeleton } from '@/components/feedback/states';
import { PageHeader } from '@/components/layout/page-header';
import { Pill } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { adminMcpQuery, useCreateAdminKey, useEmergencyStop, useRevokeAdminGrant, useRevokeAdminKey, useUpdateAdminMcp } from '@/features/admin-mcp/queries';
import { useMe } from '@/hooks/use-me';
import { ApiError } from '@/lib/api-client';
import { formatDate, formatRelative } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';

export const Route = createFileRoute('/_app/settings/agents')({
  beforeLoad: guard(['settings:read']),
  staticData: { crumbs: ['Settings', 'Agents'] },
  component: AgentsPage,
});

const SCOPES: readonly AdminScopeName[] = ['read', 'write', 'keys', 'secrets'];
const SCOPE_LABEL: Record<AdminScopeName, string> = { read: 'Read configuration', write: 'Change configuration', keys: 'Manage API keys', secrets: 'Ask for secrets' };
const oauthScope = (s: AdminScopeName) => `admin:${s}` as AdminOAuthScope;

/**
 * Settings → Agents (docs/admin-mcp.md): the organization's Admin MCP, through which an agent configures Neurouter as
 * the signed-in user. Off by default; read-only when first turned on. Admin keys for headless agents, connected
 * agents (OAuth grants), the emergency switch and the built-in approval rules.
 */
function AgentsPage() {
  const q = useQuery(adminMcpQuery());
  return (
    <>
      <PageHeader
        title="Agents"
        description="Let AI agents set up and run Neurouter for you through an MCP server. An agent acts as the person who connected it, with their role; risky changes still wait for a person to approve them."
      />
      {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : !q.data ? <PageSkeleton /> : <AgentsBody v={q.data} />}
    </>
  );
}

function AgentsBody({ v }: { v: AdminMcpView }) {
  const gate = useGate('settings:write');
  const update = useUpdateAdminMcp();
  const readOnlyDeployment = v.mode === 'read';
  const locked = gate.disabled || v.configManaged;
  const setCeiling = (s: AdminScopeName, on: boolean) => {
    const next = on ? [...new Set([...v.maxScopes, s])] : v.maxScopes.filter((x) => x !== s);
    update.mutate({ maxScopes: next.includes('read') ? next : ['read', ...next] }, { onError: (e) => notifyError(e) });
  };
  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4" aria-labelledby="am-switch">
        <h2 id="am-switch" className="text-base font-semibold">
          Admin MCP
        </h2>
        <label className="flex items-center gap-2.5 text-[13.5px]">
          <Switch
            checked={v.enabled}
            disabled={locked || update.isPending}
            onCheckedChange={(on) => update.mutate({ enabled: on }, { onSuccess: () => notifySuccess(on ? 'Admin MCP on' : 'Admin MCP off: agent access revoked'), onError: (e) => notifyError(e) })}
            aria-label="Admin MCP on"
          />
          {v.enabled ? 'On for this organization' : 'Off for this organization'}
          {v.configManaged ? <Pill tone="muted">set in neurouter.yaml</Pill> : null}
        </label>
        {!v.enabled ? <p className="text-[13.5px] text-muted-foreground">Turning it off revokes every agent token at once. Admin keys stop working until it is on again.</p> : null}
        {v.url ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="am-url">MCP URL</Label>
            <div className="flex items-center gap-2">
              <Input id="am-url" readOnly value={v.url} className="font-mono text-[12.5px]" />
              <CopyButton value={v.url} label="Copy" variant="outline" size="sm" />
            </div>
            <p className="text-[13px] text-muted-foreground">Add this URL to your MCP client. It signs you in with OAuth and asks which scopes to allow.</p>
          </div>
        ) : null}
        <fieldset className="flex flex-col gap-1.5" disabled={locked}>
          <legend className="mb-1 text-sm font-medium">What agents may be allowed (the most any agent here can get)</legend>
          {SCOPES.map((s) => (
            <label key={s} className="inline-flex items-start gap-2 text-[13.5px]">
              <Checkbox checked={v.maxScopes.includes(s)} disabled={locked || s === 'read' || readOnlyDeployment} onCheckedChange={(on) => setCeiling(s, !!on)} aria-label={SCOPE_LABEL[s]} />
              <span>
                <span className="font-medium">{SCOPE_LABEL[s]}</span> <code className="text-xs">admin:{s}</code>
                <span className="block text-muted-foreground">{ADMIN_SCOPE_DESCRIPTIONS[oauthScope(s)]}</span>
              </span>
            </label>
          ))}
          {readOnlyDeployment ? <p className="text-[13px] text-muted-foreground">This deployment runs the Admin MCP read-only (NEUROUTER_ADMIN_MCP=read).</p> : null}
        </fieldset>
        {v.build ? (
          <p className="text-[13px] text-muted-foreground">
            {v.build.toolCount} tools, built {formatRelative(v.build.createdAt)}.
          </p>
        ) : null}
      </section>
      {v.enabled ? <EmergencyStop v={v} /> : null}
      <AdminKeys v={v} />
      <ConnectedAgents grants={v.grants} />
      <section className="flex flex-col gap-2 rounded-xl border bg-card p-4" aria-labelledby="am-rules">
        <h2 id="am-rules" className="text-base font-semibold">
          Built-in rules
        </h2>
        <p className="text-[13.5px] text-muted-foreground">
          These rules govern every agent call and can't be changed here or by an agent. Agents never approve anything, never change members, sign-in settings or these rules, and never see secret values.
        </p>
        <pre aria-label="Built-in Admin MCP rules (Cedar)" className="max-h-[40vh] overflow-auto rounded-lg border bg-muted/30 px-3 py-2 font-mono text-[12px] leading-5">{v.builtinPolicies}</pre>
      </section>
    </div>
  );
}

function EmergencyStop({ v }: { v: AdminMcpView }) {
  const stop = useEmergencyStop();
  const [confirm, setConfirm] = useState(false);
  return (
    <section className={`flex flex-col gap-2 rounded-xl border p-4 ${v.emergencyStop ? 'border-destructive bg-destructive/5' : 'bg-card'}`} aria-labelledby="am-stop">
      <h2 id="am-stop" className="text-base font-semibold">
        Emergency stop
      </h2>
      <p className="text-[13.5px] text-muted-foreground">{v.emergencyStop ? 'Every change through the Admin MCP is stopped. Agents can still read.' : 'Stops every change any agent makes through the Admin MCP, at once. Reads keep working.'}</p>
      <div>
        {v.emergencyStop ? (
          <GatedButton cap="settings:write" variant="outline" disabled={stop.isPending} onClick={() => stop.mutate({ enabled: false }, { onSuccess: () => notifySuccess('Agents can make changes again'), onError: (e) => notifyError(e) })}>
            Allow changes again
          </GatedButton>
        ) : (
          <GatedButton cap="settings:write" variant="destructive" onClick={() => setConfirm(true)}>
            <OctagonXIcon /> Stop all agent changes
          </GatedButton>
        )}
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Stop all agent changes?"
        description="Every write through the Admin MCP of this organization is refused until you allow changes again."
        confirmLabel="Stop changes"
        pending={stop.isPending}
        onConfirm={() => stop.mutate({ enabled: true }, { onSuccess: () => (notifySuccess('Agent changes stopped'), setConfirm(false)), onError: (e) => notifyError(e) })}
      />
    </section>
  );
}

function AdminKeys({ v }: { v: AdminMcpView }) {
  const revoke = useRevokeAdminKey();
  const gate = useGate('settings:write');
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<AdminKeyRow | null>(null);
  const columns: ColumnSpec<AdminKeyRow>[] = [
    { id: 'name', header: 'Name', priority: 1, cell: (k) => <span className="flex flex-col"><span className="font-medium">{k.name}</span><span className="font-mono text-xs text-muted-foreground">{k.displayPrefix}…</span></span> },
    { id: 'scopes', header: 'Scopes', priority: 2, cell: (k) => <span className="flex flex-wrap gap-1">{k.scopes.map((s) => <Pill key={s} tone="outline">{s}</Pill>)}</span> },
    { id: 'owner', header: 'Acts as', cell: (k) => <span className="text-[13px]">{k.owner.name}</span> },
    { id: 'status', header: 'Status', priority: 2, cell: (k) => (k.revokedAt ? <Pill tone="muted">Revoked</Pill> : k.expiresAt && Date.parse(k.expiresAt) < Date.now() ? <Pill tone="muted">Expired</Pill> : <Pill tone="ok">Active</Pill>) },
    { id: 'expires', header: 'Expires', cell: (k) => <span className="text-[13px] text-muted-foreground">{k.expiresAt ? formatDate(k.expiresAt) : 'never'}</span> },
    { id: 'used', header: 'Last used', cell: (k) => <span className="text-[13px] text-muted-foreground">{formatRelative(k.lastUsedAt)}</span> },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      priority: 2,
      cell: (k) =>
        !k.revokedAt && !gate.disabled ? (
          <Button variant="ghost" size="xs" className="text-destructive" aria-label={`Revoke ${k.name}`} onClick={() => setRevoking(k)}>
            Revoke
          </Button>
        ) : null,
    },
  ];
  return (
    <section className="flex flex-col gap-2" aria-labelledby="am-keys">
      <div className="flex items-center justify-between">
        <h2 id="am-keys" className="text-base font-semibold">
          Admin keys
        </h2>
        <GatedButton cap="settings:write" size="sm" variant="outline" disabled={!v.enabled} disabledReason="Turn the Admin MCP on first" onClick={() => setCreating(true)}>
          <PlusIcon /> Create admin key
        </GatedButton>
      </div>
      <p className="text-[13px] text-muted-foreground">For agents that can't sign in with OAuth (CI, scripts). A key acts as you, with at most your role.</p>
      <DataTable label="Admin keys" columns={columns} rows={v.keys} getRowId={(k) => k.id} empty={<EmptyState icon={KeyRoundIcon} title="No admin keys" description="Agents that sign in with OAuth don't need one." />} />
      {creating ? <CreateAdminKeyDialog v={v} onClose={() => setCreating(false)} /> : null}
      <ConfirmDialog
        open={!!revoking}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke ${revoking?.name}?`}
        description="The key stops working at once."
        confirmLabel="Revoke key"
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate(revoking!.id, { onSuccess: () => (notifySuccess('Admin key revoked'), setRevoking(null)), onError: (e) => notifyError(e) })}
      />
    </section>
  );
}

function CreateAdminKeyDialog({ v, onClose }: { v: AdminMcpView; onClose: () => void }) {
  const me = useMe();
  const create = useCreateAdminKey();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<AdminOAuthScope[]>(['admin:read']);
  const [days, setDays] = useState('30');
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<AdminKeyCreated | null>(null);
  const viewer = me.user.role === 'viewer';
  if (created) {
    return (
      <Dialog open onOpenChange={(o) => !o && onClose()}>
        <DialogContent className="sm:max-w-2xl [&>*]:min-w-0">
          <DialogHeader>
            <DialogTitle>Admin key created: {created.key.name}</DialogTitle>
            <DialogDescription>Copy it now. It is shown only once. Use it as a bearer token on {v.url}.</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <code aria-label="Admin key secret" className="min-w-0 flex-1 truncate rounded-lg border bg-muted/40 px-3 py-2 font-mono text-[12.5px]">
              {created.token}
            </code>
            <CopyButton value={created.token} label="Copy" variant="outline" size="sm" />
          </div>
          <DialogFooter>
            <Button onClick={onClose}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create an admin key</DialogTitle>
          <DialogDescription>The agent acts as you. Scopes can't go beyond your role or the organization's limit.</DialogDescription>
        </DialogHeader>
        <form
          id="create-admin-key"
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            create.mutate({ name, scopes, expiresInDays: Number(days) }, { onSuccess: setCreated, onError: (err) => setError(err instanceof ApiError ? (err.fieldErrors[0]?.message ?? err.detail ?? err.title) : 'Could not create the key') });
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ak-name">Name</Label>
            <Input id="ak-name" required value={name} onChange={(e) => setName(e.target.value)} placeholder="ci-setup-agent" className="font-mono" />
          </div>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-sm font-medium">Scopes</legend>
            {SCOPES.map((s) => {
              const scope = oauthScope(s);
              const allowed = v.maxScopes.includes(s) && (s === 'read' || !viewer) && (v.mode === 'on' || s === 'read');
              return (
                <label key={s} className="inline-flex items-center gap-2 text-[13.5px]">
                  <Checkbox checked={scopes.includes(scope)} disabled={s === 'read' || !allowed} onCheckedChange={(on) => setScopes((cur) => (on ? [...new Set([...cur, scope])] : cur.filter((x) => x !== scope)))} aria-label={scope} />
                  <span>
                    <code className="text-xs">{scope}</code> {SCOPE_LABEL[s]}
                    {!allowed ? <span className="text-muted-foreground"> (not allowed here)</span> : null}
                  </span>
                </label>
              );
            })}
          </fieldset>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ak-exp">Expires</Label>
            <select id="ak-exp" className="h-9 rounded-lg border bg-background px-2 text-sm" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">in 7 days</option>
              <option value="30">in 30 days</option>
              <option value="90">in 90 days</option>
            </select>
          </div>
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
          <GatedButton cap="settings:write" type="submit" form="create-admin-key" disabled={!name || create.isPending}>
            Create key
          </GatedButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ConnectedAgents({ grants }: { grants: AdminGrantRow[] }) {
  const revoke = useRevokeAdminGrant();
  const gate = useGate('settings:write');
  const [disconnecting, setDisconnecting] = useState<AdminGrantRow | null>(null);
  const columns: ColumnSpec<AdminGrantRow>[] = [
    { id: 'client', header: 'Agent', priority: 1, cell: (g) => <span className="font-medium">{g.client.name}</span> },
    { id: 'user', header: 'Acts as', priority: 2, cell: (g) => <span className="flex flex-col text-[13px]"><span>{g.user.name}</span><span className="text-xs text-muted-foreground">{g.user.email}</span></span> },
    { id: 'scopes', header: 'Scopes', cell: (g) => <span className="flex flex-wrap gap-1">{g.scopes.map((s) => <Pill key={s} tone="outline">{s}</Pill>)}</span> },
    { id: 'since', header: 'Connected', cell: (g) => <span className="text-[13px] text-muted-foreground">{formatRelative(g.createdAt)}</span> },
    { id: 'used', header: 'Last used', cell: (g) => <span className="text-[13px] text-muted-foreground">{formatRelative(g.lastUsedAt)}</span> },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      priority: 2,
      cell: (g) =>
        gate.disabled ? null : (
          <Button variant="ghost" size="xs" className="text-destructive" aria-label={`Disconnect ${g.client.name} for ${g.user.email}`} onClick={() => setDisconnecting(g)}>
            Disconnect
          </Button>
        ),
    },
  ];
  return (
    <section className="flex flex-col gap-2" aria-labelledby="am-grants">
      <h2 id="am-grants" className="text-base font-semibold">
        Connected agents
      </h2>
      <DataTable label="Connected agents" columns={columns} rows={grants} getRowId={(g) => g.id} empty={<EmptyState icon={BotIcon} title="No agents connected" description="Agents that sign in with OAuth show up here." />} />
      <ConfirmDialog
        open={!!disconnecting}
        onOpenChange={(o) => !o && setDisconnecting(null)}
        title={`Disconnect ${disconnecting?.client.name}?`}
        description="Its tokens stop working at once. The agent has to sign in again."
        confirmLabel="Disconnect"
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate(disconnecting!.id, { onSuccess: () => (notifySuccess('Agent disconnected'), setDisconnecting(null)), onError: (e) => notifyError(e) })}
      />
    </section>
  );
}
