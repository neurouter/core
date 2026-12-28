import { useState } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { CheckIcon, LockIcon } from 'lucide-react';
import { ErrorState, PageSkeleton } from '@/components/feedback/states';
import { useSetCrumbs } from '@/components/layout/crumbs';
import { PageHeader } from '@/components/layout/page-header';
import { EnvBadge, Pill } from '@/components/status/status';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { secretRequestQuery, useFulfilSecretRequest } from '@/features/admin-mcp/queries';
import { ApiError } from '@/lib/api-client';
import { formatRelative } from '@/lib/format';

export const Route = createFileRoute('/_app/agent/secret/$requestId')({ component: SecretRequestPage });

/**
 * An agent asked for a secret (docs/admin-mcp.md, `request_secret`): the user types the value here, with their own
 * session; it is stored encrypted and the agent only ever gets the `secret:<name>` reference.
 */
function SecretRequestPage() {
  const { requestId } = Route.useParams();
  const q = useQuery(secretRequestQuery(requestId));
  const save = useFulfilSecretRequest(requestId);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  useSetCrumbs([{ label: 'Agent' }, { label: 'Secret' }]);
  if (q.isPending) return <PageSkeleton />;
  if (q.isError) return <ErrorState error={q.error} />;
  const r = q.data;
  const done = r.status === 'set' || save.isSuccess;
  return (
    <div className="flex max-w-xl flex-col gap-4">
      <PageHeader
        title={`Enter ${r.name}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span>
              {r.client ?? 'An agent'} needs a secret for {r.server.name}
            </span>
            <EnvBadge slug={r.environment.slug} kind={r.environment.kind} />
            <span>in {r.organization.name}</span>
          </span>
        }
      />
      {done ? (
        <p role="status" className="flex items-center gap-2 rounded-lg border bg-card p-3 text-[13.5px]">
          <CheckIcon className="size-4 text-success" aria-hidden="true" /> Saved. Tell the agent to continue: it uses <code className="font-mono">{r.ref}</code> and never sees the value.
        </p>
      ) : r.status === 'expired' ? (
        <p role="status" className="rounded-lg border bg-muted/40 p-3 text-[13.5px]">
          This request expired. Ask the agent to request the secret again.
        </p>
      ) : (
        <form
          className="flex flex-col gap-3 rounded-xl border bg-card p-4"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            save.mutate({ environmentId: r.environment.id, name: r.name, value }, { onSuccess: () => setValue(''), onError: (err) => setError(err instanceof ApiError ? (err.detail ?? err.title) : 'Could not save the secret') });
          }}
        >
          <p className="flex items-center gap-2 text-[13.5px] text-muted-foreground">
            <LockIcon className="size-4" aria-hidden="true" /> Stored encrypted in Neurouter. The agent never receives it. Expires {formatRelative(r.expiresAt)}.
          </p>
          <p className="text-[13.5px] text-muted-foreground">
            Neurouter sends it to <code className="font-mono text-foreground">{r.environment.baseUrl}</code>. Check that this is the API you expect before you save.
          </p>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="secret-value">{r.name}</Label>
            <Input id="secret-value" type="password" autoComplete="off" required value={value} onChange={(e) => setValue(e.target.value)} className="font-mono" />
          </div>
          {error ? (
            <p role="alert" className="text-[13.5px] text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            <Button type="submit" disabled={!value || save.isPending}>
              Save secret
            </Button>
            <Pill tone="outline">{r.ref}</Pill>
          </div>
        </form>
      )}
    </div>
  );
}
