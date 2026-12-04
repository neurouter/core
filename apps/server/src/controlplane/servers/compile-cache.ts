import { createHash } from 'node:crypto';
import type { CompileResult } from '@neurouter/compiler';
import { unpackResult, type Compiled } from './compile-runner.js';

/** What a compile depends on, apart from the compiler version (one process runs one version). */
export interface CompileKeyInput {
  bytes: Uint8Array;
  /** The format hint the compile got (`undefined` = detected). */
  format?: string | null | undefined;
  graphql?: { selectionDepth?: number; endpointPath?: string } | null | undefined;
  overlay?: string | null | undefined;
  namespace: string;
  discovery?: string | undefined;
  pinned?: string[] | undefined;
}

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** The cache key of a compile; `discovery`/`pinned` default as in `lint` (auto, none). */
export function compileKey(i: CompileKeyInput, specHash = sha256(i.bytes)): string {
  return sha256(JSON.stringify([specHash, i.format ?? '', i.graphql ?? null, i.overlay ?? '', i.namespace, i.discovery ?? 'auto', i.pinned ?? []]));
}

/**
 * The last successful wizard compiles (P1-22): the import wizard's preview compiles the spec once, and creating
 * the server from that preview reuses the result instead of compiling it again (a large spec such as Stripe's
 * takes 20 s or more per compile). Entries are packed results (R-02: Stripe about 7 MB, where the result
 * object holds ~280 MB of heap), at most `max` of them and `maxBytes` in all, for `ttlMs`. A miss (another
 * replica, a restart, a changed slug) only costs the compile it saves.
 */
export class CompileCache {
  private readonly entries = new Map<string, { packed: Buffer; at: number }>();
  private readonly inflight = new Map<string, Promise<Compiled>>();

  constructor(
    private readonly max = 2,
    private readonly ttlMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
    private readonly maxBytes = 64 * 1024 * 1024,
  ) {}

  /** Stores an ok result under its key and, when the compile detected the format, under the detected format's key. */
  put(input: CompileKeyInput, c: Compiled): void {
    if (!c.result.ok || c.packed.byteLength > this.maxBytes) return;
    const specHash = sha256(input.bytes);
    const keys = new Set([compileKey(input, specHash)]);
    if (c.result.format && c.result.format !== input.format) keys.add(compileKey({ ...input, format: c.result.format }, specHash));
    for (const k of keys) {
      this.entries.delete(k);
      this.entries.set(k, { packed: c.packed, at: this.now() });
    }
    // two keys can share one entry: count distinct buffers against `max` and `maxBytes`
    const distinct = () => [...new Set([...this.entries.values()].map((e) => e.packed))];
    while (distinct().length > this.max || distinct().reduce((n, b) => n + b.byteLength, 0) > this.maxBytes) this.entries.delete(this.entries.keys().next().value!);
  }

  /** Whether a result is cached (left in the cache). */
  has(input: CompileKeyInput): boolean {
    this.expire();
    return this.entries.has(compileKey(input));
  }

  /** The cached result (unpacked; the entry stays). */
  peek(input: CompileKeyInput): CompileResult | null {
    this.expire();
    const e = this.entries.get(compileKey(input));
    return e ? unpackResult(e.packed) : null;
  }

  /** The cached result, removed with every key that points at it (a build consumes it once). */
  take(input: CompileKeyInput): CompileResult | null {
    this.expire();
    const e = this.entries.get(compileKey(input));
    if (!e) return null;
    for (const [k, x] of [...this.entries]) if (x.packed === e.packed) this.entries.delete(k);
    return unpackResult(e.packed);
  }

  /**
   * The result for `input`: the cached one, the compile already running for the same input (the wizard starts
   * one when the slug changes; Finish waits for it instead of compiling again), or `run()`, kept when ok.
   */
  async getOrCompile(input: CompileKeyInput, run: () => Promise<Compiled>): Promise<CompileResult> {
    const hit = this.peek(input);
    if (hit) return hit;
    const k = compileKey(input);
    let p = this.inflight.get(k);
    if (!p) {
      p = run().then((c) => {
        this.put(input, c);
        return c;
      });
      const mine = p;
      this.inflight.set(k, mine);
      void mine.catch(() => undefined).finally(() => this.inflight.get(k) === mine && this.inflight.delete(k));
    }
    return (await p).result;
  }

  /** Drops the entry of `input` (and every key that shares it). */
  delete(input: CompileKeyInput): void {
    const e = this.entries.get(compileKey(input));
    if (e) for (const [k, x] of [...this.entries]) if (x.packed === e.packed) this.entries.delete(k);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Bytes held (distinct entries). */
  get bytes(): number {
    return [...new Set([...this.entries.values()].map((e) => e.packed))].reduce((n, b) => n + b.byteLength, 0);
  }

  private expire(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [k, e] of [...this.entries]) if (e.at < cutoff) this.entries.delete(k);
  }
}

/** The process-wide cache shared by the spec-preview routes and `BuildsService`. */
export const wizardCompiles = new CompileCache();
