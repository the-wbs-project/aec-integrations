/**
 * The agent's read path to the application database (ADR 0065, AECI-2637).
 *
 * The app database is Postgres. This Worker reaches it through its OWN Hyperdrive
 * binding, `HYPERDRIVE`, whose config connects as the tier's read-only role. The
 * role is the write fence: a statement that writes fails at the database, whatever
 * the code says. The API Worker's binding is a different config with a different
 * role, and this Worker never sees it.
 *
 * One client per invocation, the pattern `apps/api/src/db/client.ts` follows. An
 * invocation here is one tool call or one reindex request: {@link withCatalogDb}
 * opens a `pg.Client` on the first statement and closes it when the callback
 * settles. There is no pool and no client at module scope. Hyperdrive pools on its
 * side, and a Worker may not share an I/O object across requests.
 *
 * Every statement is hand-written Postgres SQL with `$n` placeholders. The model
 * never supplies SQL; its input reaches a statement only as a bound value.
 */
import pg from 'pg';

/**
 * Server-side statement timeout, under Hyperdrive's 60-second query limit. The same
 * value and the same startup parameter the API Worker sends (`STATEMENT_TIMEOUT_MS`
 * in `apps/api/src/db/pg-client.ts`).
 */
export const STATEMENT_TIMEOUT_MS = 50_000;

/** The one method the catalog reads need: run a statement, get its rows. */
export interface CatalogDb {
  query<T extends object = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<T[]>;
}

/** The binding shape this module reads. `Hyperdrive` from workers-types fits it. */
export type CatalogBinding = Pick<Hyperdrive, 'connectionString'>;

/**
 * Run `fn` with a catalog client over `binding`. The connection opens on the first
 * statement, so a call that reads nothing opens nothing, and it always closes when
 * `fn` settles. A missing binding throws: it is a misconfiguration, not a state to
 * degrade through.
 */
export async function withCatalogDb<T>(
  binding: CatalogBinding | undefined,
  fn: (db: CatalogDb) => Promise<T>,
): Promise<T> {
  const connectionString = binding?.connectionString;
  if (!connectionString) {
    throw new Error('Hyperdrive binding `HYPERDRIVE` is not configured (ADR 0065, AECI-2637)');
  }
  let connecting: Promise<pg.Client> | null = null;
  const connection = (): Promise<pg.Client> => {
    connecting ??= (async () => {
      const client = new pg.Client({ connectionString, statement_timeout: STATEMENT_TIMEOUT_MS });
      // An idle client that loses its socket emits 'error'. The next query fails
      // with its own error, which the caller sees.
      client.on('error', () => {});
      await client.connect();
      return client;
    })();
    return connecting;
  };
  const db: CatalogDb = {
    async query<R extends object>(text: string, values: readonly unknown[] = []) {
      const client = await connection();
      const result = await client.query<R>(text, [...values]);
      return result.rows;
    },
  };
  try {
    return await fn(db);
  } finally {
    if (connecting) {
      const client = await (connecting as Promise<pg.Client>).catch(() => null);
      await client?.end().catch(() => {});
    }
  }
}
