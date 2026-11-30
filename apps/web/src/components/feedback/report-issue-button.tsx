import { useMemo } from 'react';
import { rootRouteId, useMatches, useRouter } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { BugIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { authConfigQueryOptions, meQueryOptions } from '@/features/auth/queries';
import { buildIssueUrl, staticSegments } from '@/lib/issue-url';

/**
 * Floating "Report an issue" link (bottom-right, every page incl. sign-in). Opens a prefilled new-issue page
 * (`AuthConfig.issueUrl`, i.e. NEUROUTER_ISSUE_URL; hidden when null/absent). Sits below modal overlays
 * (z-40 < z-50), is hidden while a dialog or the mobile nav sheet is open, and moves above sticky bottom action
 * bars (globals.css, lib/bottom-bar.ts), so it never covers their buttons.
 */
export function ReportIssueButton() {
  const { data: config } = useQuery(authConfigQueryOptions());
  // the cached /api/me only (never fetched here): the version is known once signed in, not on the login page
  const { data: me } = useQuery({ ...meQueryOptions(), enabled: false });
  const router = useRouter();
  const known = useMemo(() => staticSegments(Object.keys(router.routesByPath)), [router]);
  const route = useMatches({
    select: (matches) => {
      const last = matches[matches.length - 1];
      if (!last || last.routeId === rootRouteId || matches.some((m) => m.status === 'notFound')) return null;
      return last.fullPath as string;
    },
  });
  const href = buildIssueUrl(config?.issueUrl, {
    route,
    known,
    version: me?.instance.version,
    userAgent: typeof navigator === 'undefined' ? null : navigator.userAgent,
  });
  if (!href) return null;
  return (
    <aside aria-label="Feedback" data-slot="report-issue" className="fixed right-4 z-40 print:hidden">
      <Button
        variant="outline"
        size="sm"
        className="rounded-full bg-background shadow-md hover:bg-muted max-sm:size-9 max-sm:px-0 dark:bg-background dark:hover:bg-muted"
        nativeButton={false}
        render={<a href={href} target="_blank" rel="noopener noreferrer" aria-label="Report an issue" title="Report an issue" />}
      >
        <BugIcon aria-hidden="true" />
        <span className="max-sm:sr-only">Report an issue</span>
      </Button>
    </aside>
  );
}
