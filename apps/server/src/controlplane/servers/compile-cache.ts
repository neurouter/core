import { createHash } from 'node:crypto';
import { withNamespace, type CompileResult } from '@neurouter/compiler';
import type { Diagnostic } from '@neurouter/shared';
import { unpackBuild, unpackResult, unpackResultAsync, type CompiledPack } from './compile-runner.js';

/**
 * What a compile depends on, apart from the compiler version (one process runs one version). The namespace is
 * not part of the key: it only names things in the result (`withNamespace`), so a result compiled under one
 * namespace is renamed for the one asked for.
 */
export interface CompileKeyInput {
  bytes: Uint8Array;
  /** The format hint the compile got (`undefined` = detected). */
  format?: string | null | undefined;
  graphql?: { selectionDepth?: number; endpointPath?: string } | null | undefined;
  overlay?: string | null | undefined;
  namespace: string;
  discovery?: string | undefined;
  pinned?: string[] | undefined;
  /** MCP upstreams: how tool annotations are trusted (`verify` default; part of the key only when another value). */
  annotationTrust?: string | undefined;
}

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** The cache key of a compile; `discovery`/`pinned` default as in `lint` (auto, none). No namespace (see above). */
export function compileKey(i: CompileKeyInput, specHash = sha256(i.bytes)): string {
  const parts: unknown[] = [specHash, i.format ?? '', i.graphql ?? null, i.overlay ?? '', i.discovery ?? 'auto', i.pinned ?? []];
  if (i.annotationTrust && i.annotationTrust !== 'verify') parts.push({ annotationTrust: i.annotationTrust });
  return sha256(JSON.stringify(parts));
}

/** What validating an overlay shows (the Overlay page): read without unpacking the whole result. */
export interface CompileSummary {
  ok: boolean;
  diagnostics: Diagnostic[];
  toolCount: number;
  visibleCount: number;
  lintScore: number;
}

/** What `put` keeps of a compile known only by its build pack (N-9). */
async function metaOfBuild(build: Uint8Array): Promise<{ ok: boolean; format: string | null; summary: CompileSummary }> {
  const p = await unpackBuild(build);
  return { ok: p.ok, format: p.format ?? null, summary: { ok: p.ok, diagnostics: p.diagnostics, toolCount: p.toolCount, visibleCount: p.visibleCount, lintScore: p.lint?.score ?? 0 } };
}

export function summarize(r: CompileResult): CompileSummary {
  return { ok: r.ok, diagnostics: r.diagnostics, toolCount: r.tools.length, visibleCount: r.tools.filter((t) => !t.hidden).length, lintScore: r.lint?.score ?? 0 };
}

/**
 * The last successful compiles (P1-22, N-2): the import wizard's preview compiles the spec once, and creating
 * the server from that preview reuses the result instead of compiling it again (a large spec such as Stripe's
 * takes 20 s or more per compile), whatever slug the server gets; an overlay draft is compiled once to
 * validate it, and its publish reuses that compile. Entries are packed results (R-02: Stripe about 12 MB, where
 * the result object holds ~280 MB of heap) with their build packs (N-8, `packBuild`: Stripe about 6 MB), at most
 * `max` of them and `maxBytes` in all, for `ttlMs`. A miss (another replica, a restart) only costs the compile it
 * saves.
 */
export class CompileCache {
  private readonly entries = new Map<string, { packed: Buffer; build: Buffer; at: number; summary: CompileSummary }>();
  private readonly inflight = new Map<string, Promise<CompiledPack>>();

  constructor(
    private readonly max = 2,
    private readonly ttlMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
    private readonly maxBytes = 64 * 1024 * 1024,
  ) {}

  /**
   * Stores an ok result under its key and, when the compile detected the format, under the detected format's key.
   * A compile without its result (a compile process's, N-9) is described from its build pack, never unpacked.
   */
  async put(input: CompileKeyInput, c: CompiledPack): Promise<void> {
    if (c.packed.byteLength + c.build.byteLength > this.maxBytes) return;
    const meta = c.result ? { ok: c.result.ok, format: c.result.format ?? null, summary: summarize(c.result) } : await metaOfBuild(c.build);
    if (!meta.ok) return;
    const specHash = sha256(input.bytes);
    const keys = new Set([compileKey(input, specHash)]);
    if (meta.format && meta.format !== input.format) keys.add(compileKey({ ...input, format: meta.format }, specHash));
    const summary = meta.summary;
    for (const k of keys) {
      this.entries.delete(k);
      this.entries.set(k, { packed: c.packed, build: c.build, at: this.now(), summary });
    }
    // two keys can share one entry: count distinct entries against `max` and `maxBytes`
    while (this.distinct().length > this.max || this.bytes > this.maxBytes) this.entries.delete(this.entries.keys().next().value!);
  }

  /** Whether a result is cached (left in the cache). */
  has(input: CompileKeyInput): boolean {
    this.expire();
    return this.entries.has(compileKey(input));
  }

  /** The cached result (unpacked, under `input.namespace`; the entry stays). */
  peek(input: CompileKeyInput): CompileResult | null {
    this.expire();
    const e = this.entries.get(compileKey(input));
    return e ? withNamespace(unpackResult(e.packed), input.namespace) : null;
  }

  /** The cached result's validation summary, without unpacking the result. */
  summary(input: CompileKeyInput): CompileSummary | null {
    this.expire();
    return this.entries.get(compileKey(input))?.summary ?? null;
  }

  /** The cached result, removed with every key that points at it (a build consumes it once). */
  take(input: CompileKeyInput): CompileResult | null {
    this.expire();
    const e = this.entries.get(compileKey(input));
    if (!e) return null;
    for (const [k, x] of [...this.entries]) if (x.packed === e.packed) this.entries.delete(k);
    return withNamespace(unpackResult(e.packed), input.namespace);
  }

  /**
   * The result for `input` (under `input.namespace`): the cached one, the compile already running for the same
   * input (Finish waits for it instead of compiling again), or `run()`, kept when ok.
   */
  async getOrCompile(input: CompileKeyInput, run: () => Promise<CompiledPack>): Promise<CompileResult> {
    const hit = this.peek(input);
    if (hit) return hit;
    // a compile another caller started may have run under another namespace
    const c = await this.compileOnce(input, run);
    return withNamespace(c.result ?? (await unpackResultAsync(c.packed)), input.namespace);
  }

  /**
   * What a build stores from the result for `input` (`packBuild`; N-8): the cached compile's, without unpacking the
   * result, else as `getOrCompile` gets it. Its tools may be under another namespace: the build renames them.
   */
  async getOrCompileBuild(input: CompileKeyInput, run: () => Promise<CompiledPack>): Promise<Buffer> {
    this.expire();
    return this.entries.get(compileKey(input))?.build ?? (await this.compileOnce(input, run)).build;
  }

  /** The compile already running for the same input, or `run()`, kept when ok. */
  private compileOnce(input: CompileKeyInput, run: () => Promise<CompiledPack>): Promise<CompiledPack> {
    const k = compileKey(input);
    let p = this.inflight.get(k);
    if (!p) {
      p = run().then(async (c) => {
        await this.put(input, c);
        return c;
      });
      const mine = p;
      this.inflight.set(k, mine);
      void mine.catch(() => undefined).finally(() => this.inflight.get(k) === mine && this.inflight.delete(k));
    }
    return p;
  }

  /** Drops the entry of `input` (and every key that shares it). */
  delete(input: CompileKeyInput): void {
    const e = this.entries.get(compileKey(input));
    if (e) for (const [k, x] of [...this.entries]) if (x.packed === e.packed) this.entries.delete(k);
  }

  /** Drops every entry (tests: a new process). */
  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  /** Bytes held (distinct entries). */
  get bytes(): number {
    return this.distinct().reduce((n, e) => n + e.packed.byteLength + e.build.byteLength, 0);
  }

  private distinct() {
    return [...new Map([...this.entries.values()].map((e) => [e.packed, e])).values()];
  }

  private expire(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [k, e] of [...this.entries]) if (e.at < cutoff) this.entries.delete(k);
  }
}

/** The process-wide cache of the spec-preview routes (the import wizard). */
export const wizardCompiles = new CompileCache();

/** The process-wide cache of `BuildsService.compileWith`: overlay drafts, publishes, rebuilds. */
export const serverCompiles = new CompileCache();
