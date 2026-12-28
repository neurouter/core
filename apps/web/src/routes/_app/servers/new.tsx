import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as z from 'zod';
import { AlertCircleIcon, CheckIcon, CircleDashedIcon, FileUpIcon, LoaderCircleIcon, SparklesIcon, XIcon } from 'lucide-react';
import { api, readinessBand, SAMPLE_SPEC_URL, SPEC_MAX_BYTES, type EnvironmentCreate, type LintRule, type SpecPreview, type UpstreamAuthIn } from '@/contract';
import { guard } from '@/app/route-guards';
import { GatedButton, useGate } from '@/components/app/gated';
import { ButtonTabs } from '@/components/app/link-tabs';
import { CodeView } from '@/components/code/code-view';
import { FileDrop } from '@/components/code/file-drop';
import { ErrorState } from '@/components/feedback/states';
import { bottomBarRef } from '@/lib/bottom-bar';
import { useSetCrumbs } from '@/components/layout/crumbs';
import { PageHeader } from '@/components/layout/page-header';
import { Pill, SpecKindBadge, WriteBadge, specFormatLabel } from '@/components/status/status';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Textarea } from '@/components/ui/textarea';
import { TestResultStatus } from '@/features/environments/test-result';
import { runQuery } from '@/features/evals/queries';
import { BAND_LABEL } from '@/features/readiness/score';
import { ModeRecommendation } from '@/features/readiness/mode-recommendation';
import { ScoreRing } from '@/features/readiness/score-ring';
import { PlanLimitAlert, usePlanLimit } from '@/features/plan/plan-limit';
import { retryWhileCompiling } from '@/features/servers/preview-wait';
import { isValidSlug, slugify } from '@/features/servers/slug';
import { useMe } from '@/hooks/use-me';
import { useNow } from '@/hooks/use-now';
import { ApiError, apiFetch } from '@/lib/api-client';
import { formatDuration, formatNumber } from '@/lib/format';
import { notifyError } from '@/lib/notify';
import { readStorage, writeStorage } from '@/lib/storage';
import { cn } from '@/lib/utils';

const STEPS = ['source', 'compile', 'tools', 'environment', 'readiness'] as const;
type Step = (typeof STEPS)[number];

const search = z.object({
  step: z.enum(STEPS).optional().catch(undefined),
  draft: z.string().optional().catch(undefined),
  tab: z.enum(['url', 'upload', 'paste', 'graphql', 'mcp']).optional().catch(undefined),
  sample: z.coerce.number().optional().catch(undefined),
  /** Created server and its quick-eval run (step 5), so a refresh resumes. */
  server: z.string().optional().catch(undefined),
  run: z.string().optional().catch(undefined),
});

export const Route = createFileRoute('/_app/servers/new')({
  validateSearch: search,
  beforeLoad: guard(['servers:write']),
  staticData: { crumbs: ['Import a spec'] },
  component: ImportWizard,
});

/** The bundled sample (fictional Acme Orders API): the server answers this URL from its bundled copy. */
export const SAMPLE_URL = SAMPLE_SPEC_URL;

const draftQuery = (id: string) => ({
  queryKey: ['spec-preview', id] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => apiFetch(api.specs.draft, { params: { id }, signal }),
  refetchInterval: (q: { state: { data?: SpecPreview } }) => (q.state.data && q.state.data.status === 'compiling' ? 400 : false),
});

/** Wizard environment draft, kept in sessionStorage per preview (the API has no place for it before the server exists). */
type EnvDraft = {
  add: boolean;
  slug: string;
  kind: 'dev' | 'qa' | 'prod';
  baseUrl: string;
  authType: 'none' | 'header' | 'bearer' | 'basic' | 'oauth_passthrough';
  headerName: string;
  /** Basic auth username (the password is `secretRef`). */
  username?: string;
  secretRef: string;
  /** The base URL whose Test connection passed in this step. */
  testedOk?: string;
};
const envKey = (draft: string) => `neurouter-console-wizard-env-${draft}`;
const DEFAULT_ENV: EnvDraft = { add: false, slug: 'dev', kind: 'dev', baseUrl: '', authType: 'header', headerName: 'X-Api-Key', secretRef: '' };

/**
 * The environment step's starting point from what the import already knows (`SpecPreview.environmentHint`).
 * A GraphQL endpoint was just introspected from the server, so it is a live upstream: the environment starts
 * ON with its origin and the introspection header (a reference, or just the header name for a literal value).
 * An OpenAPI `servers[0].url` is only a declaration (often production or a placeholder): it fills the base
 * URL and the credential type the spec's security schemes ask for, but adding the environment stays opt-in.
 */
export function envDraftFromHint(h: SpecPreview['environmentHint']): EnvDraft {
  if (!h) return DEFAULT_ENV;
  const env: EnvDraft = { ...DEFAULT_ENV, baseUrl: h.baseUrl };
  // a query-parameter key has no form in this step: the default stays
  const a0 = h.auth;
  const auth = a0 && a0.type !== 'query' ? { ...a0, type: a0.type } : null;
  const withAuth = (a: NonNullable<typeof auth>): EnvDraft => ({ ...env, authType: a.type, headerName: a.type === 'header' ? a.headerName : DEFAULT_ENV.headerName, secretRef: a.secretRef ?? '' });
  // an MCP server whose tools were just listed is a live upstream too: the environment starts ON at its URL
  if (h.source === 'mcp_server') return auth ? { ...withAuth(auth), add: true } : { ...env, add: true, authType: 'none' };
  if (h.source !== 'graphql_endpoint') return auth ? withAuth(auth) : env;
  if (!auth) return { ...env, add: true, authType: 'none' };
  return { ...withAuth(auth), add: true };
}

/** The wizard's environment draft: what the user changed (sessionStorage) over the import's prefill. */
function loadEnvDraft(preview: SpecPreview): EnvDraft {
  const base = envDraftFromHint(preview.environmentHint);
  try {
    return { ...base, ...(JSON.parse(readStorage(envKey(preview.id)) ?? '{}') as Partial<EnvDraft>) };
  } catch {
    return base;
  }
}

export function toEnvironmentCreate(e: EnvDraft): EnvironmentCreate[] {
  if (!e.add || !e.baseUrl) return [];
  const auth: UpstreamAuthIn =
    e.authType === 'none' ? { type: 'none' } : e.authType === 'bearer' ? { type: 'bearer', secretRef: e.secretRef } : e.authType === 'basic' ? { type: 'basic', username: (e.username ?? '').trim(), secretRef: e.secretRef } : e.authType === 'header' ? { type: 'header', headerName: e.headerName, secretRef: e.secretRef } : { type: 'oauth_passthrough', mode: 'broker', scopes: [] };
  return [{ slug: e.slug, kind: e.kind, baseUrl: e.baseUrl, auth }];
}

const STEP_LABEL: Record<Step, [string, string]> = {
  source: ['Source', 'URL, file or paste'],
  compile: ['Compile', 'Parse and validate'],
  tools: ['Tools', 'Rename, hide, review'],
  environment: ['Environment', 'Base URL and credentials'],
  readiness: ['Readiness', 'Score how well agents do'],
};

function ImportWizard() {
  const s = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const step: Step = s.draft ? (s.step ?? 'compile') : 'source';
  const preview = useQuery({ ...draftQuery(s.draft ?? ''), enabled: !!s.draft });
  const title = preview.data?.name ?? preview.data?.title ?? null;
  useSetCrumbs([{ label: 'Import a spec', to: '/servers/new' }, ...(title ? [{ label: title }] : [])]);
  const go = (next: Step, extra: Record<string, string | undefined> = {}) => void navigate({ search: (p) => ({ ...p, step: next, ...extra }) });
  const idx = STEPS.indexOf(step);
  const sub = (st: Step): string => {
    const pv = preview.data;
    if (!pv) return STEP_LABEL[st][1];
    if (st === 'source') return pv.format ? `${specFormatLabel(pv.format)} ${pv.kind === 'graphql' ? 'schema' : 'file'}` : STEP_LABEL.source[1];
    if (st === 'compile' && pv.status === 'failed') return 'Failed';
    if (st === 'compile' && pv.status === 'ready') return `${pv.operationCount} operations, ${pv.diagnostics.filter((d) => d.severity === 'error').length} errors`;
    if (st === 'tools' && idx > 2) return `${pv.tools.filter((t) => !t.hidden).length} exposed, ${pv.counts.hiddenByDefault} hidden`;
    return STEP_LABEL[st][1];
  };
  if (preview.isError && s.draft) {
    return (
      <>
        <PageHeader title="Import a spec" />
        <ErrorState error={preview.error} />
        <Button className="self-start" render={<Link to="/servers/new" />} nativeButton={false}>
          Start again
        </Button>
      </>
    );
  }
  return (
    <div className="-mx-4 -mt-6 -mb-10 flex min-h-[calc(100svh-3.5rem)] flex-col md:-mx-8 md:flex-row">
      {/* step rail: left column ≥ 768 px, a top progress bar below (spec §10) */}
      <nav aria-label="Import steps" className="hidden shrink-0 bg-brand-muted px-5 py-7 md:block md:w-[260px]">
        <ol className="flex flex-col gap-1.5">
          {STEPS.map((st, i) => {
            const state = i < idx ? 'done' : i === idx ? 'now' : 'next';
            return (
              <li key={st} aria-current={state === 'now' ? 'step' : undefined} className={cn('flex items-start gap-3 rounded-[10px] px-3 py-2.5', state === 'now' && 'bg-card ring-1 ring-brand-border')}>
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold',
                    state === 'done' ? 'bg-primary text-primary-foreground' : state === 'now' ? 'border-2 border-primary bg-card text-primary' : 'border border-brand-border bg-card',
                  )}
                >
                  {state === 'done' ? <CheckIcon className="size-3.5" /> : state === 'now' ? i + 1 : ''}
                </span>
                <span className="flex flex-col">
                  <span className="font-semibold">
                    <span className="sr-only">Step {i + 1}: </span>
                    {STEP_LABEL[st][0]}
                    {state === 'done' ? <span className="sr-only"> (done)</span> : null}
                  </span>
                  <span className="text-[12.5px] text-muted-foreground">{sub(st)}</span>
                </span>
              </li>
            );
          })}
        </ol>
      </nav>
      <div className="border-b px-4 py-3 md:hidden">
        <div className="mb-1.5 flex justify-between text-[13px]">
          <span className="font-semibold">{STEP_LABEL[step][0]}</span>
          <span className="text-muted-foreground">
            Step {idx + 1} of {STEPS.length}
          </span>
        </div>
        <Progress value={((idx + 1) / STEPS.length) * 100} aria-label={`Step ${idx + 1} of ${STEPS.length}`} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {step === 'source' ? <SourceStep onCompiled={(id) => go('compile', { draft: id })} /> : null}
        {step !== 'source' && !preview.data ? <div className="p-8 text-muted-foreground">Loading the import…</div> : null}
        {step === 'compile' && preview.data ? <CompileStep preview={preview.data} onBack={() => void navigate({ search: {} })} onNext={() => go('tools')} /> : null}
        {step === 'tools' && preview.data ? <ToolsStep preview={preview.data} onBack={() => go('compile')} onNext={() => go('environment')} /> : null}
        {step === 'environment' && preview.data ? <EnvironmentStep preview={preview.data} onBack={() => go('tools')} onNext={() => go('readiness')} /> : null}
        {step === 'readiness' && preview.data ? <ReadinessStep preview={preview.data} serverId={s.server} runId={s.run} onBack={() => go('environment')} onState={(extra) => go('readiness', extra)} /> : null}
      </div>
    </div>
  );
}

/* ================================================================== shell */

function StepBody({ title, description, children, errors }: { title: string; description?: React.ReactNode; children: React.ReactNode; errors?: string[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (errors?.length) ref.current?.focus();
  }, [errors?.length]);
  return (
    <div className="flex flex-1 flex-col gap-5 px-4 py-6 md:px-8 md:py-7">
      <PageHeader title={title} description={description} />
      {errors?.length ? (
        <div ref={ref} tabIndex={-1} role="alert" className="rounded-lg border border-destructive/40 bg-destructive-muted p-3 text-[13.5px] outline-none">
          <strong>Fix these before you continue:</strong>
          <ul className="mt-1 list-disc pl-5">
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {children}
    </div>
  );
}

function StepFooter({ step, onBack, next }: { step: number; onBack?: () => void; next: React.ReactNode }) {
  return (
    <footer ref={bottomBarRef} data-bottom-bar className="sticky bottom-0 flex items-center gap-2.5 border-t bg-background px-4 py-3 md:px-8">
      <span className="flex-1 text-[13px] text-muted-foreground">
        Step {step} of {STEPS.length}
      </span>
      {onBack ? (
        <Button variant="outline" size="lg" onClick={onBack}>
          Back
        </Button>
      ) : null}
      {next}
    </footer>
  );
}

/* ================================================================== step 1: source */

const FETCH_MESSAGES: Record<string, string> = {
  unreachable: 'The URL did not respond. Check that it is reachable from the Neurouter server.',
  too_large: 'The spec is too large to import.',
  not_a_spec: 'The URL returned something that is not an OpenAPI 3.x or GraphQL document.',
  blocked_host: 'That host is blocked: private networks and cloud metadata addresses are not allowed.',
  unauthorized: 'The GraphQL endpoint refused the request (401/403). Add an Authorization header and try again.',
  introspection_disabled: 'The GraphQL endpoint has introspection turned off. Paste or upload the SDL or an introspection JSON instead.',
  not_graphql: 'The URL did not answer like a GraphQL endpoint. Check the URL (usually it ends in /graphql).',
};

/** Reasons whose server `detail` says what actually happened (an HTTP status, a size, a network error): shown as is. */
const DETAIL_FIRST = new Set(['unreachable', 'too_large', 'upstream_status']);

const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

export function sourceErrorMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Something went wrong. Try again.';
  if (err.code === 'spec_fetch_failed') {
    const reason = err.reason ?? '';
    // "The spec URL answered 404" says more than a generic "did not respond" (0.5.0 staging)
    if (err.detail && (DETAIL_FIRST.has(reason) || !FETCH_MESSAGES[reason])) return reason === 'unreachable' ? `${sentence(err.detail)} Check the URL and that the Neurouter server can reach it.` : sentence(err.detail);
    return FETCH_MESSAGES[reason] ?? err.title;
  }
  if (err.code === 'spec_unsupported') return err.detail ?? 'Unsupported spec. Use OpenAPI 3.x or Swagger 2.0.';
  if (err.isDemoReadOnly) return err.detail ?? 'The demo imports the sample spec only.';
  const diags = diagnosticsOf(err);
  if (diags.length) return [err.detail ?? err.title, ...diags.slice(0, 3).map((d) => d.message)].map(sentence).join(' ');
  return err.detail ?? err.title;
}

/** The `diagnostics` problem extension (422 spec_invalid) with a message each. */
function diagnosticsOf(err: ApiError): { message: string }[] {
  const d = err.extensions.diagnostics;
  return Array.isArray(d) ? d.filter((x): x is { message: string } => !!x && typeof (x as { message?: unknown }).message === 'string') : [];
}

function SourceStep({ onCompiled }: { onCompiled: (previewId: string) => void }) {
  const s = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const [tab, setTab] = useState<'url' | 'upload' | 'paste' | 'graphql' | 'mcp'>(s.tab ?? 'url');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpHeaderName, setMcpHeaderName] = useState('Authorization');
  const [mcpHeaderValue, setMcpHeaderValue] = useState('');
  const [url, setUrl] = useState(s.sample ? SAMPLE_URL : '');
  const [gqlUrl, setGqlUrl] = useState('');
  const [gqlHeaderName, setGqlHeaderName] = useState('Authorization');
  const [gqlHeaderValue, setGqlHeaderValue] = useState('');
  const [paste, setPaste] = useState('');
  const [file, setFile] = useState<{ name: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: (source: { url: string } | { content: string; filename?: string } | { graphqlEndpoint: string; headers?: { name: string; value: string }[] } | { mcpUrl: string; headers?: { name: string; value: string }[] }) => apiFetch(api.specs.preview, { body: { source } }),
    onSuccess: (r) => onCompiled(r.previewId),
    onError: (err) => setError(sourceErrorMessage(err)),
  });
  const submit = (e?: React.FormEvent) => {
    e?.preventDefault();
    setError(null);
    if (tab === 'url') create.mutate({ url: url.trim() });
    else if (tab === 'graphql') create.mutate({ graphqlEndpoint: gqlUrl.trim(), ...(gqlHeaderName.trim() && gqlHeaderValue ? { headers: [{ name: gqlHeaderName.trim(), value: gqlHeaderValue }] } : {}) });
    else if (tab === 'mcp') create.mutate({ mcpUrl: mcpUrl.trim(), ...(mcpHeaderName.trim() && mcpHeaderValue ? { headers: [{ name: mcpHeaderName.trim(), value: mcpHeaderValue }] } : {}) });
    else if (tab === 'upload' && file) create.mutate({ content: file.content, filename: file.name });
    else if (tab === 'paste') create.mutate({ content: paste });
  };
  const ready = tab === 'url' ? /^https?:\/\/.+/.test(url.trim()) : tab === 'graphql' ? /^https?:\/\/.+/.test(gqlUrl.trim()) : tab === 'mcp' ? /^https?:\/\/.+/.test(mcpUrl.trim()) : tab === 'upload' ? !!file : paste.trim().length > 0;
  // the plan's server limit, before any step (0.5.3: it surfaced only as a 403 after all five steps)
  const atLimit = usePlanLimit('server').reached;
  return (
    <>
      <StepBody title="Import a spec" description="Neurouter compiles an OpenAPI 3.x or GraphQL spec into MCP tools. Nothing calls your API until you add an environment.">
        <PlanLimitAlert resource="server" action="import another" />
        <ButtonTabs
          label="Source"
          value={tab}
          onChange={(v) => {
            setTab(v);
            setError(null);
            void navigate({ search: (p) => ({ ...p, tab: v }), replace: true });
          }}
          tabs={[
            { value: 'url', label: 'URL' },
            { value: 'upload', label: 'Upload' },
            { value: 'paste', label: 'Paste' },
            { value: 'graphql', label: 'GraphQL endpoint' },
            { value: 'mcp', label: 'MCP server' },
          ]}
        />
        <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        <form id="source-form" onSubmit={submit} className="flex max-w-2xl flex-col gap-3">
          {tab === 'url' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="spec-url">Spec URL</Label>
              <Input id="spec-url" type="url" inputMode="url" placeholder="https://api.example.com/openapi.yaml" value={url} onChange={(e) => setUrl(e.target.value)} aria-describedby={error ? 'source-error' : undefined} aria-invalid={error ? true : undefined} />
              <p className="text-[12.5px] text-muted-foreground">OpenAPI 3.0 or 3.1 (Swagger 2.0 is converted), YAML or JSON.</p>
            </div>
          ) : null}
          {tab === 'graphql' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="gql-url">GraphQL endpoint</Label>
              <Input id="gql-url" type="url" placeholder="https://api.example.com/graphql" value={gqlUrl} onChange={(e) => setGqlUrl(e.target.value)} />
              <p className="text-[12.5px] text-muted-foreground">Neurouter runs one introspection query from the server. Upstream credentials for tool calls are set later, per environment.</p>
              <div className="mt-2 flex flex-wrap gap-3">
                <div className="flex min-w-40 flex-col gap-1.5">
                  <Label htmlFor="gql-header-name">Header (optional)</Label>
                  <Input id="gql-header-name" placeholder="Authorization" value={gqlHeaderName} onChange={(e) => setGqlHeaderName(e.target.value)} />
                </div>
                <div className="flex min-w-64 flex-1 flex-col gap-1.5">
                  <Label htmlFor="gql-header-value">Value</Label>
                  <Input id="gql-header-value" type="password" autoComplete="off" placeholder="Bearer …" value={gqlHeaderValue} onChange={(e) => setGqlHeaderValue(e.target.value)} />
                </div>
              </div>
              <p className="text-[12.5px] text-muted-foreground">Sent with the introspection request only; never stored.</p>
            </div>
          ) : null}
          {tab === 'mcp' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-url">MCP server URL</Label>
              <Input id="mcp-url" type="url" inputMode="url" placeholder="https://mcp.example.com/mcp" value={mcpUrl} onChange={(e) => setMcpUrl(e.target.value)} />
              <p className="text-[12.5px] text-muted-foreground">
                An existing remote MCP server (streamable HTTP or the older HTTP+SSE transport). Neurouter lists its tools once from the server; agents then reach them through Neurouter, with its policies, approvals and audit. Local (stdio) servers are not supported.
              </p>
              <div className="mt-2 flex flex-wrap gap-3">
                <div className="flex min-w-40 flex-col gap-1.5">
                  <Label htmlFor="mcp-header-name">Header (optional)</Label>
                  <Input id="mcp-header-name" placeholder="Authorization" value={mcpHeaderName} onChange={(e) => setMcpHeaderName(e.target.value)} />
                </div>
                <div className="flex min-w-64 flex-1 flex-col gap-1.5">
                  <Label htmlFor="mcp-header-value">Value</Label>
                  <Input id="mcp-header-value" type="password" autoComplete="off" placeholder="Bearer …" value={mcpHeaderValue} onChange={(e) => setMcpHeaderValue(e.target.value)} />
                </div>
              </div>
              <p className="text-[12.5px] text-muted-foreground">Sent with the tool listing only; never stored. A server that signs in with OAuth offers a sign-in link instead.</p>
            </div>
          ) : null}
          {tab === 'upload' ? <FileDrop accept=".yaml,.yml,.json,.graphql,.gql" maxBytes={SPEC_MAX_BYTES} file={file} onFile={(f) => setFile(f)} onError={setError} /> : null}
          {tab === 'paste' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="spec-paste">Spec</Label>
              <Textarea id="spec-paste" rows={12} className="font-mono text-[12.5px]" placeholder={'openapi: 3.1.0\ninfo:\n  title: My API\npaths: …'} value={paste} onChange={(e) => setPaste(e.target.value)} />
            </div>
          ) : null}
          {error ? (
            <Alert variant="destructive" id="source-error">
              <AlertCircleIcon />
              <AlertTitle>Could not import the spec</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <button
            type="button"
            disabled={atLimit}
            className="inline-flex items-center gap-1.5 self-start text-[13.5px] font-medium text-primary hover:underline disabled:pointer-events-none disabled:opacity-50"
            onClick={() => {
              setTab('url');
              setUrl(SAMPLE_URL);
              setError(null);
              create.mutate({ url: SAMPLE_URL });
            }}
          >
            <SparklesIcon aria-hidden="true" className="size-4" /> Try the sample: Acme Orders API (fictional)
          </button>
        </form>
        </div>
      </StepBody>
      <StepFooter
        step={1}
        next={
          <GatedButton cap="servers:write" demoOp="specs.preview" size="lg" type="submit" form="source-form" disabled={!ready || create.isPending || atLimit}>
            {create.isPending ? <LoaderCircleIcon className="animate-spin" /> : <FileUpIcon />}
            {create.isPending ? (tab === 'url' ? 'Fetching the spec…' : tab === 'graphql' ? 'Introspecting…' : tab === 'mcp' ? 'Listing tools…' : 'Uploading…') : tab === 'url' || tab === 'graphql' ? 'Fetch and compile' : tab === 'mcp' ? 'List tools and compile' : 'Compile'}
          </GatedButton>
        }
      />
    </>
  );
}

/* ================================================================== step 2: compile */

/** What the import found about an MCP server: protocol, and a sign-in link when it lists tools only after OAuth. */
function McpPreviewNote({ mcp }: { mcp: NonNullable<SpecPreview['mcp']> }) {
  return (
    <div className="flex max-w-2xl flex-col gap-2 rounded-xl border p-3 text-[13.5px]">
      {mcp.probe ? (
        <p>
          MCP protocol {mcp.probe.protocolVersion} over {mcp.probe.transport === 'sse' ? 'HTTP+SSE (deprecated)' : 'streamable HTTP'}
          {mcp.probe.serverInfo?.name ? <> &middot; {mcp.probe.serverInfo.title ?? mcp.probe.serverInfo.name}</> : null}
        </p>
      ) : null}
      {mcp.auth.authorizeUrl && !mcp.auth.connected ? (
        <p>
          This server lists its tools only after you sign in{mcp.auth.issuer ? <> at {mcp.auth.issuer}</> : null}.{' '}
          <a className="font-medium text-primary hover:underline" href={mcp.auth.authorizeUrl}>
            Sign in and list the tools
          </a>
        </p>
      ) : null}
      {mcp.auth.kind === 'token' ? <p>This server needs a key or token: go back and add it as a header.</p> : null}
      {mcp.error ? <p className="text-destructive">{mcp.error}</p> : null}
    </div>
  );
}

function useDraftUpdate(previewId: string) {
  const qc = useQueryClient();
  return useMutation({
    // a preview still compiling on another replica: show its progress (the draft query polls it) and retry once it settles
    mutationFn: (body: { name?: string; slug?: string; overlayOps?: { op: 'set'; selector: string; field: 'name' | 'hidden'; value: unknown }[] }) =>
      retryWhileCompiling(previewId, () => apiFetch(api.specs.draftUpdate, { params: { id: previewId }, body }), (pv) => pv && qc.setQueryData(['spec-preview', previewId], pv)),
    onSuccess: (pv) => qc.setQueryData(['spec-preview', previewId], pv),
  });
}

const STAGE_LABEL = { fetch: 'Fetch', parse: 'Parse', validate: 'Validate', normalize: 'Normalize', generate: 'Generate tools' } as const;
/** What the running stage is doing, in words (P1-22: a large spec spends most of its time in the last two). */
const STAGE_DOING = { fetch: 'Fetching the spec', parse: 'Parsing the spec', validate: 'Validating it against the OpenAPI schema', normalize: 'Turning every operation into a tool', generate: 'Writing tool descriptions, checked examples and the lint report' } as const;

/**
 * Live progress while a preview compiles (P1-22): the running stage in words and how long it and the compile have
 * run, from the stage timings the server reports. Before 0.6.8 the source step blocked on a spinner instead.
 */
export function CompileProgress({ stages, slow, onCancel }: { stages: SpecPreview['stages']; slow: boolean; onCancel: () => void }) {
  const now = useNow(1000);
  const [since] = useState(() => Date.now());
  const running = stages.find((st) => st.status === 'running') ?? stages.find((st) => st.status === 'pending');
  const done = stages.filter((st) => st.status === 'ok').length;
  const elapsed = Math.max(0, now - since);
  return (
    <div className="flex flex-col gap-1.5 text-[13.5px]">
      <div className="flex items-center gap-2">
        <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin text-primary" />
        <span>
          {running ? `${STAGE_DOING[running.name]}…` : 'Finishing…'} <span className="text-muted-foreground">(step {Math.min(done + 1, stages.length)} of {stages.length})</span>
        </span>
        <span className="text-muted-foreground tabular-nums" aria-label={`${Math.round(elapsed / 1000)} seconds so far`}>
          {formatDuration(elapsed)}
        </span>
      </div>
      <Progress className="max-w-md" value={(done / stages.length) * 100} aria-label={`Compile: ${done} of ${stages.length} stages done`} />
      {slow ? (
        <div className="flex items-center gap-3 text-muted-foreground">
          Large specs (hundreds of operations) can take a minute or more.
          <Button variant="outline" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The compile stages as shown. A failed preview without a format never got past parsing (not JSON or YAML, or
 * not a spec), so Parse is the stage that failed; the stages after the first failure did not run (0.5.0 staging:
 * Parse showed "ok" and the three later stages "failed" for invalid YAML).
 */
export function displayStages(pv: Pick<SpecPreview, 'status' | 'format' | 'stages'>): SpecPreview['stages'] {
  if (pv.status !== 'failed') return pv.stages;
  const failedAt = pv.format === null ? pv.stages.findIndex((st) => st.name === 'parse') : pv.stages.findIndex((st) => st.status === 'failed');
  if (failedAt < 0) return pv.stages;
  return pv.stages.map((st, i) => (i < failedAt ? st : i === failedAt ? { ...st, status: 'failed' as const } : { ...st, status: 'skipped' as const, durationMs: null }));
}

/** "0 errors, 1 warning, 1 info": info items are not warnings (0.5.0 staging). */
export function diagnosticsSummary(diags: SpecPreview['diagnostics']): string {
  const n = (sev: string) => diags.filter((d) => d.severity === sev).length;
  const e = n('error');
  const w = n('warning');
  const i = n('info');
  return [`${e} ${e === 1 ? 'error' : 'errors'}`, `${w} ${w === 1 ? 'warning' : 'warnings'}`, ...(i ? [`${i} info`] : [])].join(', ');
}

/** The wizard's name and slug checks (the limits of `SpecPreviewUpdate`), before anything is sent. */
export function nameProblem(name: string): string | null {
  if (!name.trim()) return 'Enter a server name.';
  if (name.length > 100) return `Use at most 100 characters (this one has ${name.length}).`;
  return null;
}
export function slugProblem(slug: string): string | null {
  return isValidSlug(slug) ? null : 'Use 3–40 lowercase letters, digits and dashes, starting with a letter.';
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

function CompileStep({ preview, onBack, onNext }: { preview: SpecPreview; onBack: () => void; onNext: () => void }) {
  const me = useMe();
  // the MCP URL of a multi-tenant deployment carries the organization (/mcp/<org>/<server>/<environment>)
  const mcpPattern = me.tenancy.multi && me.tenant ? `/mcp/${me.tenant.slug}/<slug>/<environment>` : '/mcp/<slug>/<environment>';
  const update = useDraftUpdate(preview.id);
  const [nameEdit, setName] = useState<string | null>(null);
  const [slugEdit, setSlug] = useState<string | null>(null);
  // prefilled from info.title once the compile is done (spec §9.2)
  const name = nameEdit ?? preview.name ?? preview.title ?? '';
  const slug = slugEdit ?? preview.slug ?? preview.suggestedSlug ?? (preview.title ? slugify(preview.title) : '');
  const [nameError, setNameError] = useState<string | null>(null);
  const [slugError, setSlugError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const qc = useQueryClient();
  useEffect(() => {
    if (preview.status !== 'compiling') return;
    const t = setTimeout(() => setSlow(true), 10_000);
    return () => clearTimeout(t);
  }, [preview.status]);
  const errors = preview.diagnostics.filter((d) => d.severity === 'error');
  const diagnostics = [...preview.diagnostics].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const ready = preview.status === 'ready';
  const failed = preview.status === 'failed';
  const compiling = preview.status === 'compiling';
  /**
   * Saves the fields that changed, each only when valid: a too-long name must not take the slug down with it
   * (0.5.0 staging: one 422 dropped both and the wizard moved on). Resolves false when something is not saved;
   * the typed values stay in the fields either way.
   */
  const save = async (fields: Array<'name' | 'slug'>): Promise<boolean> => {
    const body: { name?: string; slug?: string } = {};
    let ok = true;
    if (fields.includes('name')) {
      const p = nameProblem(name);
      setNameError(p);
      if (p) ok = false;
      else if (name !== (preview.name ?? preview.title)) body.name = name;
    }
    if (fields.includes('slug')) {
      const p = slugProblem(slug);
      setSlugError(p);
      if (p) ok = false;
      else if (slug !== preview.slug) body.slug = slug;
    }
    if (body.name === undefined && body.slug === undefined) return ok;
    setSaveError(null);
    try {
      await update.mutateAsync(body);
      return ok;
    } catch (err) {
      const fe = err instanceof ApiError ? err.fieldErrors : [];
      const onName = fe.find((f) => f.path[0] === 'name');
      const onSlug = fe.find((f) => f.path[0] === 'slug');
      if (onName) setNameError(onName.message);
      if (onSlug) setSlugError(onSlug.message);
      if (!onName && !onSlug) {
        const msg = err instanceof ApiError ? (err.detail ?? err.title) : 'Could not save the name and slug.';
        // 409 "a server named … already exists" has no field: it is about the slug
        if (err instanceof ApiError && err.status === 409 && body.slug !== undefined) setSlugError(msg);
        else setSaveError(msg);
      }
      return false;
    }
  };
  const next = async () => {
    if (await save(['name', 'slug'])) onNext();
  };
  const cancel = useMutation({
    mutationFn: () => apiFetch(api.specs.cancelPreview, { params: { id: preview.id } }),
    onSettled: () => {
      qc.removeQueries({ queryKey: ['spec-preview', preview.id] });
      onBack();
    },
  });
  const blocked = errors.length > 0 || failed;
  const title = compiling ? 'Compiling…' : failed ? 'Compile failed' : blocked ? 'The spec has errors' : 'Compiled';
  const description = preview.format ? <SpecKindBadge format={preview.format} detail={`${preview.operationCount} operations`} /> : compiling ? 'Fetching and parsing the spec.' : 'Neurouter could not read this as an OpenAPI 3.x or GraphQL spec.';
  return (
    <>
      <StepBody title={title} description={description} errors={blocked && !compiling ? [errors.length ? 'Fix the spec, then go back and import it again. The errors are listed below.' : 'The spec could not be compiled. Go back and import a corrected spec.'] : undefined}>
        <ol aria-label="Compile stages" className="flex flex-wrap gap-2" aria-live="polite">
          {displayStages(preview).map((st) => (
            <li key={st.name} className={cn('flex items-center gap-1.5 rounded-full border px-3 py-1 text-[13px]', st.status === 'skipped' && 'text-muted-foreground')}>
              {st.status === 'ok' ? <CheckIcon aria-hidden="true" className="size-3.5 text-success" /> : st.status === 'running' ? <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-primary" /> : st.status === 'failed' ? <XIcon aria-hidden="true" className="size-3.5 text-destructive" /> : <CircleDashedIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />}
              {STAGE_LABEL[st.name]}
              <span className="sr-only">: {st.status === 'skipped' ? 'not run' : st.status}</span>
              {st.durationMs !== null && st.status !== 'skipped' ? <span className="text-xs text-muted-foreground">{formatDuration(st.durationMs)}</span> : null}
            </li>
          ))}
        </ol>
        {compiling ? <CompileProgress stages={preview.stages} slow={slow} onCancel={() => cancel.mutate()} /> : null}
        {preview.mcp ? <McpPreviewNote mcp={preview.mcp} /> : null}
        {ready ? (
          <>
            <dl className="grid max-w-2xl grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                ['Operations', preview.operationCount],
                ['Tools', preview.counts.tools],
                ['Write tools', preview.counts.writeTools],
                ['Hidden by default', preview.counts.hiddenByDefault],
              ].map(([l, v]) => (
                <div key={l} className="rounded-xl border p-3">
                  <dt className="text-[12.5px] text-muted-foreground">{l}</dt>
                  <dd className="text-xl font-semibold tabular-nums">{formatNumber(v as number)}</dd>
                </div>
              ))}
            </dl>
            <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="srv-name">Server name</Label>
                <Input
                  id="srv-name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (nameError) setNameError(nameProblem(e.target.value));
                  }}
                  onBlur={() => void save(['name'])}
                  aria-invalid={nameError ? true : undefined}
                  aria-describedby={nameError ? 'name-error' : undefined}
                />
                {nameError ? (
                  <p id="name-error" className="text-[12.5px] text-destructive">
                    {nameError}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="srv-slug">Slug</Label>
                <Input
                  id="srv-slug"
                  value={slug}
                  onChange={(e) => {
                    const v = slugify(e.target.value, false);
                    setSlug(v);
                    if (slugError) setSlugError(slugProblem(v));
                  }}
                  onBlur={() => void save(['slug'])}
                  aria-invalid={slugError ? true : undefined}
                  aria-describedby="slug-help"
                  className="font-mono"
                />
                <p id="slug-help" className={cn('text-[12.5px]', slugError ? 'text-destructive' : 'text-muted-foreground')}>
                  {slugError ?? `Used in the MCP URL (${mcpPattern}). It cannot change later.`}
                </p>
              </div>
              {saveError ? (
                <p role="alert" className="text-[13px] text-destructive sm:col-span-2">
                  {saveError}
                </p>
              ) : null}
            </div>
          </>
        ) : null}
        {ready || failed ? (
          <section aria-labelledby="diag-title" className="flex flex-col gap-2">
            <h2 id="diag-title" className="text-base font-semibold">
              Diagnostics <span className="text-sm font-normal text-muted-foreground">({diagnosticsSummary(preview.diagnostics)})</span>
            </h2>
            {preview.diagnostics.length === 0 ? <p className="text-[13.5px] text-muted-foreground">{failed ? 'The compiler gave no details.' : 'No issues found.'}</p> : null}
            <ul className="flex flex-col gap-2">
              {diagnostics.map((d, i) => (
                <li key={i} className="rounded-xl border p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Pill tone={d.severity === 'error' ? 'err' : d.severity === 'warning' ? 'warn' : 'muted'}>{d.severity}</Pill>
                    <span className="min-w-0 text-[13.5px] [overflow-wrap:anywhere]">{d.message}</span>
                    {d.pointer ? <code className="font-mono text-xs text-muted-foreground">{d.pointer}</code> : null}
                  </div>
                  {d.excerpt ? (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-[13px] text-primary">View in spec</summary>
                      <CodeView code={d.excerpt} lang="yaml" className="mt-2" label={`Spec excerpt at ${d.pointer ?? ''}`} />
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </StepBody>
      <StepFooter
        step={2}
        onBack={() => cancel.mutate()}
        next={
          <Button size="lg" onClick={() => void next()} disabled={!ready || blocked}>
            {update.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
            Next: Tools
          </Button>
        }
      />
    </>
  );
}

/* ================================================================== step 3: tools */

export const previewSelector = (t: SpecPreview['tools'][number]) => (t.field ? `graphql:${t.field}` : `${t.method} ${t.path}`);

/** Why a wizard tool name is not usable, or null (the original name of the tool always is). */
export function toolNameProblem(tools: SpecPreview['tools'], t: SpecPreview['tools'][number], value: string): string | null {
  if (value === t.name) return null;
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(value)) return 'Use snake_case: lowercase letters, digits and underscores';
  if (tools.some((x) => x !== t && x.name === value)) return `${value} is already used by another tool`;
  return null;
}

function ToolsStep({ preview, onBack, onNext }: { preview: SpecPreview; onBack: () => void; onNext: () => void }) {
  const update = useDraftUpdate(preview.id);
  const [showHidden, setShowHidden] = useState(true);
  const [names, setNames] = useState<Record<string, string>>({});
  const [nameErrors, setNameErrors] = useState<Record<string, string>>({});
  const tools = preview.tools;
  const exposed = tools.filter((t) => !t.hidden).length;
  const writes = tools.filter((t) => t.write && !t.hidden).length;
  const deprecated = tools.filter((t) => !t.hidden && t.suggestedHide.some((r) => /deprecated/.test(r)));
  const visibleRows = showHidden ? tools : tools.filter((t) => !t.hidden);
  const setHidden = (sel: string[], hidden: boolean) => update.mutate({ overlayOps: sel.map((selector) => ({ op: 'set' as const, selector, field: 'hidden' as const, value: hidden })) }, { onError: (e) => notifyError(e, 'Could not update the tools') });
  /** Checks a typed name on every change, so a correction (also a paste) clears a stale error at once (0.5.0 staging). */
  const check = (t: SpecPreview['tools'][number], value: string) => {
    const sel = previewSelector(t);
    const problem = toolNameProblem(tools, t, value);
    setNameErrors((e) => {
      if (!problem) {
        if (!(sel in e)) return e;
        const n = { ...e };
        delete n[sel];
        return n;
      }
      return e[sel] === problem ? e : { ...e, [sel]: problem };
    });
    return problem;
  };
  const rename = (t: SpecPreview['tools'][number], value: string) => {
    if (check(t, value) || value === t.name) return;
    update.mutate({ overlayOps: [{ op: 'set', selector: previewSelector(t), field: 'name', value }] }, { onError: (e) => notifyError(e, 'Could not rename the tool') });
  };
  const qualTone = { ok: 'ok', short: 'warn', none: 'err' } as const;
  return (
    <>
      <StepBody
        title="Choose the tools agents will see"
        description={
          <>
            Neurouter compiled {preview.operationCount} operations{preview.title ? <> from <span className="font-mono text-[13px]">{preview.title}</span></> : null}. Names and visibility you change here are saved as an overlay, so re-importing the spec keeps them.
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-muted/40 px-4 py-3">
          <span className="font-semibold" aria-live="polite">
            {exposed} of {tools.length} tools exposed
          </span>
          <span className="text-muted-foreground" aria-hidden="true">
            ·
          </span>
          <span>
            <span className="font-semibold text-warning">{writes} write tools</span> (off everywhere until you enable them)
          </span>
          <span className="flex-1" />
          <Button variant="outline" size="sm" disabled={!deprecated.length} onClick={() => setHidden(deprecated.map(previewSelector), true)}>
            Hide deprecated ({deprecated.length})
          </Button>
          <label className="inline-flex items-center gap-1.5 text-[13px]">
            <Checkbox checked={showHidden} onCheckedChange={(v) => setShowHidden(!!v)} /> Show hidden
          </label>
        </div>
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full min-w-[760px] text-[13.5px]">
            <caption className="sr-only">Tools generated from the spec</caption>
            <thead>
              <tr className="bg-muted/50 text-left text-muted-foreground">
                <th scope="col" className="w-9 px-3.5 py-2 font-medium">
                  <span className="sr-only">Include</span>
                </th>
                <th scope="col" className="px-2 py-2 font-medium">Tool name</th>
                <th scope="col" className="px-2 py-2 font-medium">Operation</th>
                <th scope="col" className="px-2 py-2 font-medium">Kind</th>
                <th scope="col" className="px-2 py-2 font-medium">Description</th>
                <th scope="col" className="px-3.5 py-2 font-medium">Suggestion</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((t) => {
                const sel = previewSelector(t);
                const err = nameErrors[sel];
                return (
                  <tr key={sel} className={cn('border-t', t.hidden && 'bg-muted/40 text-muted-foreground')}>
                    <td className="px-3.5 py-2">
                      <Checkbox checked={!t.hidden} onCheckedChange={(v) => setHidden([sel], !v)} aria-label={`Include ${t.name}`} />
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex flex-col gap-0.5">
                        <Input
                          value={names[sel] ?? t.name}
                          onChange={(e) => {
                            const v = e.target.value;
                            setNames((n) => ({ ...n, [sel]: v }));
                            check(t, v);
                          }}
                          onBlur={(e) => rename(t, e.target.value)}
                          aria-label={`Tool name for ${t.method ? `${t.method} ${t.path}` : t.field}`}
                          aria-invalid={err ? true : undefined}
                          aria-describedby={err ? `err-${sel}` : undefined}
                          className="h-7 w-[200px] font-mono text-[12.5px]"
                        />
                        {err ? (
                          <span id={`err-${sel}`} className="text-xs text-destructive">
                            {err}
                          </span>
                        ) : t.title && t.title !== t.name ? (
                          <span className="font-mono text-xs text-muted-foreground">{t.title}</span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2 py-2 font-mono text-[12.5px] whitespace-nowrap">{t.method ? `${t.method} ${t.path}` : t.field}</td>
                    <td className="px-2 py-2">
                      <WriteBadge write={t.write} />
                    </td>
                    <td className="px-2 py-2">
                      <Pill tone={qualTone[t.descriptionQuality]}>{t.descriptionQuality}</Pill>
                    </td>
                    <td className="px-3.5 py-2">
                      {t.suggestedHide.map((r) => (
                        <Pill key={r} tone="err">
                          suggested hide: {r}
                        </Pill>
                      ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <span className="text-[12.5px] text-muted-foreground">Descriptions marked “none” or “short” lower the readiness score. You can rewrite them in the overlay editor after the import.</span>
      </StepBody>
      <StepFooter
        step={3}
        onBack={onBack}
        next={
          <Button size="lg" onClick={onNext} disabled={Object.keys(nameErrors).length > 0}>
            Next: Environment
          </Button>
        }
      />
    </>
  );
}

/* ================================================================== step 4: environment */

function EnvironmentStep({ preview, onBack, onNext }: { preview: SpecPreview; onBack: () => void; onNext: () => void }) {
  const [env, setEnv] = useState<EnvDraft>(() => loadEnvDraft(preview));
  useEffect(() => writeStorage(envKey(preview.id), JSON.stringify(env)), [env, preview.id]);
  const test = useMutation({
    mutationFn: (draft: EnvDraft) => apiFetch(api.environments.testDraft, { params: { id: preview.id }, body: { baseUrl: draft.baseUrl, auth: toEnvironmentCreate({ ...draft, add: true })[0]!.auth } }),
    onSuccess: (r, draft) => setEnv((e) => ({ ...e, testedOk: r.ok && e.baseUrl === draft.baseUrl ? draft.baseUrl : undefined })),
  });
  const refOk = env.authType === 'none' || env.authType === 'oauth_passthrough' || ((env.authType !== 'basic' || !!env.username?.trim()) && /^(env:[A-Za-z_][A-Za-z0-9_]{0,127}|secret:[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.test(env.secretRef));
  const urlOk = /^https?:\/\/.+/.test(env.baseUrl);
  const problems = env.add ? [...(!urlOk ? ['Enter the base URL (http or https).'] : []), ...(!refOk ? ['The credential must be a reference: env:NAME or secret:NAME. Literal secrets are not stored.'] : [])] : [];
  const [showProblems, setShowProblems] = useState(false);
  const set = (patch: Partial<EnvDraft>) => setEnv((e) => ({ ...e, ...patch }));
  const hint = preview.environmentHint;
  return (
    <>
      <StepBody title="Add an environment (optional)" description={<>Agents and evals can use the built-in <strong>mock</strong> environment right away. Add <strong>dev</strong> to call your real API.</>} errors={showProblems ? problems : undefined}>
        <div className="flex items-start gap-2.5 rounded-xl bg-brand-muted px-4 py-3 text-[13.5px]">
          Read-only by default. Write tools stay off until you enable them per environment.
        </div>
        <label className="inline-flex items-center gap-2 font-medium">
          <Checkbox checked={env.add} onCheckedChange={(v) => set({ add: !!v })} /> Add a dev environment now
        </label>
        {env.add ? (
          <div className="grid max-w-2xl gap-4">
            <div className="grid gap-3 sm:grid-cols-[120px_1fr]">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="env-slug">Name</Label>
                <Input id="env-slug" value={env.slug} onChange={(e) => set({ slug: slugify(e.target.value, false).slice(0, 31) || 'dev' })} className="font-mono" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="env-url">Base URL</Label>
                <Input id="env-url" type="url" placeholder="https://dev.api.example.com" value={env.baseUrl} onChange={(e) => set({ baseUrl: e.target.value })} aria-invalid={showProblems && !urlOk ? true : undefined} aria-describedby={hint ? 'env-url-help' : undefined} />
                {hint ? (
                  <p id="env-url-help" className="text-[12.5px] text-muted-foreground">
                    {hint.source === 'graphql_endpoint' ? 'From the GraphQL endpoint you imported. ' : 'From the spec’s servers list. '}
                    {hint.endpointPath ? (
                      <>
                        Tool calls POST to <code className="break-all">{env.baseUrl.replace(/\/+$/, '') + hint.endpointPath}</code>
                      </>
                    ) : null}
                  </p>
                ) : null}
              </div>
            </div>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-sm font-medium">Authentication</legend>
              <div className="flex flex-wrap gap-3 text-[13.5px]">
                {(
                  [
                    ['none', 'None'],
                    ['header', 'API key header'],
                    ['bearer', 'Bearer token'],
                    ['basic', 'Basic (username and password)'],
                    ['oauth_passthrough', 'OAuth passthrough'],
                  ] as const
                ).map(([v, l]) => (
                  <label key={v} className="inline-flex items-center gap-1.5">
                    <input type="radio" name="auth" value={v} checked={env.authType === v} onChange={() => set({ authType: v })} className="accent-[var(--primary)]" />
                    {l}
                  </label>
                ))}
              </div>
            </fieldset>
            {env.authType === 'header' ? (
              <div className="flex flex-col gap-1.5 sm:max-w-xs">
                <Label htmlFor="env-header">Header name</Label>
                <Input id="env-header" value={env.headerName} onChange={(e) => set({ headerName: e.target.value })} className="font-mono" />
              </div>
            ) : null}
            {env.authType === 'basic' ? (
              <div className="flex flex-col gap-1.5 sm:max-w-xs">
                <Label htmlFor="env-user">Username</Label>
                <Input id="env-user" value={env.username ?? ''} onChange={(e) => set({ username: e.target.value })} autoComplete="off" className="font-mono" />
              </div>
            ) : null}
            {env.authType === 'header' || env.authType === 'bearer' || env.authType === 'basic' ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="env-ref">{env.authType === 'basic' ? 'Password reference' : 'Credential reference'}</Label>
                <Input id="env-ref" placeholder="env:ACME_DEV_TOKEN" value={env.secretRef} onChange={(e) => set({ secretRef: e.target.value.trim() })} className="font-mono" aria-invalid={showProblems && !refOk ? true : undefined} aria-describedby="env-ref-help" />
                <p id="env-ref-help" className="text-[12.5px] text-muted-foreground">
                  <code>env:NAME</code> reads an environment variable of the Neurouter server. To store a secret instead, add it on the Environments tab after the import.
                </p>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" disabled={!urlOk || !refOk || test.isPending} onClick={() => test.mutate(env)}>
                {test.isPending ? <LoaderCircleIcon className="animate-spin" /> : null} Test connection
              </Button>
              {test.data ? (
                <TestResultStatus result={test.data} okLabel="Connected" failLabel="Could not connect" className="text-[13.5px]">
                  {test.data.credential === 'missing' ? ' · credential missing' : ''}
                </TestResultStatus>
              ) : null}
              {test.isError ? <span role="status" className="text-[13.5px] text-destructive">{sourceErrorMessage(test.error)}</span> : null}
            </div>
          </div>
        ) : null}
      </StepBody>
      <StepFooter
        step={4}
        onBack={onBack}
        next={
          <>
            {env.add ? (
              <Button variant="ghost" size="lg" onClick={() => (set({ add: false }), onNext())}>
                Skip for now
              </Button>
            ) : null}
            <Button
              size="lg"
              onClick={() => {
                if (problems.length) return setShowProblems(true);
                onNext();
              }}
            >
              {env.add ? 'Next: Readiness' : 'Skip for now'}
            </Button>
          </>
        }
      />
    </>
  );
}

/* ================================================================== step 5: readiness */

/** The spec checks the preliminary readiness shows, with short labels (every one labelled: no raw rule keys, 0.4.0 0.5.0 staging). */
const WIZARD_LINT: ReadonlyArray<readonly [LintRule, string]> = [
  ['description_present', 'Descriptions'],
  ['examples_present', 'Examples'],
  ['example_runs', 'Examples run'],
  ['names_clear', 'Naming'],
];
const WIZARD_LINT_LABEL = new Map<string, string>(WIZARD_LINT);

function ReadinessStep({ preview, serverId, runId, onBack, onState }: { preview: SpecPreview; serverId?: string | undefined; runId?: string | undefined; onBack: () => void; onState: (extra: Record<string, string>) => void }) {
  const me = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const evalGate = useGate('evals:run', 'evals.createRun');
  const env = useMemo<EnvDraft>(() => loadEnvDraft(preview), [preview.id]); // eslint-disable-line react-hooks/exhaustive-deps -- read once per preview
  // P1-22: Finish while the server still compiles the preview (another replica, or again after one stopped)
  const [compiling, setCompiling] = useState<SpecPreview | null>(null);
  const createServer = useMutation({
    // nested in `finish` / `startRun`: the outer mutation reports a refusal, once (0.5.3: the toast showed twice)
    meta: { handlesForbidden: true },
    mutationFn: async () => {
      if (serverId) return serverId;
      const res = await retryWhileCompiling(preview.id, () => apiFetch(api.servers.create, { body: { previewId: preview.id, slug: preview.slug ?? preview.suggestedSlug ?? 'imported-api', name: preview.name ?? preview.title ?? 'Imported API', environments: toEnvironmentCreate(env) } }), (pv) => setCompiling(pv && pv.status === 'compiling' ? pv : null));
      const server = 'server' in res ? res.server : res;
      // the connection passed in step 4: check it once more on the real environment, so its health is
      // recorded and the server page does not say "Unknown" right after a successful test (0.5.0 staging)
      const created = env.add && env.testedOk === env.baseUrl ? server.environments.find((e) => e.slug === env.slug && !e.isMock) : undefined;
      if (created) await apiFetch(api.environments.test, { params: { id: created.id }, body: {} }).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: ['servers'] });
      return server.id;
    },
  });
  const startRun = useMutation({
    mutationFn: async () => {
      const id = await createServer.mutateAsync();
      const run = await apiFetch(api.evals.createRun, { body: { serverId: id, preset: 'quick' } });
      return { serverId: id, runId: run.id };
    },
    onSuccess: (r) => onState({ server: r.serverId, run: r.runId }),
    onError: (e) => notifyError(e, 'Could not start the quick eval'),
  });
  const finish = useMutation({
    mutationFn: () => createServer.mutateAsync(),
    onSuccess: (id) => void navigate({ to: '/servers/$serverId', params: { serverId: id }, search: { connect: 1 } }),
    onError: (e) => notifyError(e, 'Could not create the server'),
  });
  const run = useQuery({ ...runQuery(runId ?? ''), enabled: !!runId });
  const r = run.data;
  const done = r?.status === 'succeeded' && r.score;
  const running = !!runId && (!r || r.status === 'running' || r.status === 'queued');
  const prelim = preview.preliminaryScore ?? preview.lint?.score ?? 0;
  const lintRows = (preview.lint?.rules ?? []).filter((x) => WIZARD_LINT_LABEL.has(x.rule));
  const noModel = !me.features.evals;
  const modeCell = (mode: 'tool' | 'code') => {
    const cells = r?.matrix.filter((c) => c.mode === mode) ?? [];
    if (!cells.length) return null;
    const avg = (f: (c: (typeof cells)[number]) => number) => cells.reduce((a, c) => a + f(c), 0) / cells.length;
    return { success: Math.round(avg((c) => c.successRate) * 100), calls: avg((c) => c.avgCalls), tokens: avg((c) => c.avgTokens) };
  };
  const tool = modeCell('tool');
  const code = modeCell('code');
  return (
    <>
      <StepBody title="How ready is this API for agents?" description="The score says how often AI agents finish real tasks with these tools, safely and efficiently. It runs against the built-in mock environment, so nothing touches your API.">
        <section aria-live="polite" aria-label="Readiness" className="flex flex-wrap items-center gap-8 rounded-xl border p-6">
          {done ? (
            <ScoreRing score={r.score!.headline} size="xl" />
          ) : running ? (
            <ScoreRing size="xl" progress={r ? r.progress.done / Math.max(1, r.progress.total) : 0} progressLabel={r ? `${r.progress.done} / ${r.progress.total}` : '…'} />
          ) : (
            <ScoreRing score={prelim} size="xl" preliminary />
          )}
          <div className="flex min-w-[300px] flex-1 flex-col gap-3">
            {done ? (
              <>
                <span className="text-base font-semibold">
                  {r.score!.headline} · {BAND_LABEL[readinessBand(r.score!.headline)]}
                </span>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {tool ? (
                    <div className="rounded-[10px] border px-3 py-2.5">
                      <div className="text-[12.5px] font-semibold text-mode-tool">Tool mode</div>
                      <div className="text-lg font-semibold">{tool.success}% tasks</div>
                      <div className="text-[12.5px] text-muted-foreground">
                        {tool.calls.toFixed(1)} calls · {(tool.tokens / 1000).toFixed(1)}k tokens / task
                      </div>
                    </div>
                  ) : null}
                  {code ? (
                    <div className="rounded-[10px] border px-3 py-2.5">
                      <div className="text-[12.5px] font-semibold text-mode-code">Code mode</div>
                      <div className="text-lg font-semibold">{code.success}% tasks</div>
                      <div className="text-[12.5px] text-muted-foreground">
                        {code.calls.toFixed(1)} {code.calls < 1.5 ? 'script' : 'calls'} · {(code.tokens / 1000).toFixed(1)}k tokens / task
                      </div>
                    </div>
                  ) : null}
                </div>
                <ModeRecommendation mode={r.score!.recommendedMode} text={r.score!.recommendation} />
                {r.suggestionsCount ? (
                  <div className="rounded-[10px] bg-brand-muted px-3.5 py-3 text-[13.5px]">
                    <strong>{r.suggestionsCount} fixes</strong> are suggested. Review them to raise the score.
                  </div>
                ) : null}
              </>
            ) : running ? (
              <>
                <span className="text-base font-semibold">Running a quick eval…</span>
                <span className="text-muted-foreground">12 generated tasks × {r?.models[0] ?? 'one model'} × tool mode and code mode.</span>
                <Progress value={r ? (r.progress.done / Math.max(1, r.progress.total)) * 100 : 0} aria-label="Quick eval progress" />
              </>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <span className="text-base font-semibold">Preliminary</span>
                  <span className="rounded-full border border-dashed border-muted-foreground/50 px-2 text-xs text-muted-foreground">no eval yet</span>
                </div>
                <ul className="flex flex-col gap-2.5" aria-label="Spec checks">
                  {lintRows.map((x) => {
                    const v = Math.round(x.score * 100);
                    return (
                      <li key={x.rule} className="grid grid-cols-[140px_1fr_44px] items-center gap-2.5 text-[13.5px]" title={x.detail}>
                        <span>{WIZARD_LINT_LABEL.get(x.rule)}</span>
                        <span aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-muted">
                          <span className={cn('block h-full', v >= 75 ? 'bg-success' : v >= 50 ? 'bg-warning' : 'bg-destructive')} style={{ width: `${v}%` }} />
                        </span>
                        <span className="text-right font-semibold tabular-nums">{v}%</span>
                      </li>
                    );
                  })}
                </ul>
                <p className="text-[13px] text-muted-foreground">Spec checks look at descriptions, examples and naming. A real score needs agents to try tasks.</p>
              </>
            )}
          </div>
        </section>
        {noModel && !runId ? (
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>No model provider configured</AlertTitle>
            <AlertDescription>
              Evals use your own OpenAI, Anthropic or Gemini API key.{' '}
              <Link to="/settings" search={{ tab: 'models' }} className="font-medium text-primary underline">
                Add it in Settings › Models
              </Link>
              .
            </AlertDescription>
          </Alert>
        ) : null}
        <div className="flex flex-wrap gap-2.5">
          {!runId ? (
            <GatedButton cap="evals:run" demoOp="evals.createRun" size="lg" variant={noModel || evalGate.disabled ? 'outline' : 'default'} disabled={noModel || startRun.isPending} disabledReason={noModel ? 'Add a model provider key in Settings › Models first' : null} onClick={() => startRun.mutate()}>
              {startRun.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
              Run a quick eval (12 tasks · 1 model · {me.features.codeMode ? 'tool + code' : 'tool mode'})
            </GatedButton>
          ) : done ? (
            <Button size="lg" render={<Link to="/evals/runs/$runId" params={{ runId: r.id }} search={{ tab: 'fixes' }} />} nativeButton={false}>
              Review {r.suggestionsCount} fix suggestions
            </Button>
          ) : null}
          {/* with evals unavailable (no model key, or no permission), Finish is the step's primary action (0.5.0 staging) */}
          <Button variant={!runId && (noModel || evalGate.disabled) ? 'default' : 'outline'} size="lg" disabled={finish.isPending} onClick={() => (serverId ? void navigate({ to: '/servers/$serverId', params: { serverId }, search: { connect: 1 } }) : finish.mutate())}>
            {finish.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
            {finish.isPending ? 'Creating the server…' : 'Finish'}
          </Button>
        </div>
        {compiling ? (
          <div role="status" aria-label="The spec is still compiling" className="flex flex-col gap-1.5">
            <p className="text-[13px] text-muted-foreground">The server is still compiling this spec. The server is created as soon as it is done.</p>
            <CompileProgress stages={compiling.stages} slow={false} onCancel={() => undefined} />
          </div>
        ) : null}
        <p className="text-[12.5px] text-muted-foreground">
          Evals use your own OpenAI, Anthropic or Gemini API key (Settings › Models). A quick eval costs roughly 120k tokens.
          {evalGate.reason ? ` ${evalGate.reason}.` : ''}
        </p>
      </StepBody>
      <StepFooter step={5} onBack={runId ? undefined : onBack} next={null} />
    </>
  );
}
