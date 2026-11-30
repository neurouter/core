import { useState } from 'react';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import * as z from 'zod';
import { MailIcon, UserPlusIcon, UsersIcon } from 'lucide-react';
import { Role, type InviteRow, type MemberRow } from '@/contract';
import { guard } from '@/app/route-guards';
import { GatedButton, useGate } from '@/components/app/gated';
import { DataTable, type ColumnSpec } from '@/components/data-table/data-table';
import { ConfirmDialog } from '@/components/feedback/confirm-dialog';
import { EmptyState } from '@/components/feedback/states';
import { PageHeader } from '@/components/layout/page-header';
import { Pill, type Tone } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { InviteDialog } from '@/features/members/invite-dialog';
import { invitesQuery, membersQuery, useRemoveMember, useRevokeInvite, useUpdateMember } from '@/features/members/queries';
import { useMe } from '@/hooks/use-me';
import { formatDate, formatRelative } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';
import { ROLE_LABEL, can } from '@/lib/permissions';
import { orgName as orgNameOf } from '@/lib/tenant';

const search = z.object({ invite: z.coerce.number().optional().catch(undefined) });

export const Route = createFileRoute('/_app/settings/members')({
  validateSearch: search,
  beforeLoad: guard(['members:read']),
  staticData: { crumbs: ['Settings', 'Members'] },
  component: MembersPage,
});

const INVITE_TONE: Record<InviteRow['status'], Tone> = { pending: 'info', accepted: 'ok', revoked: 'muted', expired: 'muted' };

/** Members of the organization (multi-tenancy spec §2.1, §2.4): roles, status and invite links. */
function MembersPage() {
  const me = useMe();
  const f = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const canInvite = can(me, 'members:invite');
  const orgName = orgNameOf(me);
  return (
    <>
      <PageHeader
        title="Members"
        description={`People in ${orgName}. Owners manage members; admins run the gateway and invite people; viewers see everything read-only.`}
        actions={
          canInvite ? (
            <GatedButton cap="members:invite" onClick={() => void navigate({ search: { invite: 1 } })}>
              <UserPlusIcon /> Invite member
            </GatedButton>
          ) : null
        }
      />
      <MembersTable orgName={orgName} />
      {canInvite ? <InvitesTable /> : null}
      {canInvite && f.invite ? <InviteDialog orgName={orgName} onClose={() => void navigate({ search: {} })} /> : null}
    </>
  );
}

/** A member change waiting for confirmation (your own role/status, or an owner's). */
type PendingChange = { member: MemberRow; kind: 'role'; role: Role } | { member: MemberRow; kind: 'status'; status: MemberRow['status'] } | { member: MemberRow; kind: 'remove' };

/**
 * Changes that can lock people out ask first (0.4.0 0.5.0 staging): any change to your own role or status, removing
 * yourself, and demoting, disabling or removing an owner. The server still refuses to leave no active owner (409).
 */
export function needsConfirmation(change: PendingChange, meId: string): boolean {
  if (change.member.id === meId) return change.kind === 'remove' || (change.kind === 'role' ? change.role !== change.member.role : change.status !== change.member.status);
  return change.member.role === 'owner' && (change.kind === 'remove' || (change.kind === 'role' && change.role !== 'owner') || (change.kind === 'status' && change.status === 'disabled'));
}

function confirmCopy(c: PendingChange, self: boolean, orgName: string): { title: string; description: string; confirmLabel: string } {
  const who = c.member.name || c.member.email;
  if (c.kind === 'remove') {
    return self
      ? { title: `Leave ${orgName}?`, description: `You lose access to ${orgName} at once. Only an owner can invite you back. Your audit history stays.`, confirmLabel: 'Remove me' }
      : { title: `Remove ${who}?`, description: `${c.member.role === 'owner' ? `${who} is an owner. ` : ''}They lose access to this organization at once. Their audit history stays.${c.member.role === 'owner' ? ' Make sure another owner who can sign in remains.' : ''}`, confirmLabel: 'Remove member' };
  }
  if (c.kind === 'status') {
    return self
      ? { title: 'Disable your own account?', description: `You are signed out of ${orgName} and cannot sign back in until another owner enables you.`, confirmLabel: 'Disable me' }
      : { title: `Disable ${who}?`, description: `${who} is an owner. They cannot sign in to ${orgName} until an owner enables them again. Make sure another owner who can sign in remains.`, confirmLabel: 'Disable owner' };
  }
  const lost = c.member.role === 'owner' ? (c.role === 'admin' ? 'manage members and roles' : 'manage members, roles, servers and settings') : c.role === 'viewer' ? 'change servers, keys and settings' : 'do anything an owner can';
  const role = ROLE_LABEL[c.role].toLowerCase();
  return self
    ? { title: `Make yourself ${role}?`, description: `You can no longer ${lost} in ${orgName}. Only an owner can give the role back.`, confirmLabel: `Make me ${role}` }
    : { title: `Make ${who} ${role}?`, description: `${who} is an owner and can no longer ${lost}. Make sure another owner who can sign in remains.`, confirmLabel: `Make ${role}` };
}

function MembersTable({ orgName }: { orgName: string }) {
  const me = useMe();
  const members = useQuery(membersQuery());
  const update = useUpdateMember();
  const remove = useRemoveMember();
  const gate = useGate('members:manage');
  const [pending, setPending] = useState<PendingChange | null>(null);
  const apply = (c: PendingChange) => {
    const done = () => setPending(null);
    if (c.kind === 'remove') {
      remove.mutate(c.member.id, {
        onSuccess: () => (notifySuccess(`${c.member.name || c.member.email} removed`), done()),
        onError: (err) => (notifyError(err, 'Could not remove the member'), done()),
      });
    } else if (c.kind === 'role') {
      update.mutate({ id: c.member.id, role: c.role }, { onSuccess: () => (notifySuccess(`${c.member.name || c.member.email} is now ${ROLE_LABEL[c.role].toLowerCase()}`), done()), onError: (err) => (notifyError(err, 'Could not change the role'), done()) });
    } else {
      update.mutate({ id: c.member.id, status: c.status }, { onSuccess: (r) => (notifySuccess(`${r.name || r.email} ${r.status === 'active' ? 'enabled' : 'disabled'}`), done()), onError: (err) => (notifyError(err, 'Could not change the status'), done()) });
    }
  };
  // removing always confirms (as before); role and status changes confirm when they can lock someone out
  const request = (c: PendingChange) => (c.kind === 'remove' || needsConfirmation(c, me.user.id) ? setPending(c) : apply(c));
  const columns: ColumnSpec<MemberRow>[] = [
    {
      id: 'member',
      header: 'Member',
      priority: 1,
      cell: (m) => (
        <span className="flex min-w-0 flex-col">
          <span className="font-medium">
            {m.name || m.email} {m.id === me.user.id ? <span className="text-xs font-normal text-muted-foreground">(you)</span> : null}
          </span>
          <span className="truncate text-xs text-muted-foreground">{m.email}</span>
        </span>
      ),
    },
    {
      id: 'role',
      header: 'Role',
      priority: 2,
      cell: (m) =>
        gate.disabled ? (
          <span className="text-[13px]">{ROLE_LABEL[m.role]}</span>
        ) : (
          <select
            aria-label={`Role of ${m.name || m.email}`}
            className="h-8 rounded-lg border bg-background px-2 text-[13px]"
            // while a change waits for confirmation the select shows it; cancelling puts the current role back
            value={pending?.kind === 'role' && pending.member.id === m.id ? pending.role : m.role}
            disabled={update.isPending}
            onChange={(e) => request({ member: m, kind: 'role', role: e.target.value as Role })}
          >
            {Role.options.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
        ),
    },
    { id: 'status', header: 'Status', priority: 2, cell: (m) => <Pill tone={m.status === 'active' ? 'ok' : 'muted'}>{m.status === 'active' ? 'Active' : 'Disabled'}</Pill> },
    { id: 'joined', header: 'Joined', cell: (m) => <span className="text-[13px] text-muted-foreground">{formatDate(m.createdAt)}</span> },
    { id: 'login', header: 'Last sign-in', cell: (m) => <span className="text-[13px] text-muted-foreground">{formatRelative(m.lastLoginAt)}</span> },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      // on phones the card lists priority columns only: the actions belong there too (0.4.0 0.5.0 staging)
      priority: 2,
      cell: (m) =>
        gate.disabled ? null : (
          <span className="inline-flex gap-1">
            <Button variant="ghost" size="xs" aria-label={`${m.status === 'active' ? 'Disable' : 'Enable'} ${m.name || m.email}`} onClick={() => request({ member: m, kind: 'status', status: m.status === 'active' ? 'disabled' : 'active' })}>
              {m.status === 'active' ? 'Disable' : 'Enable'}
            </Button>
            <Button variant="ghost" size="xs" className="text-destructive" aria-label={`Remove ${m.name || m.email}`} onClick={() => request({ member: m, kind: 'remove' })}>
              Remove
            </Button>
          </span>
        ),
    },
  ];
  const copy = pending ? confirmCopy(pending, pending.member.id === me.user.id, orgName) : null;
  return (
    <section className="flex flex-col gap-2" aria-labelledby="members-title">
      <h2 id="members-title" className="text-base font-semibold">
        Members {members.data ? <span className="font-normal text-muted-foreground">· {members.data.items.length}</span> : null}
      </h2>
      <DataTable
        label="Members"
        columns={columns}
        rows={members.data?.items}
        loading={members.isPending}
        error={members.error}
        onRetry={() => void members.refetch()}
        getRowId={(m) => m.id}
        empty={<EmptyState icon={UsersIcon} title="No members" />}
      />
      <ConfirmDialog
        open={!!pending}
        onOpenChange={(o) => !o && setPending(null)}
        title={copy?.title ?? ''}
        description={copy?.description}
        confirmLabel={copy?.confirmLabel ?? 'Confirm'}
        pending={update.isPending || remove.isPending}
        onConfirm={() => pending && apply(pending)}
      />
    </section>
  );
}

function InvitesTable() {
  const invites = useQuery(invitesQuery());
  const revoke = useRevokeInvite();
  const gate = useGate('members:invite');
  const [revoking, setRevoking] = useState<InviteRow | null>(null);
  const columns: ColumnSpec<InviteRow>[] = [
    { id: 'email', header: 'Email', priority: 1, cell: (i) => <span className="font-medium">{i.email}</span> },
    { id: 'role', header: 'Role', priority: 2, cell: (i) => <span className="text-[13px]">{ROLE_LABEL[i.role]}</span> },
    { id: 'status', header: 'Status', priority: 2, cell: (i) => <Pill tone={INVITE_TONE[i.status]}>{i.status[0]!.toUpperCase() + i.status.slice(1)}</Pill> },
    { id: 'by', header: 'Invited by', cell: (i) => <span className="text-[13px] text-muted-foreground">{i.invitedBy?.email ?? '—'}</span> },
    { id: 'created', header: 'Created', cell: (i) => <span className="text-[13px] text-muted-foreground">{formatRelative(i.createdAt)}</span> },
    { id: 'expires', header: 'Expires', cell: (i) => <span className="text-[13px] text-muted-foreground">{i.status === 'accepted' ? `accepted ${formatRelative(i.acceptedAt)}` : formatDate(i.expiresAt)}</span> },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      priority: 2, // Revoke on phone cards too (same gap as the member cards, F4)
      cell: (i) =>
        i.status === 'pending' && !gate.disabled ? (
          <Button variant="ghost" size="xs" aria-label={`Revoke the invite for ${i.email}`} onClick={() => setRevoking(i)}>
            Revoke
          </Button>
        ) : null,
    },
  ];
  return (
    <section className="flex flex-col gap-2" aria-labelledby="invites-title">
      <h2 id="invites-title" className="text-base font-semibold">
        Invites
      </h2>
      <DataTable
        label="Invites"
        columns={columns}
        rows={invites.data?.items}
        loading={invites.isPending}
        error={invites.error}
        onRetry={() => void invites.refetch()}
        getRowId={(i) => i.id}
        empty={<EmptyState icon={MailIcon} title="No invites" description="Invite links you create show up here until they are accepted, revoked or expire." />}
      />
      <ConfirmDialog
        open={!!revoking}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke the invite for ${revoking?.email}?`}
        description="The link stops working at once."
        confirmLabel="Revoke invite"
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate(revoking!.id, { onSuccess: () => (notifySuccess('Invite revoked'), setRevoking(null)), onError: (err) => notifyError(err) })}
      />
    </section>
  );
}
