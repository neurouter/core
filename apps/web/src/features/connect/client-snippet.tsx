import { useState } from 'react';
import type { ConnectConfig } from '@/contract';
import { CopyButton } from '@/components/code/copy-button';
import { Segmented } from '@/components/filters/segmented';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';

type ClientId = ConnectConfig['clients'][number]['id'];
export type ConnectAuthMode = 'sign-in' | 'api-key';

/** The clients a mode can offer: sign-in needs a client that runs the browser flow (not plain HTTP); a key needs one that sends headers (not the Claude or ChatGPT connectors). */
export function clientsFor(config: ConnectConfig, mode: ConnectAuthMode): ConnectConfig['clients'] {
  return mode === 'sign-in' ? config.clients.filter((c) => c.signInSnippet !== null) : config.clients.filter((c) => c.apiKey);
}

/** The snippet to show: sign-in snippets carry no key; API-key snippets carry the key placeholder (or the key). */
export function snippetFor(c: ConnectConfig['clients'][number], mode: ConnectAuthMode, codeOnly: boolean): string {
  if (mode === 'sign-in') return (codeOnly ? (c.signInCodeModeOnlySnippet ?? c.signInSnippet) : c.signInSnippet) ?? '';
  return codeOnly ? c.codeModeOnlySnippet : c.snippet;
}

/**
 * Client picker + the ready snippet from `servers.connect` (spec §17.2: the backend builds the
 * snippets; the UI never builds URLs). "Code mode only" swaps in the code-mode-only variant.
 * `mode` picks browser sign-in (no key, the default) or an API key; a just-created `token` always means the key.
 */
export function ClientSnippet({ config, initialClient = 'claude-code', onClientChange, token, mode: modeProp = 'sign-in' }: { config: ConnectConfig; initialClient?: ClientId; onClientChange?: (c: ClientId) => void; /** A just-created key, filled in for the snippet's key placeholder. */ token?: string; mode?: ConnectAuthMode }) {
  const mode: ConnectAuthMode = token ? 'api-key' : modeProp;
  const clients = clientsFor(config, mode);
  const [picked, setPicked] = useState<ClientId>(initialClient);
  const [codeOnly, setCodeOnly] = useState(false);
  const c = clients.find((x) => x.id === picked) ?? clients[0];
  if (!c) return null;
  // the connectors take a URL only: no code-mode-only variant
  const codeOnlyAvailable = config.summary.codeMode && (mode === 'api-key' || c.signInCodeModeOnlySnippet !== null);
  const raw = snippetFor(c, mode, codeOnly && codeOnlyAvailable);
  const snippet = token ? withToken(raw, token) : raw;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          label="Client"
          size="sm"
          value={c.id}
          onChange={(v) => {
            setPicked(v);
            onClientChange?.(v);
          }}
          options={clients.map((x) => ({ value: x.id, label: x.name }))}
        />
        {/* only where code mode is on: a code-only client would get no tools at all otherwise */}
        {codeOnlyAvailable ? (
          <span className="flex items-center gap-2">
            <Switch id="code-only" checked={codeOnly} onCheckedChange={setCodeOnly} />
            <Label htmlFor="code-only" className="text-[13px] font-normal">
              Code mode only
            </Label>
          </span>
        ) : null}
      </div>
      {/* On phones the copy button gets its own row: over the snippet it would cover long lines as they scroll. */}
      <div className="relative flex min-w-0 flex-col gap-2">
        <CopyButton value={snippet} ariaLabel={`Copy the ${c.name} snippet`} className="self-end sm:absolute sm:top-2 sm:right-2" variant="outline" size="icon-sm" />
        <pre aria-label={`${c.name} configuration`} className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-[12.5px] leading-relaxed whitespace-pre sm:pr-12">
          {snippet}
        </pre>
      </div>
      {c.steps ? (
        <ol className="flex list-decimal flex-col gap-1 pl-5 text-[13px]">
          {c.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      ) : mode === 'sign-in' ? (
        <p className="text-[12.5px] text-muted-foreground">
          {c.id === 'claude-code' ? 'Then run /mcp in Claude Code: ' : 'When the client connects, '}a browser window opens to sign in{config.access === 'customers' ? ' with the API account' : ' with your Neurouter account'}. No key to copy or store.
        </p>
      ) : null}
    </div>
  );
}

/** Key placeholders the backend (and the mocks) write into snippets: `<K>`, `${K}`, `${env:K}`, `$K`, VS Code's `${input:neurouter-key}`. */
const KEY_PLACEHOLDER = /<NEUROUTER_API_KEY>|\$\{(?:env:)?NEUROUTER_API_KEY\}|\$NEUROUTER_API_KEY\b|\$\{input:neurouter-key\}/g;

/** Fill a just-created key into a client snippet (servers.connect). */
export function withToken(snippet: string, token: string): string {
  return snippet.replace(KEY_PLACEHOLDER, () => token);
}
