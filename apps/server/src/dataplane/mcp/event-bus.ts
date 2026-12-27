import type { ServerEvent, ServerEventBus } from '@modelcontextprotocol/server';
import type { CoordinationStore, Json } from '../../kernel/coordination/types.js';

export const MCP_EVENTS_CHANNEL = 'mcp.events';

/** Config signals within this window become one `tools/list_changed` (one change sends several). */
export const LIST_CHANGED_COALESCE_MS = 250;

/**
 * Multi-replica `ServerEventBus` (backend §12.3): `publish` fans out through the coordination
 * store; every replica delivers to its local `subscriptions/listen` streams. Events are global
 * "list changed" signals; clients re-fetch per-principal lists, so nothing leaks.
 *
 * `deliverLocal` hands an event to this replica's streams only. A signal that already reaches every replica
 * (`config.changed`) is delivered that way: re-publishing it from each replica sent every client one copy per
 * replica (L4).
 */
export class CoordinationEventBus implements ServerEventBus {
  private readonly listeners = new Set<(e: ServerEvent) => void>();
  private readonly unsubscribe: () => void;

  constructor(private readonly coord: CoordinationStore) {
    this.unsubscribe = coord.subscribe(MCP_EVENTS_CHANNEL, (payload) => this.deliverLocal(payload as unknown as ServerEvent));
  }

  publish(event: ServerEvent): void {
    void this.coord.publish(MCP_EVENTS_CHANNEL, event as unknown as Json);
  }

  /** Delivers to this replica's listeners only (for signals every replica receives anyway). */
  deliverLocal(event: ServerEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(event);
      } catch {
        // a throwing listener must not stop delivery to the others
      }
    }
  }

  subscribe(listener: (event: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  close(): void {
    this.unsubscribe();
    this.listeners.clear();
  }
}
