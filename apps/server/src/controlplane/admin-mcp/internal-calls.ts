import { randomBytes } from 'node:crypto';
import { timingSafeEqualStr } from '../../kernel/lib/crypto.js';
import type { SystemCallIdentity } from '../../kernel/admin-mcp/upstream.js';

/**
 * In-process admin calls (docs/admin-mcp.md, "How a call runs"): the invoker registers the call's identity under a
 * random id and injects the request with a per-boot secret. `installWebAuth` accepts a request as an admin call only
 * when both headers match (timing-safe); a request from the network carrying either header is refused (400). The
 * entry is removed when the call ends.
 */
export class InternalCalls {
  private readonly secret = randomBytes(32).toString('base64url');
  private readonly calls = new Map<string, SystemCallIdentity>();

  /** Registers a call; `release` must be called when it ends. */
  open(identity: SystemCallIdentity): { headers: Record<string, string>; release: () => void } {
    const id = randomBytes(18).toString('base64url');
    this.calls.set(id, identity);
    return { headers: { 'x-neurouter-internal': this.secret, 'x-neurouter-admin-call': id }, release: () => void this.calls.delete(id) };
  }

  /** The call's identity, or null when the headers are not this process's (wrong secret, unknown or ended call). */
  resolve(secret: unknown, callId: unknown): SystemCallIdentity | null {
    if (typeof secret !== 'string' || typeof callId !== 'string') return null;
    if (!timingSafeEqualStr(secret, this.secret)) return null;
    return this.calls.get(callId) ?? null;
  }

  get size(): number {
    return this.calls.size;
  }
}
