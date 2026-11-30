import { useQuery } from '@tanstack/react-query';
import { GaugeIcon } from 'lucide-react';
import type { PlanEntitlements } from '@/contract';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { entitlementsQueryOptions } from '@/features/auth/queries';

export type LimitedResource = keyof PlanEntitlements['limits'];

const NOUN: Record<LimitedResource, [string, string]> = {
  server: ['server', 'servers'],
  environment: ['environment besides mock', 'environments besides mock'],
  api_key: ['active API key', 'active API keys'],
  member: ['member (including pending invites)', 'members (including pending invites)'],
};

/** "1 server", "3 servers". */
export function countOf(resource: LimitedResource, n: number): string {
  return `${n} ${NOUN[resource][n === 1 ? 0 : 1]}`;
}

/** The plan's limit for a resource, and whether this organization has reached it (false while loading or unlimited). */
export function usePlanLimit(resource: LimitedResource) {
  const q = useQuery(entitlementsQueryOptions());
  const limit = q.data?.limits[resource];
  return { reached: !!limit && limit.used >= limit.limit, limit, plan: q.data?.plan ?? null, upgradeUrl: q.data?.upgradeUrl ?? null };
}

/** Shown before a create the plan would refuse (e.g. at the start of the import wizard): the limit, the count, the way out. */
export function PlanLimitAlert({ resource, action }: { resource: LimitedResource; action: string }) {
  const { reached, limit, plan, upgradeUrl } = usePlanLimit(resource);
  if (!reached || !limit) return null;
  const planName = plan ? `The ${plan} plan` : 'Your plan';
  return (
    <Alert role="status">
      <GaugeIcon />
      <AlertTitle>Plan limit reached</AlertTitle>
      <AlertDescription>
        {planName} includes {countOf(resource, limit.limit)}, and this organization has {limit.used}. Delete one to {action}
        {upgradeUrl ? (
          <>
            , or{' '}
            <a href={upgradeUrl} className="font-medium text-primary underline-offset-4 hover:underline" {...(upgradeUrl.startsWith('/') ? {} : { target: '_blank', rel: 'noopener noreferrer' })}>
              upgrade
            </a>
          </>
        ) : null}
        .
      </AlertDescription>
    </Alert>
  );
}
