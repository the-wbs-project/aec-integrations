/**
 * The Postgres test harness (AECI-2623, ADR 0065 §7.1). The file keeps its old name so
 * about 400 specs import it unchanged.
 *
 * One server per run. The vitest globalSetup (`pg-global-setup.ts`) starts an embedded
 * Postgres, or uses `AECI_TEST_PG_URL`, and builds a baseline template database from
 * `migrations-pg/`. Each vitest worker slot clones the template once, into a database
 * named by the run and `VITEST_POOL_ID`, and keeps one connection to it for the life of
 * the spec file's process.
 *
 * `makeTestDb()` resets that database and returns a Drizzle client over it, typed as the
 * production `Db` and built by the production `drizzleOver` over the production
 * `AppPgClient`. So `runBatch`, the write freeze seam, the type parsers and the query log
 * all run as they do in the Worker. The reset is one round trip: a DELETE of every table,
 * children before parents in foreign-key order, then every identity sequence back to 1.
 * A spec must not hold two `TestDb`s at once and expect them to be independent: they
 * share the worker's database.
 *
 * The async methods (`run`, `get`, `all`, `values`, `query`, `exec`, `transaction`) take
 * Postgres SQL. A `?` placeholder outside a quoted string is rewritten to `$1`, `$2`, …,
 * so a spec written for the old harness keeps its parameter style.
 */

import { getTableConfig } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { inject } from 'vitest';

import { AppPgClient, drizzleOver, type Db, type DbContext } from '../db/pg-client';
import { schemaForeignKeys, schemaTables } from '../db/schema-introspection';
import type { DbFactory } from '../lib/handler-utils';
import { dbName, SCHEMA_SIGNATURE, withAdmin, withDatabase } from './pg-server';

/** Positional values for `?` or `$n` placeholders. */
export type SqlParams = unknown[];
/** Hears every statement the database executes. A listener that throws fails it. */
export type StatementListener = (sql: string, params: unknown[]) => void;

export interface TestDb {
  /** Drizzle client over the worker's test database, typed as the production `Db`. */
  db: Db;
  /** `{ db }`, the shape route handlers consume. */
  dbCtx: DbContext;
  /** Inject into a handler factory: `createXHandler(testDb.factory)`. */
  factory: DbFactory;
  /** Run one or more statements, separated by `;`, with no parameters. */
  exec(sql: string): Promise<void>;
  /** Run one write. Resolves to the number of rows it changed. */
  run(sql: string, ...params: SqlParams): Promise<{ changes: number }>;
  /** Read the first row, or `undefined` when there is none. */
  get<T = unknown>(sql: string, ...params: SqlParams): Promise<T | undefined>;
  /** Read every row, as objects keyed by column name. */
  all<T = unknown>(sql: string, ...params: SqlParams): Promise<T[]>;
  /** Read every row as an array of values, in column order. Two columns with the same
   *  name both survive, which they cannot in `all`. */
  values(sql: string, ...params: SqlParams): Promise<unknown[][]>;
  /** Run one statement that may read or write: a read returns its rows, a write its
   *  changed-row count. */
  query<T = unknown>(sql: string, ...params: SqlParams): Promise<{ rows: T[]; changes: number }>;
  /** Run `fn` in one transaction. A throw rolls every statement back and rejects with
   *  the same error. `fn` must not call `runBatch` or start a second transaction. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Call `listener` with the SQL and parameters of every statement the database runs
   *  from now on. A listener that throws makes that statement fail. Returns a remover. */
  onStatement(listener: StatementListener): () => void;
  /** Nothing to release: the worker keeps its connection. Kept for the specs' `afterEach`. */
  dispose(): Promise<void>;
}

/** One worker's database: its open connection and the statement listeners on it. */
interface WorkerDb {
  connection: pg.Client;
  listeners: Set<StatementListener>;
  close(): Promise<void>;
}

let worker: Promise<WorkerDb> | null = null;

/** Every table, children before parents, so a DELETE in this order never trips a key. */
function deleteOrder(): string[] {
  const tables = [...schemaTables().keys()];
  const referencedBy = new Map(tables.map((t) => [t, new Set<string>()]));
  for (const fk of schemaForeignKeys()) {
    if (fk.tableFrom !== fk.tableTo) referencedBy.get(fk.tableTo)?.add(fk.tableFrom);
  }
  const order: string[] = [];
  const left = new Set(tables);
  for (let progress = true; progress; ) {
    progress = false;
    for (const t of [...left]) {
      if ([...referencedBy.get(t)!].every((c) => !left.has(c))) {
        order.push(t);
        left.delete(t);
        progress = true;
      }
    }
  }
  if (left.size > 0) throw new Error(`foreign-key cycle among ${[...left].join(', ')}`);
  return order;
}

/** The reset: one multi-statement round trip. The Postgres integration lane
 *  (`src/integration/pg/`) runs the same script over its own database. */
export function resetScript(): string {
  const deletes = deleteOrder().map((t) => `DELETE FROM "${t}";`);
  const sequences: string[] = [];
  for (const [name, table] of schemaTables()) {
    for (const col of getTableConfig(table).columns) {
      if (col.generatedIdentity) {
        sequences.push(`setval(pg_get_serial_sequence('"${name}"', '${col.name}'), 1, false)`);
      }
    }
  }
  return [...deletes, sequences.length ? `SELECT ${sequences.join(', ')};` : ''].join('\n');
}

let reset: string | null = null;

/** The worker's database name: this run, this worker slot. */
function workerDbName(): string {
  const pool = (process.env.VITEST_POOL_ID ?? '0').replace(/\D/g, '');
  return dbName(`${inject('pgRunPrefix')}_w${pool}`);
}

/**
 * A connection string for this worker's test database, for a spec that drives an ops
 * script through its own `pg` connection (`retraction-consumer-run.spec.ts`). Call it
 * after `makeTestDb()`, so the database exists and has the template's schema.
 */
export function testDbUrl(): string {
  return withDatabase(inject('pgUrl'), workerDbName());
}

async function connectWorker(opts: { fresh?: boolean } = {}): Promise<WorkerDb> {
  const url = inject('pgUrl');
  const template = inject('pgTemplate');
  const name = workerDbName();
  await withAdmin(url, async (admin) => {
    if (opts.fresh) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (exists.rowCount) return;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await admin.query(`CREATE DATABASE ${name} TEMPLATE ${dbName(template)}`);
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        // 55006: another session is copying the template. 42P04: it exists now.
        if (code === '42P04') return;
        if (code !== '55006' || attempt >= 20) throw error;
        await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
      }
    }
  });
  const listeners = new Set<StatementListener>();
  const connection = new pg.Client({ connectionString: withDatabase(url, name) });
  await connection.connect();
  observeStatements(connection, listeners);
  // Each `makeTestDb` builds its own `AppPgClient` over this one connection, so a spy a
  // test puts on `t.db` or `t.db.$client` dies with that test. The client connects on
  // first use, and this connection is already open, so a later `connect` does nothing.
  // `end` is ignored too: the connection lives as long as the worker's process.
  const realEnd = connection.end.bind(connection);
  connection.connect = (async () => {}) as unknown as pg.Client['connect'];
  connection.end = (async () => {}) as unknown as pg.Client['end'];
  return { connection, listeners, close: () => realEnd() };
}

/**
 * The worker's database, with the schema the template has. A spec that drops a table or
 * a column (to stand in for a tier a migration has not reached) changes the schema, and
 * the next call then clones a fresh database from the template.
 */
async function workerDb(): Promise<WorkerDb> {
  worker ??= connectWorker();
  const current = await worker;
  const { rows } = await current.connection.query<{ signature: string }>(SCHEMA_SIGNATURE);
  if (rows[0]!.signature === inject('pgSignature')) return current;
  await current.close().catch(() => {});
  worker = connectWorker({ fresh: true });
  return worker;
}

/** Route every `query` on the connection through the `onStatement` listeners. */
function observeStatements(connection: pg.Client, listeners: Set<StatementListener>): void {
  const query = connection.query.bind(connection) as (...args: unknown[]) => unknown;
  (connection as unknown as { query: (...args: unknown[]) => unknown }).query = (
    ...args: unknown[]
  ) => {
    if (listeners.size > 0) {
      const first = args[0] as string | { text: string; values?: unknown[] };
      const text = typeof first === 'string' ? first : first.text;
      const values = typeof first === 'string' ? args[1] : (first.values ?? args[1]);
      try {
        for (const listener of [...listeners]) listener(text, (values as unknown[]) ?? []);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return query(...args);
  };
}

/**
 * `?` placeholders outside quoted strings and identifiers become `$1`, `$2`, …. SQL
 * that already uses `$n` passes through unchanged.
 */
export function toPgPlaceholders(sql: string): string {
  if (!sql.includes('?')) return sql;
  let out = '';
  let n = 0;
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '?') {
      n += 1;
      out += `$${n}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Reset the worker's database and return the harness over it. Call per test.
 */
export async function makeTestDb(): Promise<TestDb> {
  const { connection, listeners } = await workerDb();
  // Each `AppPgClient` adds an `error` listener on first use. Drop the last test's.
  connection.removeAllListeners('error');
  const client = new AppPgClient(() => connection);
  const db = drizzleOver(client);
  reset ??= resetScript();
  listeners.clear();
  await client.query(reset);

  const dbCtx: DbContext = { db };
  const run = (sql: string, params: SqlParams, rowMode?: 'array') =>
    client.query(
      rowMode
        ? ({ text: toPgPlaceholders(sql), values: params, rowMode } as never)
        : ({ text: toPgPlaceholders(sql), values: params } as never),
    );
  return {
    db,
    dbCtx,
    factory: () => dbCtx,
    exec: async (sql) => {
      await client.query(sql);
    },
    run: async (sql, ...params) => ({ changes: (await run(sql, params)).rowCount ?? 0 }),
    get: async <T>(sql: string, ...params: SqlParams) =>
      (await run(sql, params)).rows[0] as T | undefined,
    all: async <T>(sql: string, ...params: SqlParams) => (await run(sql, params)).rows as T[],
    values: async (sql, ...params) => (await run(sql, params, 'array')).rows as unknown[][],
    query: async <T>(sql: string, ...params: SqlParams) => {
      const result = await run(sql, params);
      const returnsRows = result.fields.length > 0;
      return returnsRows
        ? {
            rows: result.rows as T[],
            changes: result.command === 'SELECT' ? 0 : (result.rowCount ?? 0),
          }
        : { rows: [], changes: result.rowCount ?? 0 };
    },
    transaction: <T>(fn: () => Promise<T>) =>
      client.exclusive(async () => {
        await client.query('BEGIN');
        try {
          const out = await fn();
          await client.query('COMMIT');
          return out;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      }),
    onStatement: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: async () => {
      listeners.clear();
    },
  };
}
