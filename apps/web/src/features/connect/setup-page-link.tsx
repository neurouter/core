import { ExternalLinkIcon, Share2Icon } from 'lucide-react';
import { CopyButton } from '@/components/code/copy-button';

/**
 * The public setup page of an environment (its MCP URL opened in a browser): how to add the server to Claude Code,
 * Claude, ChatGPT, Cursor or VS Code, readable without signing in. The one link to give the people who connect.
 */
export function SetupPageLink({ url, access, serverName }: { url: string; access: 'members' | 'customers'; serverName: string }) {
  const who = access === 'customers' ? 'your customers' : 'your team';
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-brand-muted/60 px-3 py-2.5">
      <div className="flex items-center gap-2 text-[13.5px] font-medium">
        <Share2Icon aria-hidden="true" className="size-4 text-primary" />
        Share with {who}
      </div>
      <p className="text-[12.5px] text-muted-foreground">
        A public page that shows how to add {serverName} to Claude Code, Claude, ChatGPT, Cursor or VS Code.{' '}
        {access === 'customers' ? 'Customers sign in with their own account; no Neurouter account needed.' : 'Only members of this organization can connect.'}
      </p>
      <div className="flex min-w-0 items-center gap-2">
        <a href={url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-primary hover:underline" aria-label={`Open the setup page for ${serverName}`}>
          {url}
        </a>
        <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12.5px] text-primary hover:underline">
          Open <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
        </a>
        <CopyButton value={url} ariaLabel="Copy the setup page link" variant="outline" size="icon-sm" />
      </div>
    </div>
  );
}
