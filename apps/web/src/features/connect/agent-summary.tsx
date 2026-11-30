import type { ConnectConfig, EnvironmentDetail, OpsToolRow, ServerDetail } from '@/contract';

/** At most this many API tools are listed in full when discovery is `auto` (the server's `buildSurface`). */
const AUTO_FULL_MAX = 40;
/** Contract 2 lists one ops tool, `neurouter_report`, which follows these toggles (shared `REPORT_KIND_TOGGLE`). */
const REPORT_TOGGLES = ['end_task', 'report_unmet_need', 'report_issue', 'log_decision'];

export interface AgentSurface {
  mode: 'tools' | 'code' | 'both';
  discovery: 'full' | 'search';
  contract: 1 | 2;
  /** API tools in `tools/list`: all visible ones, the pinned ones (search discovery), or none (code mode). */
  apiTools: { kind: 'all' | 'pinned' | 'none'; count: number };
  /** Meta and ops tools in `tools/list`, in the server's order. */
  extra: string[];
}

/**
 * What `tools/list` returns for this server and environment, derived from the connect summary, the server's
 * exposure and the ops-tool toggles the same way the server composes it (`buildSurface`, for a key that has
 * the code scope). Replaces a hard-coded "Ops tools on (begin_task, end_task, report_unmet_need, …)" that
 * listed tools contract 2 does not list (0.5.0 staging).
 */
export function agentSurface(config: ConnectConfig, server: Pick<ServerDetail, 'exposure'> | undefined, env: Pick<EnvironmentDetail, 'discovery'> | undefined, ops: OpsToolRow[] | undefined): AgentSurface {
  const s = config.summary;
  const code = s.codeMode;
  const mode = s.exposure === 'tools' ? 'tools' : s.exposure === 'code' ? (code ? 'code' : 'tools') : code ? 'both' : 'tools';
  const configured = env?.discovery ?? s.discovery;
  const discovery = configured === 'auto' ? (s.listedTools <= AUTO_FULL_MAX ? 'full' : 'search') : configured;
  const contract = server?.exposure.contract ?? 1;
  const enabled = new Set((ops ?? []).filter((o) => o.enabled && o.toggleable).map((o) => o.name.replace(/^neurouter_/, '')));
  const row = (name: string) => ops?.find((o) => o.name === `neurouter_${name}`);
  const pinnedOps = contract === 2 ? (REPORT_TOGGLES.some((t) => enabled.has(t)) ? ['neurouter_report'] : []) : [...enabled].filter((o) => row(o)?.visibility === 'pinned').map((o) => `neurouter_${o}`);
  if (mode === 'code') return { mode, discovery, contract, apiTools: { kind: 'none', count: 0 }, extra: ['search_tools', 'run_script', ...pinnedOps] };
  const extra: string[] = [];
  let apiTools: AgentSurface['apiTools'] = { kind: 'all', count: s.listedTools };
  if (discovery === 'search') {
    apiTools = { kind: 'pinned', count: Math.min(15, server?.exposure.pinned.length ?? 0) };
    extra.push('search_tools', 'call_tool');
  }
  extra.push(...pinnedOps);
  if (discovery === 'full' && contract === 1) {
    extra.push(...[...enabled].filter((o) => row(o)?.visibility === 'search').map((o) => `neurouter_${o}`));
    extra.push('neurouter_read_result');
  }
  if (mode === 'both') extra.push('run_script');
  return { mode, discovery, contract, apiTools, extra };
}

const MODE = { tools: 'tool mode', code: 'code mode', both: 'tool and code mode' } as const;

/** "What agents will see" (spec §9.16): the `tools/list` of this environment, from `agentSurface`. */
export function AgentSummary({ config, server, env, ops, codeModeUnavailable }: { config: ConnectConfig; server?: Pick<ServerDetail, 'exposure'> | undefined; env?: Pick<EnvironmentDetail, 'discovery'> | undefined; ops?: OpsToolRow[] | undefined; /** Why code mode can't be on (e.g. "not available on the Free plan"). */ codeModeUnavailable?: string | null | undefined }) {
  const s = config.summary;
  const a = agentSurface(config, server, env, ops);
  const slug = config.environment.slug;
  const api = a.apiTools.kind === 'all' ? `${a.apiTools.count} API tools` : a.apiTools.kind === 'pinned' ? `${a.apiTools.count} pinned API tools, the rest through search_tools` : 'No API tools directly: agents find them with search_tools and call them from run_script';
  return (
    <ul className="flex flex-col gap-1.5 text-[13.5px]">
      <li>
        <strong className="tabular-nums">{api}</strong>
        {a.apiTools.kind === 'all' && s.discovery === 'auto' ? <span className="text-muted-foreground"> (up to {AUTO_FULL_MAX} are listed in full, more switch to search_tools)</span> : null}
      </li>
      {a.extra.length ? (
        <li>
          Plus{' '}
          {a.extra.map((n, i) => (
            <span key={n}>
              <code className="font-mono text-[12.5px]">{n}</code>
              {i < a.extra.length - 1 ? ', ' : ''}
            </span>
          ))}
        </li>
      ) : null}
      <li>
        Exposure: {MODE[a.mode]}
        {s.exposure === 'auto' ? ' (automatic)' : ''}
        {a.mode !== 'tools' ? <span className="text-muted-foreground"> · run_script needs a key with the code scope</span> : null}
      </li>
      <li>{codeModeUnavailable ? `Code mode ${codeModeUnavailable}` : `Code mode ${s.codeMode ? 'on' : 'off'} in ${slug}`}</li>
      <li>{s.writesEnabled ? `Some write tools are on in ${slug}` : `Writes: none in ${slug} (read-only)`}</li>
    </ul>
  );
}
