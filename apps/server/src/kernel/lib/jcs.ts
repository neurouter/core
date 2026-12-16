import canonicalize from 'canonicalize';
import { sha256Hex } from './crypto.js';
import { toWellFormedJson } from './well-formed.js';

/** A value RFC 8785 cannot serialize: a lone UTF-16 surrogate, NaN or Infinity, a cycle, a BigInt. */
export class CanonicalJsonError extends Error {
  readonly code = 'canonical_json_invalid';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CanonicalJsonError';
  }
}

/** RFC 8785 JSON Canonicalization Scheme. Strict: throws `CanonicalJsonError` on a value it cannot serialize. */
export function canonicalJson(value: unknown): string {
  let s: string | undefined;
  try {
    s = canonicalize(value);
  } catch (err) {
    throw new CanonicalJsonError(`Value cannot be canonicalized: ${(err as Error).message}`, { cause: err });
  }
  if (s === undefined) throw new CanonicalJsonError('Value cannot be canonicalized');
  return s;
}

/**
 * sha256 hex of the canonical JSON (tool definition hashes, binding and state keys, audit output hashes).
 *
 * Never throws on a string that is not well-formed: such a value is hashed as its `toWellFormedJson` form (each lone
 * surrogate as U+FFFD). Request inputs that reach a binding hash (arguments, script inputs) are refused unless
 * well-formed (MCP boundary and pipeline), so for every accepted input the hash is the strict RFC 8785 hash; the
 * fallback only keeps data the gateway does not control (upstream responses, stored configuration) from turning
 * a hash into a failed request. Values that are well-formed hash exactly as before.
 */
export function hashCanonical(value: unknown): string {
  let s: string;
  try {
    s = canonicalJson(value);
  } catch {
    s = canonicalJson(toWellFormedJson(value));
  }
  return sha256Hex(s);
}
