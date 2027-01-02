import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ExecLogger } from './types.js';

/**
 * Network isolation of the Monty worker processes (Linux): every worker starts in its own user and network
 * namespace, so it has no network interfaces at all. A script that escaped the interpreter can't open connections,
 * reach the cloud metadata server (no tokens) or other hosts, and can't read the executor's memory or environment
 * (the executor sits in the parent user namespace). Workers talk to the executor over pipes only.
 *
 *   required  isolate, or refuse to run scripts (the executor still answers, and its health says why)
 *   auto      isolate when the platform allows it, else log a warning and run workers on the host network
 *   off       don't isolate (logged)
 */
export type NetworkIsolationMode = 'required' | 'auto' | 'off';

export const NETWORK_ISOLATION_ENV = 'NEUROUTER_EXECUTOR_NETWORK_ISOLATION';

export function parseNetworkIsolation(value: string | undefined): NetworkIsolationMode {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '') return 'auto';
  if (v === 'required' || v === 'auto' || v === 'off') return v;
  throw new Error(`${NETWORK_ISOLATION_ENV} must be required, auto or off (got "${value}")`);
}

/** Thrown in `required` mode when the workers can't be isolated: the executor must not run scripts. */
export class WorkerIsolationError extends Error {
  /** The verified Monty binary's sha256, so a refusing executor can still identify itself. */
  binarySha256?: string;
  constructor(message: string) {
    super(message);
    this.name = 'WorkerIsolationError';
  }
}

export interface WorkerIsolation {
  readonly mode: NetworkIsolationMode;
  /** True when every worker starts in a namespace without network. */
  readonly active: boolean;
  /** What the pool spawns: a wrapper that enters the namespaces and execs the real binary, or the binary itself. */
  readonly binaryPath: string;
  /** The command prefix that enters the namespaces (empty when not active). */
  readonly prefix: readonly string[];
  readonly detail: string;
  /** Removes the wrapper's directory. */
  dispose(): void;
}

export interface WorkerIsolationOptions {
  mode: NetworkIsolationMode;
  /** The real, already verified Monty binary. */
  montyBinaryPath: string;
  logger: ExecLogger;
  /** Tests: override the platform and the `unshare` binary. */
  platform?: NodeJS.Platform;
  unsharePath?: string;
}

/** Runs inside the candidate namespace: reports its network namespace, interfaces and whether a connection gets out. */
const SELF_TEST = `
const net = require('node:net'), os = require('node:os'), fs = require('node:fs');
const tcp = (host, port) => new Promise((r) => { const s = net.connect({ host, port }); const t = setTimeout(() => { s.destroy(); r('timeout'); }, 2000); s.on('connect', () => { clearTimeout(t); s.destroy(); r('connected'); }); s.on('error', (e) => { clearTimeout(t); r(e.code || 'error'); }); });
(async () => {
  const ifaces = Object.entries(os.networkInterfaces()).filter(([, a]) => (a || []).some((x) => !x.internal)).map(([n]) => n);
  console.log(JSON.stringify({ netns: fs.readlinkSync('/proc/self/ns/net'), ifaces, metadata: await tcp('169.254.169.254', 80), internet: await tcp('1.1.1.1', 443) }));
})();`;

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function findUnshare(explicit?: string): string | null {
  const dirs = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)];
  for (const p of explicit ? [explicit] : dirs.map((d) => join(d, 'unshare'))) {
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

/** Tries a prefix: the self-test must run in another network namespace, without interfaces, and fail to connect. */
function selfTest(prefix: string[]): { ok: true } | { ok: false; reason: string } {
  const r = spawnSync(prefix[0]!, [...prefix.slice(1), process.execPath, '-e', SELF_TEST], { encoding: 'utf8', timeout: 15_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
  if (r.error) return { ok: false, reason: r.error.message };
  if (r.status !== 0) return { ok: false, reason: (r.stderr || `exit ${r.status}`).trim().split('\n').pop()!.slice(0, 300) };
  let out: { netns: string; ifaces: string[]; metadata: string; internet: string };
  try {
    out = JSON.parse(r.stdout.trim().split('\n').pop()!);
  } catch {
    return { ok: false, reason: 'self-test printed no result' };
  }
  if (out.netns === readlinkSync('/proc/self/ns/net')) return { ok: false, reason: 'the worker would share the executor network namespace' };
  if (out.ifaces.length) return { ok: false, reason: `the worker namespace has network interfaces: ${out.ifaces.join(', ')}` };
  if (out.metadata === 'connected' || out.internet === 'connected') return { ok: false, reason: 'a connection got out of the worker namespace' };
  return { ok: true };
}

/**
 * Sets up the worker namespaces and self-tests them before any script runs. In `required` mode any failure throws
 * `WorkerIsolationError`; in `auto` mode it logs a warning and returns an inactive isolation.
 */
export function setupWorkerIsolation(opts: WorkerIsolationOptions): WorkerIsolation {
  const { mode, montyBinaryPath, logger: log } = opts;
  const inactive = (detail: string): WorkerIsolation => ({ mode, active: false, binaryPath: montyBinaryPath, prefix: [], detail, dispose: () => {} });
  const unavailable = (reason: string): WorkerIsolation => {
    if (mode === 'required') throw new WorkerIsolationError(`worker network isolation is required but unavailable: ${reason}`);
    log.warn({ reason }, `worker network isolation unavailable, scripts' workers share the executor's network (set ${NETWORK_ISOLATION_ENV}=required to refuse instead, or off to silence this)`);
    return inactive(`unavailable: ${reason}`);
  };
  if (mode === 'off') {
    log.warn({}, `worker network isolation is off (${NETWORK_ISOLATION_ENV}=off): scripts' workers share the executor's network`);
    return inactive('off');
  }
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return unavailable(`needs Linux namespaces (this is ${platform})`);
  const unshare = findUnshare(opts.unsharePath);
  if (!unshare) return unavailable('the unshare command (util-linux) was not found');

  // --map-current-user (util-linux 2.38+) keeps the worker's uid; without a mapping it runs as the overflow uid
  const candidates = [
    [unshare, '--user', '--map-current-user', '--net', '--'],
    [unshare, '--user', '--net', '--'],
  ];
  const reasons: string[] = [];
  for (const prefix of candidates) {
    const t = selfTest(prefix);
    if (!t.ok) {
      reasons.push(t.reason);
      continue;
    }
    const dir = mkdtempSync(join(tmpdir(), 'nr-worker-'));
    chmodSync(dir, 0o700);
    const wrapper = join(dir, 'monty');
    writeFileSync(wrapper, `#!/bin/sh\nexec ${prefix.map(shq).join(' ')} ${shq(montyBinaryPath)} "$@"\n`, { mode: 0o500 });
    log.info({ prefix: prefix.slice(1, -1).join(' ') }, 'worker network isolation on: each worker starts in its own network namespace with no interfaces');
    return { mode, active: true, binaryPath: wrapper, prefix, detail: 'isolated', dispose: () => rmSync(dir, { recursive: true, force: true }) };
  }
  return unavailable([...new Set(reasons)].join('; '));
}

/**
 * Checks the live workers (children of this process running the Monty binary): each must be in a network namespace
 * other than ours. Returns the number checked; throws when one shares our namespace. Linux only.
 */
export function verifyWorkerNamespaces(montyBinaryPath: string): number {
  const own = readlinkSync('/proc/self/ns/net');
  const me = String(process.pid);
  const binary = realpathSync(montyBinaryPath);
  let checked = 0;
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const stat = readText(`/proc/${d}/stat`);
    if (!stat || stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] !== me) continue;
    // only workers that reached the binary: the wrapper (sh, then unshare) is still in our namespace for a moment
    let exe: string;
    let ns: string;
    try {
      exe = readlinkSync(`/proc/${d}/exe`);
      ns = readlinkSync(`/proc/${d}/ns/net`);
    } catch {
      continue; // exited meanwhile
    }
    if (exe !== binary) continue;
    if (ns === own) throw new WorkerIsolationError(`worker process ${d} shares the executor's network namespace`);
    checked++;
  }
  return checked;
}

function readText(p: string): string {
  try {
    return readFileSync(p, 'utf8').trim();
  } catch {
    return '';
  }
}
