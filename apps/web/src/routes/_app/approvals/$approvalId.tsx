import { createFileRoute } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { CheckIcon, ClockIcon, XIcon } from 'lucide-react';
import type { ApprovalDetail } from '@/contract';
import { JsonViewer } from '@/components/code/json-viewer';
import { ErrorState, PageSkeleton } from '@/components/feedback/states';
import { useSetCrumbs } from '@/components/layout/crumbs';
import { PageHeader } from '@/components/layout/page-header';
import { EnvBadge, Pill, type Tone } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { approvalQuery, useDecideApproval } from '@/features/approvals/queries';
import { formatRelative } from '@/lib/format';
import { notifyError, notifySuccess } from '@/lib/notify';

export const Route = createFileRoute('/_app/approvals/$approvalId')({
  component: ApprovalPage,
});

const STATUS_TONE: Record<ApprovalDetail['status'], Tone> = { pending: 'warn', approved: 'ok', declined: 'err', expired: 'muted', cancelled: 'muted' };

/**
 * A batch approval (docs/approvals.md): an agent's script is paused before its first write; this page shows every
 * write it will make, and an eligible member approves or declines the whole batch. The agent resumes it itself.
 */
function ApprovalPage() {
  const { approvalId } = Route.useParams();
  const q = useQuery({ ...approvalQuery(approvalId), refetchInterval: (query) => (query.state.data?.status === 'pending' ? 10_000 : false) });
  const decide = useDecideApproval(approvalId);
  useSetCrumbs([{ label: 'Approvals' }, { label: approvalId }]);
  if (q.isPending) return <PageSkeleton />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const a = q.data;
  const act = (decision: 'approve' | 'decline') =>
    decide.mutate(
      { decision, planHash: a.planHash },
      { onSuccess: (r) => notifySuccess(decision === 'approve' ? (r.status === 'approved' ? 'Batch approved. The agent can resume the script now.' : 'Approval recorded.') : 'Batch declined. Nothing will change.'), onError: (e) => notifyError(e) },
    );
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={`Batch approval: ${a.writeCount} change${a.writeCount === 1 ? '' : 's'}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Pill tone={STATUS_TONE[a.status]} icon={a.status === 'approved' ? CheckIcon : a.status === 'pending' ? ClockIcon : XIcon}>
              {a.status}
            </Pill>
            {a.server ? <span>{a.server.name}</span> : null}
            {a.environment ? <EnvBadge slug={a.environment.slug} kind={a.environment.kind} /> : null}
            <span>
              asked by {a.requestedBy.name}
              {a.requestedBy.client ? ` (${a.requestedBy.client})` : ''} {formatRelative(a.createdAt)}
            </span>
            {a.status === 'pending' ? <span>· expires {formatRelative(a.expiresAt)}</span> : null}
          </span>
        }
        actions={
          a.canDecide ? (
            <div className="flex gap-2">
              <Button variant="outline" disabled={decide.isPending} onClick={() => act('decline')}>
                <XIcon /> Decline
              </Button>
              <Button disabled={decide.isPending} onClick={() => act('approve')}>
                <CheckIcon /> Approve batch
              </Button>
            </div>
          ) : null
        }
      />
      {!a.canDecide && a.why ? <p className="rounded-lg border bg-muted/40 p-3 text-[13.5px] text-muted-foreground">{a.why}</p> : null}
      {a.status !== 'pending' ? <p className="text-[13.5px] text-muted-foreground">Script: {a.script}{a.reason ? ` (${a.reason})` : ''}.</p> : null}
      <section className="flex flex-col gap-2 rounded-xl border bg-card p-4">
        <h2 className="text-base font-semibold">Why an approval</h2>
        <ul className="flex flex-col gap-1.5 text-[13.5px]">
          {a.requirements.map((r) => (
            <li key={r.policy}>
              <span className="font-mono">{r.policy}</span>: {r.message} Approver: <span className="font-mono">{r.approver}</span> ({r.approvals}/{r.quorum}, {r.assurance})
              {!r.canApprove && r.why ? <span className="text-muted-foreground"> · you can't: {r.why}</span> : null}
            </li>
          ))}
        </ul>
      </section>
      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4">
        <h2 className="text-base font-semibold">The writes in this batch</h2>
        <p className="text-[13.5px] text-muted-foreground">
          Approving lets the script make exactly these writes, in the counts shown. Any other write is refused. Writes run one by one; if one fails, the ones before it stay made.
        </p>
        <ol className="flex flex-col gap-3">
          {a.plan.map((p) => (
            <li key={p.n} className="flex flex-col gap-1.5 rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2 text-[13.5px]">
                <span className="font-mono font-medium">{p.tool}</span>
                {p.target ? <span>{p.target}</span> : null}
                <span className="font-mono text-muted-foreground">
                  {p.method} {p.path}
                </span>
                {p.count > 1 ? <Pill tone="info">×{p.count}</Pill> : null}
                {p.reversible ? <Pill tone="outline">reversible</Pill> : <Pill tone="warn">can't be undone</Pill>}
                {p.approval.length ? <Pill tone="brand">needs approval</Pill> : null}
              </div>
              {p.effect ? <p className="text-[13px] text-muted-foreground">{p.effect}</p> : null}
              <JsonViewer value={p.arguments} label="Arguments" />
            </li>
          ))}
        </ol>
      </section>
      {a.decisions.length ? (
        <section className="flex flex-col gap-2 rounded-xl border bg-card p-4">
          <h2 className="text-base font-semibold">Decisions</h2>
          <ul className="flex flex-col gap-1 text-[13.5px]">
            {a.decisions.map((d) => (
              <li key={d.recordHash}>
                {d.name} ({d.email}) {d.decision === 'approve' ? 'approved' : 'declined'} {formatRelative(d.at)} <span className="font-mono text-muted-foreground">#{d.recordHash.slice(0, 12)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
