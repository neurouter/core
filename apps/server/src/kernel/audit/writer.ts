import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { AuditDB, AuditLogTable } from '../db/schema.js';
import type { Dialect } from '../db/url.js';
import type { Clock } from '../lib/clock.js';
import { CanonicalJsonError, hashCanonical } from '../lib/jcs.js';
import { newId } from '../lib/ids.js';
import { toJsonColumn } from '../lib/json.js';
import { cutWellFormed, toWellFormedJson } from '../lib/well-formed.js';
import { INSTANCE_SCOPE_ID } from '../tenancy/index.js';
import { genesisPrev, hashRow, LEGACY_CHAIN_ID } from './chain.js';
import { paramsText, Redactor } from './redact.js';
import type { AuditEventInput, AuditStats, PrincipalAttrsInput, PrincipalAttrsSnapshot } from './types.js';

/** Max bytes of the redacted output preview kept outside the chain (§17.1, A21). */
export const OUTPUT_PREVIEW_MAX_BYTES = 8192;

/** A JSON-safe preview: the value itself when small, else a truncated JSON string marker. */
export function previewOf(value: unknown, maxBytes = OUTPUT_PREVIEW_MAX_BYTES): unknown {
  const json = JSON.stringify(value);
  if (json === undefined) return null;
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return value;
  return { $truncated: true, bytes: Buffer.byteLength(json, 'utf8'), preview: Buffer.from(json, 'utf8').subarray(0, maxBytes - 64).toString('utf8') };
}

/** Per-flush configuration (runtime settings), resolved before the write transaction. */
export interface AuditWriteContext {
  redactor: Redactor;
  /** Param keys whose (redacted) values feed the bounded FTS (`*` = all). */
  searchParamKeys: readonly string[];
  storeFullOutput: boolean;
  fullOutputMaxBytes: number;
  installId: string;
  /** IdP attributes kept on audit rows (`principal_attrs`); nothing by default. */
  principalAttrs?: { groups: boolean; claims: readonly string[] };
}

/** Bounds of a `principal_attrs` snapshot (the mapping bounds them already; these cap a misbehaving producer). */
const PRINCIPAL_ATTRS_MAX_GROUPS = 100;
const PRINCIPAL_ATTRS_MAX_CLAIMS = 50;

/**
 * The `principal_attrs` snapshot of an event: the organization's chosen claims (those present) and, when chosen, the
 * groups. Null when nothing is chosen or the event carries no IdP attributes.
 */
export function principalAttrsSnapshot(input: PrincipalAttrsInput | null | undefined, choice: AuditWriteContext['principalAttrs']): PrincipalAttrsSnapshot | null {
  if (!input || !choice || (!choice.groups && !choice.claims.length)) return null;
  const names = [...new Set(choice.claims)].slice(0, PRINCIPAL_ATTRS_MAX_CLAIMS);
  const claims: Record<string, string | string[]> = {};
  for (const n of names) {
    const v = input.claims && Object.hasOwn(input.claims, n) ? input.claims[n] : undefined;
    if (typeof v === 'string') claims[n] = v;
    else if (Array.isArray(v)) claims[n] = v.filter((x): x is string => typeof x === 'string').slice(0, PRINCIPAL_ATTRS_MAX_GROUPS);
  }
  const out: PrincipalAttrsSnapshot = { v: 1, captured: { groups: choice.groups, claims: names }, claims };
  if (choice.groups) {
    out.groups = [...new Set((input.groups ?? []).filter((g) => typeof g === 'string'))].slice(0, PRINCIPAL_ATTRS_MAX_GROUPS);
    if (input.groupsUnknown) out.groupsUnknown = true;
  }
  return out;
}

export const DEFAULT_WRITE_CONTEXT: AuditWriteContext = {
  redactor: Redactor.builtins(),
  searchParamKeys: ['*'],
  storeFullOutput: false,
  fullOutputMaxBytes: 65_536,
  installId: 'default',
};

/** A committed row (what the chain covers) plus fields producers need after commit. */
export type CommittedAuditRow = AuditLogTable;

export interface AuditWriterHooks {
  queueDepth?(n: number): void;
  dropped?(): void;
  flushed?(seconds: number, rows: number): void;
  /** One event could not be written (data error) and was replaced by an `audit.write_failed` record. */
  quarantined?(): void;
}

/** A row the writer can never insert as is (bad value, failed serialization): retrying it can only block the queue. */
export class AuditDataError extends Error {
  readonly code = 'audit_invalid_event';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AuditDataError';
  }
}

/**
 * Why a write failed. `data`: the rows themselves are the problem (Postgres class 22 data exception, class 23
 * integrity violation, 54000 program limit; SQLite constraint/mismatch/too big; a row that fails to serialize):
 * the same rows fail every time. Everything else (connection, timeout, lock, unknown) is `transient`.
 */
export function auditErrorKind(err: unknown): 'data' | 'transient' {
  if (err instanceof AuditDataError || err instanceof CanonicalJsonError) return 'data';
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return 'transient';
  if (/^(22|23)[0-9A-Z]{3}$/.test(code) || code === '54000') return 'data';
  if (/^SQLITE_(CONSTRAINT|MISMATCH|TOOBIG|RANGE)/.test(code)) return 'data';
  return 'transient';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Text that every backend stores (Postgres rejects NUL in text and jsonb). */
const safeText = (v: unknown, max = 300): string | null => (typeof v === 'string' ? cutWellFormed(v.replaceAll('\u0000', ''), max) : null);

export interface AuditWriterOptions {
  db: Kysely<AuditDB>;
  dialect: Dialect;
  clock: Clock;
  log: { warn(o: object, m: string): void; error(o: object, m: string): void };
  context: () => Promise<AuditWriteContext>;
  /** Tenant-scoped settings (spec §4.6) that override the instance context for that tenant's rows. */
  tenantContext?: (tenantId: string) => Promise<Pick<AuditWriteContext, 'searchParamKeys' | 'storeFullOutput' | 'principalAttrs'>>;
  /** Fills derived fields before redaction (e.g. server_id of admin events on tools/grants). */
  enrich?: (events: AuditEventInput[]) => Promise<void>;
  failClosed: () => boolean;
  onCommitted?: (rows: CommittedAuditRow[]) => void;
  hooks?: AuditWriterHooks;
  queueMax?: number;
  batchMax?: number;
  flushIntervalMs?: number;
}

/** pg_advisory_xact_lock key for the audit chain ("NRAUDIT" as a 64-bit int). */
export const AUDIT_LOCK_ID = 0x4e5241554449_54n;

type Db = Kysely<AuditDB> | Transaction<AuditDB>;

/**
 * The last `seq` handed out: the newest row, else the newest chain head (all rows pruned). `seq` stays
 * global and increasing (row identity, ordering, SIEM cursors); hash links are per tenant.
 */
export async function lastSeq(db: Db): Promise<number> {
  // tenant-scope: system-job (seq is allocated across tenants)
  const last = await db.selectFrom('audit_log').select('seq').orderBy('seq', 'desc').limit(1).executeTakeFirst();
  if (last) return Number(last.seq);
  const head = await db.selectFrom('audit_chain_heads').select((eb) => eb.fn.max('seq').as('seq')).executeTakeFirst();
  return Number(head?.seq ?? 0);
}

/** The head of a tenant's chain (multi-tenancy spec §4.5): the last (seq, hash) written for it, else its genesis. */
export async function tenantHead(db: Db, installId: string, tenantId: string): Promise<{ seq: number; hash: string }> {
  const h = await db.selectFrom('audit_chain_heads').select(['seq', 'hash']).where('tenant_id', '=', tenantId).executeTakeFirst();
  return h ? { seq: Number(h.seq), hash: h.hash } : { seq: 0, hash: genesisPrev(installId, tenantId) };
}

/** The seq up to which rows belong to the legacy instance-wide chain (0 on an install that started with per-tenant chains). */
export async function legacyChainEnd(db: Db): Promise<{ seq: number; hash: string }> {
  const h = await db.selectFrom('audit_chain_heads').select(['seq', 'hash']).where('tenant_id', '=', LEGACY_CHAIN_ID).executeTakeFirst();
  return { seq: Number(h?.seq ?? 0), hash: h?.hash ?? '' };
}

/** Backoff after consecutive transient flush failures: 1 s, 2 s, 4 s … capped. */
const BACKOFF_MAX_MS = 30_000;
/** A batch holding a row that failed this many flushes in a row is written in halves (bisected): see `isolate`. */
export const ISOLATE_AFTER = 3;
/** A row that failed this many flushes in a row, and fails alone while the database takes other writes, is quarantined. */
export const QUARANTINE_AFTER = 5;
/** The queue is "backed up" (loud log, degraded status) from this share of `queueMax` until it drains below half of it. */
const HIGH_WATER = 0.5;

/**
 * Batching hash-chain writer (Hub backend §9.1; Neurouter §17.1). `record()` never blocks: events go into a bounded
 * queue (10k). The flusher runs every 200 ms or 200 events: redact → assign
 * contiguous `seq` and chain hashes under the audit lock (PG advisory xact lock / SQLite write
 * transaction) → insert (+ FTS5 rows on SQLite).
 *
 * Failures (0.4.0, staging F1): a transient failure (connection, lock, timeout) puts the batch back at the head and
 * retries with backoff. A data error (a row the database rejects, e.g. a non-uuid id on Postgres) never blocks the
 * queue: the batch is retried row by row and each rejected row is replaced, in its place in the chain, by a minimal
 * `audit.write_failed` record (same tenant, ts and kind of event; the original id in `target_id`), logged at error
 * and counted (`quarantined`). If even that record can't be written, the failure is treated as transient (the
 * database itself is broken) and the row stays at the head.
 *
 * Rows never fail on their data in the writer itself: every string is made well-formed Unicode before it is stored
 * and hashed (`prepare`; chain.ts), and an error serializing or hashing a row is an `AuditDataError` (quarantined,
 * never retried). As a last resort, a batch holding a row that failed `ISOLATE_AFTER` flushes in a row is bisected
 * (`isolate`): the halves that write are written, and a single row that still fails after `QUARANTINE_AFTER` flushes,
 * while the database takes its `audit.write_failed` record, is quarantined. During an outage the record fails too,
 * so nothing is quarantined and the rows stay queued.
 *
 * Batches mix rows of many tenants, so the writes and `onCommitted` never run in the async context
 * (AsyncLocalStorage) of the request whose event happened to start the timer or that awaits `flush()`: they
 * run in the context captured when the writer was constructed (boot).
 */
export class AuditWriter {
  private queue: AuditEventInput[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<boolean> | null = null;
  private closed = false;
  private readonly queueMax: number;
  private readonly batchMax: number;
  private readonly intervalMs: number;
  droppedTotal = 0;
  quarantinedTotal = 0;
  lastError: string | null = null;
  /** Epoch ms of the first of the current run of failed flushes (null while writes succeed). */
  failingSince: number | null = null;
  private consecutiveFailures = 0;
  private backedUp = false;
  /** Failed flushes per queued row (the safety net: `isolate`). */
  private readonly attempts = new WeakMap<AuditEventInput, number>();
  /** Runs a function in the construction-time async context (detached from any request). */
  private readonly detached = AsyncLocalStorage.snapshot();

  constructor(private readonly o: AuditWriterOptions) {
    this.queueMax = o.queueMax ?? 10_000;
    this.batchMax = o.batchMax ?? 200;
    this.intervalMs = o.flushIntervalMs ?? 200;
  }

  get depth(): number {
    return this.queue.length;
  }

  /** False when new tool calls must fail closed (queue full and `auditFailClosed`). */
  canAccept(): boolean {
    return this.queue.length < this.queueMax || !this.o.failClosed();
  }

  /** Writer health for readiness and the console (per instance). */
  status(): AuditStats {
    const degraded = this.failingSince !== null ? 'write_failing' : this.backedUp ? 'backlog' : null;
    return {
      state: degraded ? 'degraded' : 'ok',
      reason: degraded,
      queueDepth: this.queue.length,
      queueMax: this.queueMax,
      dropped: this.droppedTotal,
      quarantined: this.quarantinedTotal,
      lastError: this.lastError,
      failingSince: this.failingSince,
    };
  }

  record(e: AuditEventInput): boolean {
    if (this.queue.length >= this.queueMax) {
      if (this.droppedTotal === 0 || this.droppedTotal % 1000 === 0) this.o.log.error({ dropped: this.droppedTotal + 1, queueMax: this.queueMax, lastError: this.lastError }, 'audit queue full; events dropped');
      this.droppedTotal++;
      this.o.hooks?.dropped?.();
      return !this.o.failClosed();
    }
    this.queue.push(e);
    this.o.hooks?.queueDepth?.(this.queue.length);
    this.watchBacklog();
    if (this.queue.length >= this.batchMax) void this.flushSoon(0);
    else void this.flushSoon(this.intervalMs);
    return true;
  }

  private flushSoon(delay: number): void {
    if (this.closed) return;
    if (delay === 0) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      void this.detached(() => this.flush()).catch(() => {});
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.detached(() => {
        this.timer = null;
        void this.flush().catch(() => {});
      });
    }, delay);
    this.timer.unref?.();
  }

  private watchBacklog(): void {
    const depth = this.queue.length;
    if (!this.backedUp && depth >= this.queueMax * HIGH_WATER) {
      this.backedUp = true;
      this.o.log.error({ queueDepth: depth, queueMax: this.queueMax, lastError: this.lastError }, 'audit queue backing up');
    } else if (this.backedUp && depth < (this.queueMax * HIGH_WATER) / 2) {
      this.backedUp = false;
      this.o.log.warn({ queueDepth: depth, queueMax: this.queueMax }, 'audit queue drained');
    }
  }

  private backoffMs(): number {
    return Math.min(BACKOFF_MAX_MS, 1000 * 2 ** Math.max(0, this.consecutiveFailures - 1));
  }

  /**
   * Flushes everything queued (in batches). Resolves when the queue is empty, the deadline passes or a batch fails
   * transiently (then a retry is scheduled with backoff; with `retryUntilDeadline`, it retries until the deadline).
   */
  async flush(deadlineMs?: number, opts: { retryUntilDeadline?: boolean } = {}): Promise<void> {
    const until = deadlineMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + deadlineMs;
    while (this.flushing) await this.flushing.catch(() => false);
    while (this.queue.length && Date.now() < until) {
      const batch = this.queue.splice(0, this.batchMax);
      this.flushing = this.detached(() => this.writeOrIsolate(batch));
      const ok = await this.flushing.finally(() => {
        this.flushing = null;
        this.o.hooks?.queueDepth?.(this.queue.length);
        this.watchBacklog();
      });
      if (ok) continue;
      if (opts.retryUntilDeadline && Number.isFinite(until)) {
        const wait = Math.min(this.backoffMs(), until - Date.now());
        if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 500)));
        continue;
      }
      if (!this.closed) this.flushSoon(this.backoffMs());
      return;
    }
  }

  /** Stops the timer and flushes with a deadline (shutdown), retrying transient failures until then; logs what is lost. */
  async close(deadlineMs = 10_000): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.closed = true;
    try {
      await this.flush(deadlineMs, { retryUntilDeadline: true });
    } finally {
      if (this.queue.length) this.o.log.error({ lost: this.queue.length, lastError: this.lastError }, 'audit events not written before shutdown');
    }
  }

  /**
   * Writes a batch; true when every row is in the chain (as itself or as an `audit.write_failed` record). False on a
   * transient failure: the unwritten rows are back at the head of the queue.
   */
  private async writeOrIsolate(batch: AuditEventInput[]): Promise<boolean> {
    if (batch.some((e) => (this.attempts.get(e) ?? 0) >= ISOLATE_AFTER)) return this.isolate(batch);
    try {
      await this.writeBatch(batch);
      return this.succeeded();
    } catch (err) {
      if (auditErrorKind(err) !== 'data') return this.failed(err, batch);
      // a data error: row by row, so only the rows the database rejects are set aside and the rest keep flowing
      for (let i = 0; i < batch.length; i++) {
        let rowErr: unknown = err;
        if (batch.length > 1) {
          try {
            await this.writeBatch([batch[i]!]);
            continue;
          } catch (e) {
            rowErr = e;
          }
        }
        if (auditErrorKind(rowErr) !== 'data' || !(await this.quarantine(batch[i]!, rowErr))) return this.failed(rowErr, batch.slice(i));
      }
      return this.succeeded();
    }
  }

  /**
   * The safety net for a batch that keeps failing transiently: written in halves, recursively, in order. The rows of
   * the halves that write are committed; at the first single row that still fails, the rest (that row and every row
   * after it) go back to the head of the queue. A single row that fails on its data, or that failed
   * `QUARANTINE_AFTER` flushes in a row, is quarantined when the database takes its `audit.write_failed` record (the
   * proof that the row, not the database, is the problem); otherwise it stays queued.
   */
  private async isolate(batch: AuditEventInput[]): Promise<boolean> {
    const out = await this.writeHalves(batch);
    return out.ok ? this.succeeded() : this.failed(out.err, out.rest);
  }

  private async writeHalves(rows: AuditEventInput[]): Promise<{ ok: true } | { ok: false; err: unknown; rest: AuditEventInput[] }> {
    try {
      await this.writeBatch(rows);
      return { ok: true };
    } catch (err) {
      if (rows.length === 1) {
        const e = rows[0]!;
        const failures = (this.attempts.get(e) ?? 0) + 1;
        const data = auditErrorKind(err) === 'data';
        if (data || failures >= QUARANTINE_AFTER) {
          const why = data ? err : new AuditDataError(`audit event ${String(e.id)} failed ${failures} writes in a row while other writes succeed: ${(err as Error)?.message ?? String(err)}`, { cause: err });
          if (await this.quarantine(e, why)) return { ok: true };
        }
        return { ok: false, err, rest: rows };
      }
      const mid = Math.ceil(rows.length / 2);
      const left = await this.writeHalves(rows.slice(0, mid));
      if (!left.ok) return { ok: false, err: left.err, rest: [...left.rest, ...rows.slice(mid)] };
      return this.writeHalves(rows.slice(mid));
    }
  }

  private succeeded(): boolean {
    this.lastError = null;
    this.failingSince = null;
    this.consecutiveFailures = 0;
    return true;
  }

  private failed(err: unknown, rows: AuditEventInput[]): boolean {
    this.lastError = (err as Error).message;
    this.failingSince ??= Date.now();
    this.consecutiveFailures++;
    const room = Math.max(0, this.queueMax - this.queue.length);
    if (rows.length > room) {
      this.droppedTotal += rows.length - room;
      for (let i = room; i < rows.length; i++) this.o.hooks?.dropped?.();
    }
    for (const e of rows) this.attempts.set(e, (this.attempts.get(e) ?? 0) + 1);
    this.queue.unshift(...rows.slice(0, room));
    this.o.log.error({ err, rows: rows.length, attempt: this.consecutiveFailures, queueDepth: this.queue.length, retryInMs: this.backoffMs() }, 'audit flush failed; batch re-queued');
    return false;
  }

  /** Replaces a rejected event with a minimal `audit.write_failed` record (its tenant, else the platform scope). */
  private async quarantine(e: AuditEventInput, err: unknown): Promise<boolean> {
    const code = safeText((err as { code?: unknown }).code, 100) ?? 'unknown';
    const message = safeText((err as Error).message, 500) ?? 'unknown error';
    const ids = { auditId: e.id, kind: e.kind, action: e.action ?? null, toolName: e.toolName ?? null, tenantId: e.tenantId, userId: e.userId ?? null, apiKeyId: e.apiKeyId ?? null, serverId: e.serverId ?? null, via: e.via ?? null };
    this.o.log.error({ ...ids, code, err }, 'audit event rejected by the database; written as audit.write_failed');
    const ts = Number.isFinite(e.ts) ? e.ts : this.o.clock.now();
    const marker = (tenantId: string): AuditEventInput => ({
      id: newId(),
      ts,
      kind: 'admin_action',
      tenantId,
      action: 'audit.write_failed',
      targetType: 'audit_event',
      targetId: safeText(e.id, 200),
      decision: 'allowed',
      status: 'tool_error', // the closest AuditStatus to "not recorded"; errorCode says why
      errorCode: code,
      errorMessage: message,
      decisionReason: `${safeText(e.kind, 40)}${e.action ? ` ${safeText(e.action, 200)}` : ''}${e.toolName ? ` ${safeText(e.toolName, 200)}` : ''}`,
      params: { original: { id: safeText(e.id), kind: safeText(e.kind, 40), action: safeText(e.action, 200), toolName: safeText(e.toolName), via: safeText(e.via, 40), principalType: safeText(e.principalType, 40), requestId: safeText(e.requestId, 100) } },
    });
    const tenants = typeof e.tenantId === 'string' && UUID_RE.test(e.tenantId) ? [e.tenantId, INSTANCE_SCOPE_ID] : [INSTANCE_SCOPE_ID];
    for (const t of tenants) {
      try {
        await this.writeBatch([marker(t)]);
        this.quarantinedTotal++;
        this.o.hooks?.quarantined?.();
        return true;
      } catch (markerErr) {
        if (auditErrorKind(markerErr) !== 'data') return false;
      }
    }
    return false;
  }

  /**
   * The row to store and hash. Every string in it is well-formed Unicode (lone surrogates → U+FFFD, in JSON values
   * and their keys too; text cut without splitting a surrogate pair): request and upstream data can hold lone
   * surrogates, which RFC 8785 refuses and a database stores altered (text) or refuses (jsonb). Sanitizing before both storing and
   * hashing keeps the stored row equal to the hashed one, so the chain verifies later.
   */
  private prepare(e: AuditEventInput, ctx: AuditWriteContext): Omit<AuditLogTable, 'seq' | 'prev_hash' | 'hash'> {
    const wf = toWellFormedJson;
    const params = e.params === undefined || e.params === null ? null : wf(ctx.redactor.redact(e.params).value);
    const changes = e.changes ? wf(ctx.redactor.redact({ before: e.changes.before ?? null, after: e.changes.after ?? null }).value) : null;
    let outputSize: number | null = null;
    let outputHash: string | null = null;
    let outputFull: unknown = null;
    if (e.output !== undefined && e.output !== null) {
      const json = JSON.stringify(e.output);
      outputSize = Buffer.byteLength(json, 'utf8');
      try {
        // of the output as received (a lone surrogate hashed as U+FFFD: hashCanonical)
        outputHash = hashCanonical(e.output);
      } catch {
        outputHash = null;
      }
      if (ctx.storeFullOutput && outputSize <= ctx.fullOutputMaxBytes) outputFull = wf(ctx.redactor.redact(e.output).value);
    }
    const previewSrc = e.outputPreview !== undefined ? e.outputPreview : e.output;
    const outputPreview = previewSrc === undefined || previewSrc === null ? null : previewOf(wf(ctx.redactor.redact(previewSrc).value));
    const policyTrail = e.policyTrail ? wf(ctx.redactor.redact(e.policyTrail).value) : null;
    const snapshot = principalAttrsSnapshot(e.principalAttrs, ctx.principalAttrs);
    const principalAttrs = snapshot === null ? null : wf(ctx.redactor.redact(snapshot).value);
    const s = (v: string | null | undefined, max = 2000) => (v === undefined || v === null ? null : cutWellFormed(v, max));
    const row: Omit<AuditLogTable, 'seq' | 'prev_hash' | 'hash'> = {
      id: e.id,
      ts: e.ts,
      kind: e.kind,
      request_id: e.requestId ?? null,
      tenant_id: e.tenantId,
      user_id: e.userId ?? null,
      api_key_id: e.apiKeyId ?? null,
      principal_type: e.principalType ?? null,
      external_subject: s(e.externalSubject, 300),
      credential_key: s(e.credentialKey, 300),
      oauth_client_id: e.oauthClientId ?? null,
      client_name: s(e.clientName, 200),
      client_version: s(e.clientVersion, 100),
      protocol_version: s(e.protocolVersion, 40),
      client_era: s(e.clientEra, 20),
      server_id: e.serverId ?? null,
      environment_id: e.environmentId ?? null,
      environment_kind: e.environmentKind ?? null,
      task_id: e.taskId ?? null,
      script_run_id: e.scriptRunId ?? null,
      via: e.via ?? null,
      mode: e.mode ?? null,
      write: e.write ? 1 : 0,
      dry_run: e.dryRun ? 1 : 0,
      confirm: e.confirm ?? null,
      policy_trail: policyTrail === null ? null : toJsonColumn(policyTrail),
      error_id: e.errorId ?? null,
      upstream_status: e.upstreamStatus ?? null,
      tool_id: e.toolId ?? null,
      tool_name: s(e.toolName, 300),
      action: s(e.action, 200),
      target_type: s(e.targetType, 50),
      target_id: s(e.targetId, 200),
      decision: e.decision,
      decision_reason: s(e.decisionReason, 1000),
      status: e.status,
      params_redacted: params === null ? null : toJsonColumn(params),
      params_text: params === null ? null : paramsText(params, ctx.searchParamKeys),
      changes: changes === null ? null : toJsonColumn(changes),
      output_size: outputSize,
      output_hash: outputHash,
      output_full: outputFull === null ? null : toJsonColumn(outputFull),
      output_preview: outputPreview === null ? null : toJsonColumn(outputPreview),
      latency_ms: e.latencyMs === undefined || e.latencyMs === null ? null : Math.max(0, Math.round(e.latencyMs)),
      upstream_latency_ms: e.upstreamLatencyMs === undefined || e.upstreamLatencyMs === null ? null : Math.max(0, Math.round(e.upstreamLatencyMs)),
      error_code: s(e.errorCode, 100),
      error_message: s(e.errorMessage, 2000),
      trace_id: s(e.traceId, 64),
      span_id: s(e.spanId, 32),
      ip: s(e.ip, 100),
      user_agent: s(e.userAgent, 512),
      principal_attrs: principalAttrs === null ? null : toJsonColumn(principalAttrs),
    };
    // the columns taken as given (ids, enums): well-formed too
    for (const [k, v] of Object.entries(row)) if (typeof v === 'string' && !v.isWellFormed()) (row as Record<string, unknown>)[k] = v.toWellFormed();
    return row;
  }

  private async writeBatch(batch: AuditEventInput[]): Promise<void> {
    const started = performance.now();
    if (this.o.enrich) await this.o.enrich(batch);
    const ctx = await this.o.context();
    const perTenant = new Map<string, AuditWriteContext>();
    if (this.o.tenantContext) for (const t of new Set(batch.map((e) => e.tenantId))) perTenant.set(t, { ...ctx, ...(await this.o.tenantContext(t)) });
    const prepared = batch.map((e) => {
      try {
        return this.prepare(e, perTenant.get(e.tenantId) ?? ctx);
      } catch (err) {
        throw new AuditDataError(`audit event ${e.id} could not be serialized: ${(err as Error).message}`, { cause: err });
      }
    });
    const committed: AuditLogTable[] = [];
    await this.o.db.transaction().execute(async (trx) => {
      if (this.o.dialect === 'postgres') await sql`select pg_advisory_xact_lock(${sql.lit(AUDIT_LOCK_ID.toString())}::bigint)`.execute(trx);
      // one global, contiguous seq; one hash chain per tenant (spec §4.5)
      let seq = await lastSeq(trx);
      const heads = new Map<string, { seq: number; hash: string }>();
      for (const t of new Set(prepared.map((p) => p.tenant_id))) heads.set(t, await tenantHead(trx, ctx.installId, t));
      for (let i = 0; i < prepared.length; i++) {
        seq++;
        const head = heads.get(prepared[i]!.tenant_id)!;
        const row = { ...prepared[i]!, seq, prev_hash: head.hash, hash: '' } as AuditLogTable;
        try {
          row.hash = hashRow(head.hash, row as unknown as Record<string, unknown>);
        } catch (err) {
          // the same row fails every time (a value RFC 8785 refuses): never a transient failure
          throw new AuditDataError(`audit event ${row.id} could not be hashed: ${(err as Error).message}`, { cause: err });
        }
        heads.set(row.tenant_id, { seq, hash: row.hash });
        committed.push(row);
      }
      const now = this.o.clock.now();
      for (const [tenantId, h] of heads) {
        await trx
          .insertInto('audit_chain_heads')
          .values({ tenant_id: tenantId, seq: h.seq, hash: h.hash, updated_at: now })
          .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ seq: h.seq, hash: h.hash, updated_at: now }))
          .execute();
      }
      // chunk inserts to stay under SQLite's bound-parameter limit (~40 columns per row)
      for (let i = 0; i < committed.length; i += 50) {
        const chunk = committed.slice(i, i + 50);
        // `principal_attrs` (0025) is named only when set: a writer whose organization captures nothing still writes to
        // an audit database the migration has not reached yet (rolling deploys, migrations run separately)
        await trx.insertInto('audit_log').values(chunk.map(({ principal_attrs, ...r }) => (principal_attrs === null ? r : { ...r, principal_attrs }))).execute();
        if (this.o.dialect === 'sqlite') {
          for (const r of chunk) {
            await sql`insert into audit_fts(rowid, params_text, tool_name, error_message, decision_reason) values (${r.seq}, ${r.params_text}, ${r.tool_name}, ${r.error_message}, ${r.decision_reason})`.execute(trx);
          }
        }
      }
    });
    this.o.hooks?.flushed?.((performance.now() - started) / 1000, committed.length);
    try {
      this.o.onCommitted?.(committed);
    } catch (err) {
      this.o.log.warn({ err }, 'audit post-commit hook failed');
    }
  }
}
