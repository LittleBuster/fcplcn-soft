/**
 * @file db.ts
 * @brief Parameterized PostgreSQL storage and transactional migrations for isolated homes.
 */
import { log } from '../../hub/shared/node/service-log.js';
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { readFile, readdir } from 'node:fs/promises';

export const cloudAccessLock = 646322;

export interface SQL {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}
/** @brief Run cloud database queries and migrations within the configured PostgreSQL schema. */
export class CloudDatabase {
  readonly pool: Pool;
  /** @brief Validate the optional PostgreSQL schema before creating the cloud connection pool. */
  constructor(connectionString: string, options: { schema?: string } = {}) {
    if (options.schema && !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(options.schema))
      throw new Error('Invalid database schema');
    this.pool = new Pool({
      connectionString,
      max: 12,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      options: options.schema ? `-c search_path=${options.schema}` : undefined,
    });
    this.pool.on('error', () => log.warn('DATABASE', 'Прервано соединение с PostgreSQL')); // Request callers receive errors; never log secret-bearing URLs.
  }
  /** @brief Execute a query with positional values. */
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    values: unknown[] = [],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(sql, values);
  }
  /** @brief Run a callback inside a PostgreSQL transaction. */
  async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  /** @brief Apply pending cloud schema migrations. */
  async migrate(sql?: string): Promise<void> {
    const directory = new URL('./migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
    const sources = await Promise.all(
      files.map((name, index) =>
        index === 0 && sql ? sql : readFile(new URL(name, directory), 'utf8'),
      ),
    );
    await this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(646321)');
      for (const source of sources) await client.query(source);
    });
  }
  /** @brief Release the cloud database pool. */
  close(): Promise<void> {
    return this.pool.end();
  }
}
