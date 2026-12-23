/**
 * A real local D1 for specs that measure rows read (AECI-2659).
 *
 * `makeTestDb` (`test/d1.ts`) runs on better-sqlite3, which cannot report how many rows
 * a statement read. D1 bills on that number. This starts the D1 that `wrangler dev`
 * runs, in memory, from a config that holds one D1 binding and nothing else. No remote
 * binding, no account, no network.
 *
 * It costs a second or two to start, so use it only to measure. `public-read-plans.spec.ts`
 * and the `*-plan.spec.ts` files pin query plans without it.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/d1';
import { getPlatformProxy } from 'wrangler';

import type { Db } from '../db/client';
import { schema } from '../db/schema';
import type { DbFactory } from '../lib/handler-utils';
import type { TestDb } from './d1';

/** One statement as it reached D1, with what running it cost. */
export interface MeasuredStatement {
  readonly sql: string;
  /** D1's own `meta.rows_read`. */
  readonly rowsRead: number;
  /** `EXPLAIN QUERY PLAN`, one line per step. */
  readonly plan: readonly string[];
}

export interface LocalD1 {
  /** Inject into a handler factory, as `TestDb.factory` is. */
  readonly factory: DbFactory;
  /** Run `fn`, then replay each statement it sent and read its cost and its plan. */
  measure(fn: () => Promise<unknown>): Promise<MeasuredStatement[]>;
  dispose(): Promise<void>;
}

interface SentStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** SQLite's own tables, and D1's. */
const INTERNAL_TABLE = /^(sqlite_|_cf_|d1_)/;

/** Copy the schema and every row of `source` into a new local D1. */
export async function makeLocalD1(source: TestDb): Promise<LocalD1> {
  const dir = mkdtempSync(join(tmpdir(), 'aeci-local-d1-'));
  const configPath = join(dir, 'wrangler.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      name: 'local-d1-spec',
      compatibility_date: '2026-01-01',
      d1_databases: [{ binding: 'DB', database_name: 'spec', database_id: 'spec' }],
    }),
  );
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, persist: false });
  const d1 = proxy.env.DB;
  await copyInto(d1, source);

  const sent: SentStatement[] = [];
  const db = drizzle(recording(d1, sent), { schema }) as unknown as Db;
  return {
    factory: (() => ({ db, getBookmark: () => null })) as unknown as DbFactory,
    async measure(fn) {
      sent.length = 0;
      await fn();
      const out: MeasuredStatement[] = [];
      for (const { sql, params } of [...sent]) {
        const run = await d1
          .prepare(sql)
          .bind(...params)
          .all();
        const plan = await d1
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...params)
          .all<{ detail: string }>();
        out.push({
          sql,
          rowsRead: run.meta.rows_read,
          plan: plan.results.map((step) => step.detail),
        });
      }
      return out;
    },
    async dispose() {
      await proxy.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function copyInto(d1: D1Database, source: TestDb): Promise<void> {
  const objects = source.raw
    .prepare(
      `SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL
       ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid`,
    )
    .all() as Array<{ type: string; name: string; sql: string }>;
  const own = objects.filter((o) => !INTERNAL_TABLE.test(o.name));
  // One batch is one transaction, so foreign keys are checked once, at its end.
  const statements = [d1.prepare('PRAGMA defer_foreign_keys = on')];
  for (const o of own) statements.push(d1.prepare(o.sql));
  for (const { name } of own.filter((o) => o.type === 'table')) {
    // `table_info` leaves out generated columns, which refuse an INSERT.
    const columns = (
      source.raw.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    const quoted = columns.map((c) => `"${c}"`).join(', ');
    const rows = source.raw.prepare(`SELECT ${quoted} FROM "${name}"`).raw().all() as unknown[][];
    // One JSON parameter per chunk: D1 caps a statement at 100 bound parameters.
    const insert = `INSERT INTO "${name}" (${quoted})
      SELECT ${columns.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?)`;
    for (let i = 0; i < rows.length; i += 500) {
      statements.push(d1.prepare(insert).bind(JSON.stringify(rows.slice(i, i + 500))));
    }
  }
  await d1.batch(statements);
}

/** `d1`, noting every statement that runs. */
function recording(d1: D1Database, sent: SentStatement[]): D1Database {
  const real = new WeakMap<object, { stmt: D1PreparedStatement; note: () => void }>();
  const wrap = (
    stmt: D1PreparedStatement,
    sql: string,
    params: readonly unknown[],
  ): D1PreparedStatement => {
    const note = () => void sent.push({ sql, params });
    const running =
      <A extends unknown[], R>(run: (...args: A) => R) =>
      (...args: A): R => {
        note();
        return run(...args);
      };
    const wrapped = {
      bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql, values),
      all: running(() => stmt.all()),
      run: running(() => stmt.run()),
      first: running((column?: string) =>
        column === undefined ? stmt.first() : stmt.first(column),
      ),
      raw: running((options?: { columnNames?: false }) => stmt.raw(options)),
    } as unknown as D1PreparedStatement;
    real.set(wrapped, { stmt, note });
    return wrapped;
  };
  return {
    prepare: (sql: string) => wrap(d1.prepare(sql), sql, []),
    batch: (statements: D1PreparedStatement[]) =>
      d1.batch(
        statements.map((s) => {
          const { stmt, note } = real.get(s)!;
          note();
          return stmt;
        }),
      ),
  } as unknown as D1Database;
}
