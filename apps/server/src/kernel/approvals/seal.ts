import { gunzipSync, gzipSync } from 'node:zlib';
import { hkdf } from '../lib/crypto.js';
import { canonicalJson } from '../lib/jcs.js';
import { open, pack, seal, unpack } from '../secrets/envelope.js';
import type { Keyring } from '../secrets/keyring.js';

/**
 * A suspended script, sealed (docs/approvals.md). Monty does not authenticate snapshots ("only load unmodified bytes from a
 * trusted producer"; a flipped byte loads and runs), so the snapshot and what the resume needs (the code, the inputs,
 * the plan) are encrypted with AES-256-GCM under a key derived from the keyring, and the associated data binds them
 * to the run: a snapshot can't be read, changed, or resumed by another credential, for another plan, after its
 * expiry, or on another executor build.
 */
export interface SuspensionBinding {
  v: 1;
  /** `call`: a one-call approval (a direct tool call; no script, no snapshot). Absent: a suspended script. */
  kind?: 'call';
  approvalId: string;
  runId: string;
  tenantId: string;
  envId: string;
  codeHash: string;
  inputsHash: string;
  planHash: string;
  credentialKey: string;
  principalId: string;
  buildHash: string;
  /** Policy revisions in effect at the dry run (`env`: the environment set's hash until stored revisions exist). */
  policyRev: { org: string | null; env: string };
  montyVersion: string;
  executorVersion: string;
  executorBinarySha256: string;
  /** Expiry, epoch ms. */
  exp: number;
}

/** A planned write as the resume needs it (its policy outcome at the dry run). */
export interface SealedWrite {
  tool: string;
  argsHash: string;
  arguments: Record<string, unknown>;
  /** Approval policy ids the write needed (empty: it passed without one). */
  approval: string[];
}

export interface SuspensionPayload {
  code: string;
  inputs: Record<string, unknown>;
  /** The dry run's frozen clock and seed (the resumed feed must read the same). */
  osPolicy: { datetime: string; seed: number };
  /** Wall time the dry run had used when it reached the first write (the resumed run gets the rest). */
  elapsedMs: number;
  contract: 1 | 2;
  writes: SealedWrite[];
  snapshot: Buffer;
}

const INFO = 'neurouter-core:script-suspension';
const AAD_PREFIX = 'neurouter-core:script-suspension:v1|';

export const bindingAad = (b: SuspensionBinding): string => `${AAD_PREFIX}${canonicalJson(b)}`;

export function sealSuspension(keyring: Keyring, binding: SuspensionBinding, payload: SuspensionPayload): { kekId: string; sealed: Buffer } {
  const { snapshot, ...rest } = payload;
  const head = Buffer.from(JSON.stringify(rest), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length, 0);
  const plain = gzipSync(Buffer.concat([len, head, snapshot]), { level: 6 });
  const kekId = keyring.activeKekId;
  return { kekId, sealed: pack(seal(hkdf(keyring.derivationKey(kekId), INFO), plain, bindingAad(binding))) };
}

export class SuspensionSealError extends Error {
  constructor(message = 'the suspended script could not be opened (tampered, or bound to another run, credential or version)') {
    super(message);
    this.name = 'SuspensionSealError';
  }
}

/** Opens a sealed suspension with the binding the caller expects now; any difference fails (`SuspensionSealError`). */
export function openSuspension(keyring: Keyring, kekId: string, sealed: Buffer, binding: SuspensionBinding): SuspensionPayload {
  if (!keyring.has(kekId)) throw new SuspensionSealError('the key the script was sealed with is no longer configured');
  let plain: Buffer;
  try {
    plain = gunzipSync(open(hkdf(keyring.derivationKey(kekId), INFO), unpack(sealed), bindingAad(binding)));
  } catch {
    throw new SuspensionSealError();
  }
  const n = plain.readUInt32BE(0);
  const rest = JSON.parse(plain.subarray(4, 4 + n).toString('utf8')) as Omit<SuspensionPayload, 'snapshot'>;
  return { ...rest, snapshot: Buffer.from(plain.subarray(4 + n)) };
}
