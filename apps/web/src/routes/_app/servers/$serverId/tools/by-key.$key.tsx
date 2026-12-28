import { createFileRoute, redirect } from '@tanstack/react-router';
import * as z from 'zod';
import { ErrorState } from '@/components/feedback/states';
import { toolByKeyQuery } from '@/features/tools/queries';

/**
 * A tool by its stable key (`operationId:getPet`): resolves the row in the server's latest build and redirects to it.
 * Links that must survive a publish (a new build means new tool ids) use this route.
 */
export const Route = createFileRoute('/_app/servers/$serverId/tools/by-key/$key')({
  validateSearch: z.object({ tab: z.string().optional().catch(undefined) }),
  beforeLoad: async ({ context, params, search }) => {
    const t = await context.queryClient.fetchQuery({ ...toolByKeyQuery(params.serverId, params.key), staleTime: 0 });
    throw redirect({ to: '/servers/$serverId/tools/$toolId', params: { serverId: params.serverId, toolId: t.id }, search: (search.tab ? { tab: search.tab } : {}) as never, replace: true });
  },
  errorComponent: ({ error }) => <ErrorState error={error} />,
});
