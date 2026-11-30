import { useState } from 'react';
import type { ConnectConfig } from '@/contract';
import { CopyButton } from '@/components/code/copy-button';
import { Segmented } from '@/components/filters/segmented';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';

type ClientId = ConnectConfig['clients'][number]['id'];

/**
 * Client picker + the ready snippet from `servers.connect` (spec §17.2: the backend builds the
 * snippets; the UI never builds URLs). "Code mode only" swaps in `codeModeOnlySnippet`.
 */
export function ClientSnippet({ config, initialClient = 'claude-code', onClientChange, token }: { config: ConnectConfig; initialClient?: ClientId; onClientChange?: (c: ClientId) => void; /** A just-created key, filled in for the snippet's key placeholder. */ token?: string }) {
  const [client, setClient] = useState<ClientId>(config.clients.some((c) => c.id === initialClient) ? initialClient : (config.clients[0]?.id ?? 'claude-code'));
  const [codeOnly, setCodeOnly] = useState(false);
  const c = config.clients.find((x) => x.id === client) ?? config.clients[0];
  if (!c) return null;
  const raw = codeOnly ? c.codeModeOnlySnippet : c.snippet;
  const snippet = token ? withToken(raw, token) : raw;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          label="Client"
          size="sm"
          value={client}
          onChange={(v) => {
            setClient(v);
            onClientChange?.(v);
          }}
          options={config.clients.map((x) => ({ value: x.id, label: x.name }))}
        />
        <span className="flex items-center gap-2">
          <Switch id="code-only" checked={codeOnly} onCheckedChange={setCodeOnly} />
          <Label htmlFor="code-only" className="text-[13px] font-normal">
            Code mode only
          </Label>
        </span>
      </div>
      <div className="relative min-w-0">
        <pre aria-label={`${c.name} configuration`} className="overflow-x-auto rounded-lg border bg-muted/40 p-3 pr-12 font-mono text-[12.5px] leading-relaxed whitespace-pre">
          {snippet}
        </pre>
        <CopyButton value={snippet} ariaLabel={`Copy the ${c.name} snippet`} className="absolute top-2 right-2" variant="outline" size="icon-sm" />
      </div>
    </div>
  );
}

/** Key placeholders the backend (and the mocks) write into snippets: `<K>`, `${K}`, `${env:K}`, `$K`, VS Code's `${input:neurouter-key}`. */
const KEY_PLACEHOLDER = /<NEUROUTER_API_KEY>|\$\{(?:env:)?NEUROUTER_API_KEY\}|\$NEUROUTER_API_KEY\b|\$\{input:neurouter-key\}/g;

/** Fill a just-created key into a client snippet (servers.connect). */
export function withToken(snippet: string, token: string): string {
  return snippet.replace(KEY_PLACEHOLDER, () => token);
}
