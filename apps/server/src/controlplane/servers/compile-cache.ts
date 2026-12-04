import { createHash } from 'node:crypto';
import type { CompileResult } from '@neurouter/compiler';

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
 * takes 20 s or more per compile). In process, small (2 entries: a result can hold ~100 MB) and short-lived; a
 * miss (another replica, a restart, a changed slug) only costs the compile it saves.
 */
export class CompileCache {
  private readonly entries = new Map<string, { result: CompileResult; at: number }>();

  constructor(
    private readonly max = 2,
    private readonly ttlMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Stores an ok result under its key and, when the compile detected the format, under the detected format's key. */
  put(input: CompileKeyInput, result: CompileResult): void {
    if (!result.ok) return;
    const specHash = sha256(input.bytes);
    const keys = new Set([compileKey(input, specHash)]);
    if (result.format && result.format !== input.format) keys.add(compileKey({ ...input, format: result.format }, specHash));
    for (const k of keys) {
      this.entries.delete(k);
      this.entries.set(k, { result, at: this.now() });
    }
    // two keys can share one result: count distinct results against `max`
    while (new Set([...this.entries.values()].map((e) => e.result)).size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }

  /** The cached result (left in the cache). */
  peek(input: CompileKeyInput): CompileResult | null {
    this.expire();
    return this.entries.get(compileKey(input))?.result ?? null;
  }

  /** The cached result, removed with every key that points at it (a build consumes it once). */
  take(input: CompileKeyInput): CompileResult | null {
    const r = this.peek(input);
    if (r) for (const [k, e] of [...this.entries]) if (e.result === r) this.entries.delete(k);
    return r;
  }

  get size(): number {
    return this.entries.size;
  }

  private expire(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [k, e] of [...this.entries]) if (e.at < cutoff) this.entries.delete(k);
  }
}

/** The process-wide cache shared by the spec-preview routes and `BuildsService`. */
export const wizardCompiles = new CompileCache();
