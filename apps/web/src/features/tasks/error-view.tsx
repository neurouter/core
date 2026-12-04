import { ERROR_CATALOG, type ErrorCode } from '@/contract';
import { cn } from '@/lib/utils';

/**
 * Labels of error codes the catalog does not name, or names for the agent rather than the operator. Codes the
 * console does not know yet fall back to the code in words, so a newer server never shows a blank.
 */
const EXTRA_LABELS: Record<string, string> = {
  // a newer server's code (GraphQL fixes): Neurouter itself failed, not the upstream API
  internal_error: 'Neurouter internal error (not the API)',
  // audit statuses and script statuses that travel as a code
  tool_error: 'Tool error',
  script_error: 'Script error',
  limit_exceeded: 'Script limit exceeded',
  rejected: 'Script rejected',
  cancelled: 'Cancelled',
  blocked: 'Blocked',
};

/** A readable label for an error code (catalog title, a known extra, or the code in words). */
export function errorCodeLabel(code: string | null | undefined): string {
  if (!code) return 'Error';
  if (EXTRA_LABELS[code]) return EXTRA_LABELS[code];
  const cat = (ERROR_CATALOG as Record<string, { title: string } | undefined>)[code as ErrorCode];
  if (cat) return cat.title;
  const words = code.replace(/[_-]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : 'Error';
}

/**
 * One failed call or script at a glance (P1-17): the error in words, its code, and the message the agent got.
 * `compact` clamps the message to two lines (timeline cards); the full text stays in the title attribute.
 */
export function ErrorLine({ code, message, compact = false, className }: { code?: string | null | undefined; message?: string | null | undefined; compact?: boolean; className?: string }) {
  return (
    <span className={cn('flex min-w-0 flex-col gap-0.5 text-[13px] text-destructive', className)}>
      <span className="flex flex-wrap items-center gap-1.5">
        <strong className="font-semibold">{errorCodeLabel(code)}</strong>
        {code ? <code className="rounded bg-destructive-muted px-1 font-mono text-[11.5px]">{code}</code> : null}
      </span>
      {message ? (
        <span className={cn('text-foreground/90 break-words', compact && 'line-clamp-2')} title={compact ? message : undefined}>
          {message}
        </span>
      ) : null}
    </span>
  );
}
