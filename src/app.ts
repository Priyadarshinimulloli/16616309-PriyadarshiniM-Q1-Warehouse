import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import type { Pool } from 'pg';
import { InventoryEventBus } from './events.js';
import { getBinInventory, getBinTransactions } from './inventory-queries.js';
import { executeInventoryTransaction } from './inventory-service.js';
import { attachInventoryStream } from './sse.js';
import type { InventoryRequest } from './types.js';
import {
  validateMove,
  validatePick,
  validateReceive,
  type ValidationResult,
} from './validation.js';

export interface AppOptions {
  eventBus?: InventoryEventBus;
}

type Validator<T extends InventoryRequest> = (body: unknown) => ValidationResult<T>;

export function buildApp(pool: Pool, options: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  const eventBus = options.eventBus ?? new InventoryEventBus();

  app.setErrorHandler((error: FastifyError, _request, reply) => {
    const statusCode =
      typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (statusCode >= 400 && statusCode < 500) {
      // Fastify's own client errors: malformed JSON, wrong content type, etc.
      return reply
        .code(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: error.message } });
    }
    console.error('Unhandled request error:', error);
    return reply
      .code(500)
      .send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: { code: 'NOT_FOUND', message: `Route ${request.method} ${request.url} not found` },
    });
  });

  app.get('/health', async (_request, reply) => {
    try {
      await pool.query('SELECT 1');
      return reply.code(200).send({ status: 'ok', database: 'up' });
    } catch {
      return reply.code(503).send({ status: 'degraded', database: 'down' });
    }
  });

  async function handleMutation<T extends InventoryRequest>(
    request: FastifyRequest,
    reply: FastifyReply,
    validate: Validator<T>,
  ): Promise<FastifyReply> {
    const parsed = validate(request.body);
    if (!parsed.ok) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: parsed.errors.join('; ') },
      });
    }

    const result = await executeInventoryTransaction(pool, parsed.value, eventBus);
    if (result.replayed) {
      reply.header('Idempotent-Replayed', 'true');
    }
    return reply.code(result.httpStatus).send(result.body);
  }

  app.get<{ Params: { bin: string } }>('/inventory/:bin', async (request, reply) => {
    const binCode = request.params.bin;
    const snapshot = await getBinInventory(pool, binCode);
    if (!snapshot) {
      return reply.code(404).send({
        error: { code: 'BIN_NOT_FOUND', message: `Bin ${binCode} does not exist` },
      });
    }
    return reply.code(200).send(snapshot);
  });

  app.get<{ Params: { bin: string } }>('/transactions/:bin', async (request, reply) => {
    const binCode = request.params.bin;
    const ledger = await getBinTransactions(pool, binCode);
    if (!ledger) {
      return reply.code(404).send({
        error: { code: 'BIN_NOT_FOUND', message: `Bin ${binCode} does not exist` },
      });
    }
    return reply.code(200).send(ledger);
  });

  app.get('/stream/inventory', (_request, reply) => {
    // Hand the raw socket to the SSE handler; Fastify must not send its own reply.
    reply.hijack();
    attachInventoryStream(reply.raw, eventBus);
  });

  app.post('/inventory/receive', (request, reply) =>
    handleMutation(request, reply, validateReceive),
  );
  app.post('/inventory/pick', (request, reply) =>
    handleMutation(request, reply, validatePick),
  );
  app.post('/inventory/move', (request, reply) =>
    handleMutation(request, reply, validateMove),
  );

  return app;
}
