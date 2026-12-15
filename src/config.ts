export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
}

/**
 * Load runtime configuration from environment variables.
 * Defaults match docker-compose.yml so the service runs with zero setup.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    databaseUrl:
      env.DATABASE_URL ?? 'postgres://warehouse:warehouse@localhost:5432/warehouse',
  };
}
