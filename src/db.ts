import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';

// Return BIGINT (OID 20) columns as JS numbers. Bin quantities and ledger
// sequence numbers stay well inside Number.MAX_SAFE_INTEGER in this system.
pg.types.setTypeParser(20, (value: string) => Number.parseInt(value, 10));

/**
 * Create the shared PostgreSQL connection pool.
 * The pool is bounded so 50 concurrent handhelds cannot exhaust DB connections.
 */
export function createPool(config: Pick<Config, 'databaseUrl'>): Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  pool.on('error', (err) => {
    // An idle client failing should not crash the API process.
    console.error('Unexpected PostgreSQL pool error:', err.message);
  });

  return pool;
}

/**
 * Run `fn` inside a single database transaction.
 * COMMIT on success, ROLLBACK on any thrown error, always release the client.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Connection may already be broken; nothing else we can do here.
    }
    throw err;
  } finally {
    client.release();
  }
}
