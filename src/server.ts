import { existsSync } from 'node:fs';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { InventoryEventBus } from './events.js';

async function main(): Promise<void> {
  // Optional local overrides (see .env.example). Environment variables already set
  // in the shell win over values in .env; a missing .env file is fine.
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  const config = loadConfig();
  const pool = createPool(config);
  const eventBus = new InventoryEventBus();
  const app = buildApp(pool, { eventBus });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    try {
      await app.close();
      await pool.end();
    } catch (err) {
      console.error('Error during shutdown:', err);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  try {
    await app.listen({ port: config.port, host: config.host });
    console.log(`Warehouse API listening on http://localhost:${config.port}`);
  } catch (err) {
    console.error('Failed to start server:', err);
    await pool.end();
    process.exit(1);
  }
}

void main();
