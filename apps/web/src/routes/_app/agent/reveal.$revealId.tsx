import { createFileRoute } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { EyeIcon, TriangleAlertIcon } from 'lucide-react';
import { CopyButton } from '@/components/code/copy-button';
import { ErrorState, PageSkeleton } from '@/components/feedback/states';
import { useSetCrumbs } from '@/components/layout/crumbs';
import { PageHeader } from '@/components/layout/page-header';
import { Pill } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { keyRevealQuery, useRevealKey } from '@/features/admin-mcp/queries';
import { formatRelative } from '@/lib/format';
import { notifyError } from '@/lib/notify';

export const Route = createFileRoute('/_app/agent/reveal/$revealId')({ component: KeyRevealPage });

/**
 * An agent created an API key (docs/admin-mcp.md): its token is shown here once, to the user whose agent created it.
 * The agent itself never receives the token.
 */
function KeyRevealPage() {
  const { revealId } = Route.useParams();
  const q = useQuery(keyRevealQuery(revealId));
  const reveal = useRevealKey(revealId);
  useSetCrumbs([{ label: 'Agent' }, { label: 'New key' }]);
  if (q.isPending) return <PageSkeleton />;
  if (q.isError) return <ErrorState error={q.error} />;
  const r = q.data;
  const token = reveal.data?.token;
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <PageHeader
        title={`New API key: ${r.key.name}`}
        description={`${r.client ?? 'An agent'} created this key for ${r.key.server} / ${r.key.environment}. Scopes: ${r.key.scopes.join(', ')}.`}
      />
      {token ? (
        <section className="flex flex-col gap-2 rounded-xl border bg-card p-4">
          <p className="flex items-center gap-2 text-[13.5px] text-warning">
            <TriangleAlertIcon className="size-4" aria-hidden="true" /> Copy it now. It is not shown again, here or to the agent.
          </p>
          <div className="flex items-center gap-2">
            <code aria-label="API key secret" className="min-w-0 flex-1 truncate rounded-lg border bg-muted/40 px-3 py-2 font-mono text-[12.5px]">
              {token}
            </code>
            <CopyButton value={token} label="Copy" variant="outline" size="sm" />
          </div>
        </section>
      ) : r.status === 'available' ? (
        <section className="flex flex-col gap-2 rounded-xl border bg-card p-4">
          <p className="text-[13.5px] text-muted-foreground">
            The key <span className="font-mono">{r.key.displayPrefix}…</span> can be shown once. The link expires {formatRelative(r.expiresAt)}.
          </p>
          <div>
            <Button disabled={reveal.isPending} onClick={() => reveal.mutate(undefined, { onError: (e) => notifyError(e) })}>
              <EyeIcon /> Show the key once
            </Button>
          </div>
        </section>
      ) : (
        <p role="status" className="flex items-center gap-2 rounded-lg border bg-muted/40 p-3 text-[13.5px]">
          <Pill tone="muted">{r.status === 'revealed' ? 'Already shown' : 'Expired'}</Pill>
          {r.status === 'revealed' ? 'This key was already shown once. If you lost it, ask the agent to rotate the key.' : 'This link expired. Ask the agent to rotate the key.'}
        </p>
      )}
    </div>
  );
}
