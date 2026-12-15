import type { ServerResponse } from 'node:http';
import type { InventoryEventBus } from './events.js';
import type { InventoryEvent } from './types.js';

const HEARTBEAT_INTERVAL_MS = 15_000;
/** A subscriber with more than this many unsent bytes is considered stuck and dropped. */
const MAX_CLIENT_BUFFER_BYTES = 1_048_576; // 1 MiB

/** Format one inventory change as a Server-Sent Events frame. */
export function formatSseEvent(event: InventoryEvent): string {
  return (
    `id: ${event.seq}:${event.bin.bin_code}\n` +
    `event: inventory.updated\n` +
    `data: ${JSON.stringify(event)}\n\n`
  );
}

export interface SseConnection {
  readonly closed: boolean;
  close(): void;
}

/**
 * Attach one SSE subscriber to an HTTP response.
 *
 * - Sends headers immediately and a `retry:` hint, then pushes every event
 *   published on the bus (events are published only after a DB commit).
 * - Sends a heartbeat comment every 15s so idle proxies keep the connection open.
 * - Slow/stuck clients are disconnected instead of being buffered without bound,
 *   so a dashboard can never slow down inventory writers.
 * - Delivery is best-effort: a reconnecting client refreshes via GET /inventory/{bin}.
 */
export function attachInventoryStream(
  res: ServerResponse,
  eventBus: InventoryEventBus,
): SseConnection {
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeat: NodeJS.Timeout | null = null;

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };

  const write = (chunk: string): void => {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }
    if (res.writableLength > MAX_CLIENT_BUFFER_BYTES) {
      // Slow subscriber: drop it rather than letting its queue grow forever.
      cleanup();
      res.destroy();
      return;
    }
    try {
      res.write(chunk);
    } catch {
      cleanup();
    }
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': connected\nretry: 3000\n\n');

  unsubscribe = eventBus.subscribe((event) => {
    write(formatSseEvent(event));
  });

  heartbeat = setInterval(() => {
    write(': heartbeat\n\n');
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  res.on('close', cleanup);
  res.on('error', cleanup);

  return {
    get closed() {
      return closed;
    },
    close: cleanup,
  };
}
