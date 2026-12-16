import { canonicalJson } from '../lib/jcs.js';
import { hkdf, hmacSha256Hex, sha256Hex, timingSafeEqualStr } from '../lib/crypto.js';
import { createHash } from 'node:crypto';

/**
 * Pure hash-chain functions (backend §9.3; per-tenant chains: multi-tenancy spec §4.5).
 *
 *   genesis_prev = sha256("neurouter-core-audit-genesis:" + install_id + ":" + tenant_id)
 *                  (the legacy instance-wide chain, rows before 0015: sha256("neurouter-core-audit-genesis:" + install_id))
 *   entry_body   = JCS({ seq, id, ts, kind, …, session_id, ip, user_agent })   // nulls explicit
 *                  (+ OPTIONAL_CHAIN_FIELDS, only when set: older rows hash unchanged)
 *   hash(n)      = hex(sha256(hexToBytes(prev_hash) || 0x1E || utf8(entry_body)))
 *   checkpoint   = { seq, hash, kind, key_id, mac: hex(HMAC-SHA256(auditMacKey, "ckpt|tenant_id|seq|hash|kind")) }
 *                  (legacy chain checkpoints: "ckpt|seq|hash|kind")
 *
 * Every tenant has its own chain: a row's `prev_hash` is the hash of the previous row of the same
 * tenant, so a tenant can verify and export its chain without seeing other tenants' hashes.
 *
 * Every string a row holds (text columns, and keys and strings inside JSON columns) is well-formed Unicode: the
 * writer replaces each lone UTF-16 surrogate with U+FFFD (`toWellFormed`) before the row is stored and hashed
 * (writer.ts `prepare`), and truncation never splits a surrogate pair. So `entry_body` always canonicalizes, and the
 * row as stored (and read back for verification and export) is exactly the value that was hashed.
 */
export const CHAIN_FIELDS = [
  'seq', 'id', 'ts', 'kind', 'request_id', 'user_id', 'api_key_id', 'oauth_client_id', 'client_name',
  'client_version', 'protocol_version', 'client_era', 'server_id', 'tool_id', 'tool_name', 'action', 'target_type',
  'target_id', 'decision', 'decision_reason', 'status', 'params_redacted', 'changes', 'output_size', 'output_hash',
  'output_full', 'latency_ms', 'upstream_latency_ms', 'error_code', 'error_message', 'trace_id', 'span_id',
  'ip', 'user_agent',
  // Neurouter additions (§17.1)
  'tenant_id', 'environment_id', 'environment_kind', 'task_id', 'script_run_id', 'via', 'mode', 'write',
  'dry_run', 'confirm', 'policy_trail', 'error_id', 'upstream_status', 'principal_type', 'external_subject', 'credential_key',
] as const;
/**
 * Fields added later that the chain covers only when they are set (non-null): a row without them hashes exactly as
 * before, so adding one never breaks the verification of older rows. `principal_attrs` (0025): opt-in identity snapshot.
 */
export const OPTIONAL_CHAIN_FIELDS = ['principal_attrs'] as const;
export type OptionalChainField = (typeof OPTIONAL_CHAIN_FIELDS)[number];
export type ChainField = (typeof CHAIN_FIELDS)[number];
export type ChainEntry = { [K in ChainField]: unknown } & { [K in OptionalChainField]?: unknown };

export type CheckpointKind = 'periodic' | 'retention_cut' | 'key_rotation';

const JSON_FIELDS = new Set<ChainField | OptionalChainField>(['params_redacted', 'changes', 'output_full', 'policy_trail', 'principal_attrs']);
const INT_FIELDS = new Set<ChainField>(['seq', 'ts', 'output_size', 'latency_ms', 'upstream_latency_ms', 'write', 'dry_run', 'upstream_status']);

/** `audit_chain_heads` key of the legacy instance-wide chain (the rows written before per-tenant chains). */
export const LEGACY_CHAIN_ID = '00000000-0000-0000-0000-000000000000';

/** Genesis `prev_hash` of a tenant's chain, or of the legacy instance-wide chain without `tenantId`. */
export function genesisPrev(installId: string, tenantId?: string): string {
  return sha256Hex(tenantId === undefined ? `neurouter-core-audit-genesis:${installId}` : `neurouter-core-audit-genesis:${installId}:${tenantId}`);
}

/**
 * Normalizes a stored row (or a row about to be stored) into the exact value the chain covers:
 * JSON columns parsed (TEXT in SQLite, jsonb in PG), integers as numbers, missing values as null.
 */
export function chainEntry(row: Record<string, unknown>): ChainEntry {
  const out = {} as Record<ChainField, unknown>;
  for (const f of CHAIN_FIELDS) {
    let v = row[f];
    if (v === undefined) v = null;
    if (v !== null && JSON_FIELDS.has(f) && typeof v === 'string') v = JSON.parse(v) as unknown;
    if (v !== null && INT_FIELDS.has(f)) v = Number(v);
    out[f] = v;
  }
  for (const f of OPTIONAL_CHAIN_FIELDS) {
    let v = row[f];
    if (v === undefined || v === null) continue;
    if (JSON_FIELDS.has(f) && typeof v === 'string') v = JSON.parse(v) as unknown;
    (out as Record<string, unknown>)[f] = v;
  }
  return out as ChainEntry;
}

export function entryBody(row: Record<string, unknown>): string {
  return canonicalJson(chainEntry(row));
}

export function computeHash(prevHash: string, body: string): string {
  return createHash('sha256').update(Buffer.from(prevHash, 'hex')).update(Buffer.from([0x1e])).update(body, 'utf8').digest('hex');
}

export function hashRow(prevHash: string, row: Record<string, unknown>): string {
  return computeHash(prevHash, entryBody(row));
}

/** Audit MAC key, derived from a KEK (so DB write access alone can't forge checkpoints). */
export function auditMacKey(kek: Buffer): Buffer {
  return hkdf(kek, 'neurouter-core:audit-checkpoint-mac');
}

/** Checkpoint MAC; a tenant chain's checkpoint binds the tenant (it can't be moved to another tenant's chain). */
export function checkpointMac(macKey: Buffer, seq: number, hash: string, kind: CheckpointKind, tenantId: string | null = null): string {
  return hmacSha256Hex(macKey, tenantId === null ? `ckpt|${seq}|${hash}|${kind}` : `ckpt|${tenantId}|${seq}|${hash}|${kind}`);
}

export function verifyCheckpointMac(macKey: Buffer, cp: { seq: number; hash: string; kind: CheckpointKind; mac: string; tenantId?: string | null }): boolean {
  return timingSafeEqualStr(checkpointMac(macKey, Number(cp.seq), cp.hash, cp.kind, cp.tenantId ?? null), cp.mac);
}
