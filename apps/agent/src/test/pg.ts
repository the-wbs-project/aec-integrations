/**
 * The agent's Postgres test database (AECI-2637). Replaces the better-sqlite3 D1 shim.
 *
 * `makePgDb()` clones the migrated template the globalSetup built (`pg-global-setup.ts`)
 * into a fresh database, so every spec gets the real schema and nothing it writes leaks
 * into another. `dispose()` drops it. A clone is a file copy on the server, so it costs
 * tens of milliseconds, cheap enough to take one per test.
 *
 * Two ways in, matching the two ways production code reads:
 *   - `db` is a `CatalogDb` over one open client, for the query functions that take one
 *     (`findProducts`, `countIntegrations`, `buildCorpus`).
 *   - `hyperdrive` is a binding-shaped `{ connectionString }`, for code that opens its own
 *     client through `withCatalogDb` (the tools and the reindex route). That runs the
 *     production connection path against the test database.
 *
 * `run` and `all` take a `?` placeholder style for fixture SQL and rewrite it to `$n`.
 */

import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { inject } from 'vitest';

import type { CatalogBinding, CatalogDb } from '../lib/catalog-db';

export interface PgHandle {
  db: CatalogDb;
  hyperdrive: CatalogBinding;
  /** Run one write. `?` placeholders become `$1`, `$2`, … */
  run(sql: string, ...params: unknown[]): Promise<void>;
  /** Read every row. `?` placeholders become `$1`, `$2`, … */
  all<T extends object = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  /** Close the connection and drop the database. */
  dispose(): Promise<void>;
}

/** `url` with its database swapped for `database`. */
function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/** Rewrite each `?` outside a quoted string to `$1`, `$2`, … */
export function toPgPlaceholders(sql: string): string {
  let n = 0;
  let quoted = false;
  let out = '';
  for (const ch of sql) {
    if (ch === "'") quoted = !quoted;
    out += ch === '?' && !quoted ? `$${++n}` : ch;
  }
  return out;
}

async function withAdmin<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(url, 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** A fresh, migrated, empty database of this test's own. Caller must `dispose()`. */
export async function makePgDb(): Promise<PgHandle> {
  const url = inject('pgUrl');
  const template = inject('pgTemplate');
  const name = `aeci_agent_t_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await withAdmin(url, (admin) => admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`));
  const connectionString = withDatabase(url, name);
  const client = new pg.Client({ connectionString });
  await client.connect();

  const db: CatalogDb = {
    async query<R extends object>(text: string, values: readonly unknown[] = []) {
      return (await client.query<R>(text, [...values])).rows;
    },
  };
  let disposed = false;
  return {
    db,
    hyperdrive: { connectionString },
    async run(sql, ...params) {
      await client.query(toPgPlaceholders(sql), params);
    },
    async all<T extends object>(sql: string, ...params: unknown[]) {
      return (await client.query<T>(toPgPlaceholders(sql), params)).rows;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await client.end().catch(() => {});
      await withAdmin(url, (admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
    },
  };
}
