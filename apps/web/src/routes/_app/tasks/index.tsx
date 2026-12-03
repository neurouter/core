import { createFileRoute, redirect } from '@tanstack/react-router';

/** Tasks were renamed Traces (0.6.6): old links keep working. */
export const Route = createFileRoute('/_app/tasks/')({
  beforeLoad: ({ location }) => {
    throw redirect({ to: '/traces', search: location.search as never, replace: true });
  },
});
