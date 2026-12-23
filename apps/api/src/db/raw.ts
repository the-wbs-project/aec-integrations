/**
 * Raw SQL helpers over the Drizzle client (AECI-2622). The D1 driver had `db.all`,
 * `db.get` and `db.run`. Drizzle's `node-postgres` driver has one call, `db.execute`,
 * which returns the `pg` result. These keep the old call shapes.
 */

import type { SQLWrapper } from 'drizzle-orm';

import type { Db } from './client';

/** The part of a Drizzle database these helpers need. */
type Executor = Pick<Db, 'execute'>;

/** Every row of a raw statement, as objects keyed by column name. */
export async function dbAll<T>(db: Executor, query: SQLWrapper | string): Promise<T[]> {
  const result = await db.execute(query as never);
  return result.rows as T[];
}

/** The first row of a raw statement, or `undefined`. */
export async function dbGet<T>(db: Executor, query: SQLWrapper | string): Promise<T | undefined> {
  return (await dbAll<T>(db, query))[0];
}

/** Run a raw write. Resolves to the number of rows it changed. */
export async function dbRun(
  db: Executor,
  query: SQLWrapper | string,
): Promise<{ changes: number }> {
  const result = await db.execute(query as never);
  return { changes: result.rowCount ?? 0 };
}
