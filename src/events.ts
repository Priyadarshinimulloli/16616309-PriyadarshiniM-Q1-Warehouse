import type { InventoryEvent } from './types.js';

export type InventoryEventListener = (event: InventoryEvent) => void;

/**
 * In-process pub/sub for inventory change events.
 * Events are published only after the database transaction commits.
 */
export class InventoryEventBus {
  private readonly listeners = new Set<InventoryEventListener>();

  subscribe(listener: InventoryEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(events: InventoryEvent[]): void {
    for (const event of events) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (err) {
          console.error('Inventory event listener failed:', err);
        }
      }
    }
  }
}
