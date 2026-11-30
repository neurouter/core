import { Link, Outlet, createRootRouteWithContext } from '@tanstack/react-router';
import { FileQuestionIcon } from 'lucide-react';
import type { RouterContext } from '@/app/route-guards';
import { ReportIssueButton } from '@/components/feedback/report-issue-button';
import { EmptyState } from '@/components/feedback/states';
import { Button } from '@/components/ui/button';

export function NotFound() {
  return (
    <div className="mx-auto w-full max-w-xl px-4 py-16">
      <EmptyState icon={FileQuestionIcon} title="Page not found" description="The page you're looking for doesn't exist or has moved." action={<Button render={<Link to="/" />}>Go home</Button>} />
    </div>
  );
}

function RootLayout() {
  return (
    <>
      <Outlet />
      <ReportIssueButton />
    </>
  );
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  notFoundComponent: NotFound,
});
