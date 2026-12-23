/**
 * Full-clone copy engine — makes the destination D1 an exact mirror of the source
 * (replace/mirror semantics): clear every user table on the destination, then
 * reload it from the source. Table-agnostic (driven by runtime introspection), so
 * the whole database is copied, including auth-coupled tables, except the log
 * tables skipped by default (below). The operator accepted that a clone across the
 * dev↔prod Supabase boundary leaves those rows logically orphaned (see the README / plan). reviews.product_id etc.
 * are copied verbatim, so denormalized aggregates need no recompute.
 *
 * Ordering, not deferred FKs, is the contract: deletes run child-first, inserts
 * parent-first (topological order from introspect.ts), and the single self-FK
 * (`vendor_requests.duplicate_of_request_id`) is nulled then back-filled. The
 * destination clear is one atomic batch; the reload is many chunked batches, so a
 * mid-reload failure leaves the destination partially replaced — re-run to finish
 * (replace is idempotent).
 *
 * Log tables (`LOG_TABLES`) are skipped by default (AECI-2408): the destination's
 * copy is still cleared, but it is not reloaded. Their rows reference parents the
 * copy replaces (`audit_log.actor_id` → `profiles`), and in production they cost
 * about three quarters of the query budget. No other table references a log table,
 * so a cleared, empty log table leaves every FK valid.
 *
 * Saved software lists (`NEVER_COPY_TABLES`) are never copied, and no option changes
 * that (AECI-2468, `docs/MY_STACK_SPEC.md` §4 rule 2). The destination's rows are
 * cleared and not reloaded, like a skipped log table. A copy on another tier would
 * outlive the owner's account deletion and an employer's deletion notice.
 *
 * Two Worker limits shape the reload, and both bit production → demo in 2026-10
 * once the analytics tables passed ~300k rows:
 *   - Memory (128 MB). Rows are streamed: read one page, write it, drop it. Page
 *     and batch sizes come from each table's measured average row size, so a wide
 *     table (`promote_jobs`) gets small pages and a narrow one gets big ones.
 *   - D1's 1,000 queries per invocation. A `db.batch()` counts as ONE query, so
 *     each INSERT carries as many rows as the 100-bound-parameter cap allows and
 *     each batch carries many INSERTs. The dry run estimates the total, and
 *     execute refuses BEFORE the destination clear when it would not fit.
 *
 * A third limit bit production → demo on 2026-11-07: D1 rate-limits a database
 * that spends too much CPU and memory inside a 10-second window ("D1 DB is
 * overloaded. Too many resources consumed within a 10 second window"). The clear
 * deleted 1.04M demo rows in 8.2 s of D1 time, and the first INSERT 10 ms later
 * was refused, leaving demo empty. So every destination write is paced: the clear
 * is followed by a full window of rest, each write batch by a rest as long as the
 * batch took, and an overloaded batch is retried with backoff. A refused batch was
 * never applied (a batch is one transaction), so the retry cannot double-write.
 */

import { compareSchemas, introspect, type Schema, type TableInfo } from './introspect';

/** D1 caps bound parameters per statement at 100; a multi-row INSERT spends one per
 * column per row. */
const MAX_BOUND_PARAMS = 100;
/** D1 queries per Worker invocation (Workers Paid). A `db.batch()` counts once. */
export const QUERY_BUDGET = 1000;
/** Held back for the post-copy reindex + purge, which runs in the same invocation. */
const REFRESH_RESERVE = 100;
/** Source bytes held in memory per read page (JS objects cost a few times this). */
const READ_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_READ_PAGE = 10_000;
/** Row bytes per INSERT statement and per `db.batch()`. Each batch must also finish
 * inside D1's 30 s per-call limit, which these keep well clear of. */
const STATEMENT_BYTES = 64 * 1024;
const BATCH_BYTES = 1024 * 1024;
const MAX_BATCH_STATEMENTS = 1000;
/** Traffic and audit logs: cleared on the destination but not reloaded unless the
 * caller opts in (AECI-2408). `page_view_product_daily` is NOT here: the home page
 * reads it. Nor is `promote_jobs`: the promote ledger travels with the catalog rows
 * it recorded (AECI-571). Only `page_view_classifications` references another of
 * these (`page_views`), and nothing outside the list references one of them.
 * `page_view_classification_days` (AECI-940) is the ledger of
 * `page_view_classifications` and travels with it, so a copy never leaves ledger rows
 * for days whose classifications it skipped.
 * The five `search_console_*` tables (AECI-936) are search traffic logs: per-URL
 * figures pulled from Google and Bing on production only, growing by one day per URL
 * each week with no prune. They reference `products` and `vendors` with SET NULL,
 * and nothing references them. The day ledger travels with the daily rows and the
 * window ledger with the window rows, so a copy never claims a day or window was
 * pulled when its rows were skipped.
 * The two `outbound_click_*` tables (AECI-940) are the same kind: daily click totals
 * posted from PostHog on production only, with their day ledger travelling beside them
 * for the same reason.
 * `google_inspection_usage` (AECI-937) counts one tier's own requests to Google, so on
 * another tier it would be wrong. */
export const LOG_TABLES: readonly string[] = [
  'google_inspection_usage',
  'page_view_classification_days',
  'page_view_classifications',
  'page_views',
  'audit_log',
  'job_runs',
  'outbound_click_daily',
  'outbound_click_pulls',
  'search_console_daily',
  'search_console_pulls',
  'search_console_query_windows',
  'search_console_url_status',
  'search_console_window_pulls',
];

/**
 * Per-reader saved software lists ("My stack"): cleared on the destination and NEVER
 * reloaded. No option, request field or plan can turn this off (AECI-2468,
 * `docs/MY_STACK_SPEC.md` §4 rule 2). A copy on another tier would survive the owner's
 * account deletion and an employer's notice (§11), and it would put list contents and
 * group labels in front of whoever can read that tier.
 *
 * `stack_items` references `stack_groups`, and both reference `profiles`. Nothing
 * outside the list references either, so the emptied tables leave every FK valid.
 * `copy.spec.ts` fails when a `stack_*` table in `apps/api/src/db/schema.ts` is in
 * neither this list nor {@link STACK_TABLES_WITHOUT_ACCOUNT_DATA}.
 */
export const NEVER_COPY_TABLES: readonly string[] = ['stack_items', 'stack_groups'];

/**
 * `stack_*` tables that are safe to copy because they hold no account data. Adding a
 * name here is a privacy decision: the table must have no `profile_id` and no column
 * that names or describes one reader. `stack_usage_snapshots` (epic C, not built yet)
 * is a product id, a month and a band, with no account id and no exact count
 * (`docs/MY_STACK_SPEC.md` §3), so it travels with the catalog. A table that keys to a
 * reader, `stack_email_consents` for one, belongs in {@link NEVER_COPY_TABLES}.
 */
export const STACK_TABLES_WITHOUT_ACCOUNT_DATA: readonly string[] = ['stack_usage_snapshots'];

export interface CopyOptions {
  /** Clear the `LOG_TABLES` on the destination but do not reload them. Default true.
   * It has no effect on `NEVER_COPY_TABLES`, which are never reloaded. */
  skipLogTables?: boolean;
}

/** Fixed queries outside the per-table reload: introspect (2 per database), the
 * row/byte counts (1 per database) and the destination clear (1). */
const FIXED_QUERIES = 7;
/** D1's resource window. The destination rests this long after the clear. */
const OVERLOAD_WINDOW_MS = 10_000;
/** Rest after each write batch, as a multiple of how long the batch took. 1 keeps
 * the destination busy at most about half of any window. */
const PACE_RATIO = 1;
/** Waits before each retry of a batch D1 refused as overloaded. Their sum (40 s)
 * covers several windows. */
const OVERLOAD_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 10_000, 13_000];

/** Clock and sleep, injectable so tests do not wait in real time. */
export interface Pacer {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realPacer: Pacer = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** D1's overload errors ("D1 DB is overloaded. …") are refused before the work
 * runs, so the call is safe to repeat. Other D1 errors are not retried. */
export function isD1Overloaded(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('D1 DB is overloaded');
}

/** One paced destination write: retried with backoff while D1 reports overload,
 * then followed by a rest as long as the write took (capped at one window). */
async function pacedWrite<T>(pacer: Pacer, write: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const started = pacer.now();
    try {
      const result = await write();
      const took = pacer.now() - started;
      const rest = Math.min(OVERLOAD_WINDOW_MS, Math.round(took * PACE_RATIO));
      if (rest > 0) await pacer.sleep(rest);
      return result;
    } catch (err) {
      const delay = OVERLOAD_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isD1Overloaded(err)) throw err;
      await pacer.sleep(delay);
    }
  }
}

type Row = Record<string, unknown>;

export interface TableCount {
  table: string;
  sourceRows: number;
  destRows: number;
}

/** How one table is streamed. `readPage` is a multiple of `rowsPerBatch`, so every
 * page splits into whole batches. */
export interface TablePlan extends TableCount {
  avgRowBytes: number;
  readPage: number;
  rowsPerStatement: number;
  statementsPerBatch: number;
  /** True when the table is cleared on the destination but not reloaded. */
  skipped: boolean;
  /** Reads + insert batches + self-ref update batches this table will cost (0 when
   * skipped). */
  queries: number;
}

export type CopyDryRun =
  | { ok: false; code: 'SCHEMA_MISMATCH'; messages: string[] }
  | {
      ok: true;
      schema: Schema;
      tables: TablePlan[];
      totalSourceRows: number;
      totalDestRows: number;
      /** Tables cleared on the destination but not reloaded, in insert order. */
      skippedTables: string[];
      /** Every D1 query the execute path makes, including this preflight. */
      estimatedQueries: number;
      /** Queries the copy may spend: QUERY_BUDGET less the refresh reserve. */
      queryBudget: number;
    };

export type CopyPlan = Extract<CopyDryRun, { ok: true }>;

export interface CopyResult {
  inserted: number;
  perTable: Record<string, number>;
}

function sizeTable(info: TableInfo, count: TableCount, sourceBytes: number): TablePlan {
  const n = count.sourceRows;
  const avgRowBytes = n > 0 ? Math.max(1, Math.ceil(sourceBytes / n)) : 1;
  const byParams = Math.max(1, Math.floor(MAX_BOUND_PARAMS / Math.max(1, info.columns.length)));
  const rowsPerStatement = Math.max(
    1,
    Math.min(byParams, Math.floor(STATEMENT_BYTES / avgRowBytes)),
  );
  const statementsPerBatch = Math.max(
    1,
    Math.min(
      MAX_BATCH_STATEMENTS,
      Math.floor(BATCH_BYTES / (avgRowBytes * rowsPerStatement)),
      Math.floor(MAX_READ_PAGE / rowsPerStatement),
    ),
  );
  const rowsPerBatch = rowsPerStatement * statementsPerBatch;
  const pageRows = Math.min(MAX_READ_PAGE, Math.floor(READ_PAGE_BYTES / avgRowBytes));
  const readPage = Math.max(rowsPerBatch, Math.floor(pageRows / rowsPerBatch) * rowsPerBatch);

  // The read loop stops on a short page, so an exact multiple costs one empty read.
  const reads = Math.floor(n / readPage) + 1;
  const inserts = Math.ceil(n / rowsPerBatch);
  const selfRefs =
    info.selfRefColumns.length > 0 && info.pkColumns.length > 0
      ? Math.ceil((n * info.selfRefColumns.length) / MAX_BATCH_STATEMENTS)
      : 0;
  return {
    ...count,
    avgRowBytes,
    readPage,
    rowsPerStatement,
    statementsPerBatch,
    skipped: false,
    queries: reads + inserts + selfRefs,
  };
}

/** `count(*)` plus the summed byte length of every column, for each table, in one
 * batch (one query against the invocation budget). */
async function measure(
  db: D1Database,
  schema: Schema,
  withBytes: boolean,
): Promise<Map<string, { rows: number; bytes: number }>> {
  const names = schema.insertOrder;
  const statements = names.map((name) => {
    const cols = schema.tablesByName.get(name)!.columns;
    // A never-copied table is counted, never sized: sizing reads every column.
    const bytes =
      withBytes && cols.length && !NEVER_COPY_TABLES.includes(name)
        ? `coalesce(sum(${cols.map((c) => `coalesce(length("${c}"),0)`).join('+')}),0)`
        : '0';
    return db.prepare(`SELECT count(*) AS n, ${bytes} AS bytes FROM "${name}"`);
  });
  const results = statements.length ? await db.batch<{ n: number; bytes: number }>(statements) : [];
  const out = new Map<string, { rows: number; bytes: number }>();
  names.forEach((name, i) => {
    const row = results[i]?.results[0];
    out.set(name, { rows: row?.n ?? 0, bytes: row?.bytes ?? 0 });
  });
  return out;
}

/** Stream a table one page at a time via rowid keyset pagination (index-free,
 * stable). Falls back to a single read for WITHOUT ROWID tables (none today).
 * Table names come from `sqlite_master`, so the interpolation is over trusted
 * identifiers. */
async function* readPages(db: D1Database, table: string, pageSize: number): AsyncGenerator<Row[]> {
  let after = 0;
  let first = true;
  for (;;) {
    let results: (Row & { __rid: number })[];
    try {
      ({ results } = await db
        .prepare(
          `SELECT rowid AS __rid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ${pageSize}`,
        )
        .bind(after)
        .all<Row & { __rid: number }>());
    } catch (err) {
      if (!first) throw err;
      yield (await db.prepare(`SELECT * FROM "${table}"`).all<Row>()).results;
      return;
    }
    first = false;
    if (results.length === 0) return;
    after = results[results.length - 1]!.__rid;
    for (const r of results) delete (r as Row).__rid;
    yield results;
    if (results.length < pageSize) return;
  }
}

/** Preflight + per-table count diff + query estimate. Default path of
 * `POST /api/copy` (no writes). Skipped tables stay in the count diff, marked
 * `skipped`, and add nothing to the estimate. `NEVER_COPY_TABLES` are skipped
 * whatever the options say. */
export async function copyDryRun(
  source: D1Database,
  dest: D1Database,
  { skipLogTables = true }: CopyOptions = {},
): Promise<CopyDryRun> {
  const [sourceSchema, destSchema] = [await introspect(source), await introspect(dest)];
  const messages = compareSchemas(sourceSchema, destSchema);
  if (messages.length) return { ok: false, code: 'SCHEMA_MISMATCH', messages };

  const sourceSizes = await measure(source, sourceSchema, true);
  const destSizes = await measure(dest, sourceSchema, false);
  const tables: TablePlan[] = [];
  const skippedTables: string[] = [];
  let totalSourceRows = 0;
  let totalDestRows = 0;
  let estimatedQueries = FIXED_QUERIES;
  for (const table of sourceSchema.insertOrder) {
    const src = sourceSizes.get(table)!;
    const count = { table, sourceRows: src.rows, destRows: destSizes.get(table)!.rows };
    const sized = sizeTable(sourceSchema.tablesByName.get(table)!, count, src.bytes);
    const skip = NEVER_COPY_TABLES.includes(table) || (skipLogTables && LOG_TABLES.includes(table));
    const plan = skip ? { ...sized, skipped: true, queries: 0 } : sized;
    if (skip) skippedTables.push(table);
    tables.push(plan);
    totalSourceRows += plan.sourceRows;
    totalDestRows += plan.destRows;
    estimatedQueries += plan.queries;
  }
  return {
    ok: true,
    schema: sourceSchema,
    tables,
    totalSourceRows,
    totalDestRows,
    skippedTables,
    estimatedQueries,
    queryBudget: QUERY_BUDGET - REFRESH_RESERVE,
  };
}

/** One multi-row INSERT (self-ref columns are nulled on the first pass). */
function insertStatement(dest: D1Database, table: TableInfo, rows: Row[]): D1PreparedStatement {
  const columnList = table.columns.map((c) => `"${c}"`).join(',');
  const tuple = `(${table.columns.map(() => '?').join(',')})`;
  const values = rows.flatMap((row) =>
    table.columns.map((c) => (table.selfRefColumns.includes(c) ? null : (row[c] ?? null))),
  );
  return dest
    .prepare(
      `INSERT INTO "${table.name}" (${columnList}) VALUES ${rows.map(() => tuple).join(',')}`,
    )
    .bind(...values);
}

/** Second-pass UPDATEs that restore the self-ref values once all rows of the table
 * exist (the parents of a self-FK are sibling rows). Empty unless the table has a
 * self-FK and a usable primary key. */
function selfRefUpdates(dest: D1Database, table: TableInfo, rows: Row[]): D1PreparedStatement[] {
  if (table.selfRefColumns.length === 0 || table.pkColumns.length === 0) return [];
  const where = table.pkColumns.map((pk) => `"${pk}" = ?`).join(' AND ');
  const updates: D1PreparedStatement[] = [];
  for (const row of rows) {
    for (const col of table.selfRefColumns) {
      const value = row[col];
      if (value == null) continue;
      updates.push(
        dest
          .prepare(`UPDATE "${table.name}" SET "${col}" = ? WHERE ${where}`)
          .bind(value, ...table.pkColumns.map((pk) => row[pk] ?? null)),
      );
    }
  }
  return updates;
}

async function runInBatches(
  dest: D1Database,
  statements: D1PreparedStatement[],
  perBatch: number,
  pacer: Pacer,
): Promise<void> {
  for (let i = 0; i < statements.length; i += perBatch) {
    const slice = statements.slice(i, i + perBatch);
    await pacedWrite(pacer, () => dest.batch(slice));
  }
}

/** Replace the destination's data with the source's, table by table. Caller has
 * already preflighted (schema match, query budget, confirmation) — this just
 * executes. */
export async function copyExecute(
  source: D1Database,
  dest: D1Database,
  plan: CopyPlan,
  pacer: Pacer = realPacer,
): Promise<CopyResult> {
  const { schema } = plan;
  // 1. Clear the destination atomically: null self-refs first (so a self-FK row's
  //    DELETE can't trip RESTRICT), then DELETE child-first.
  const clear: D1PreparedStatement[] = [];
  for (const name of schema.deleteOrder) {
    const table = schema.tablesByName.get(name)!;
    for (const col of table.selfRefColumns) {
      clear.push(dest.prepare(`UPDATE "${name}" SET "${col}" = NULL`));
    }
  }
  for (const name of schema.deleteOrder) {
    clear.push(dest.prepare(`DELETE FROM "${name}"`));
  }
  //    The clear is the heaviest single write, so the destination then rests a
  //    full window before the first INSERT.
  await pacedWrite(pacer, () => dest.batch(clear));
  await pacer.sleep(OVERLOAD_WINDOW_MS);

  // 2. Reload parent-first, one page in memory at a time. Inserts null self-refs;
  //    a final pass restores them (only `vendor_requests` has one, and it is small).
  //    A skipped table stays empty: step 1 cleared it and nothing references it.
  const perTable: Record<string, number> = {};
  const deferredSelfRefUpdates: D1PreparedStatement[] = [];
  let inserted = 0;

  for (const sizing of plan.tables) {
    const table = schema.tablesByName.get(sizing.table)!;
    // The never-copy check is repeated here so a hand-built plan cannot load a list.
    if (sizing.skipped || NEVER_COPY_TABLES.includes(table.name)) {
      perTable[table.name] = 0;
      continue;
    }
    let copied = 0;
    for await (const page of readPages(source, table.name, sizing.readPage)) {
      const statements: D1PreparedStatement[] = [];
      for (let i = 0; i < page.length; i += sizing.rowsPerStatement) {
        statements.push(insertStatement(dest, table, page.slice(i, i + sizing.rowsPerStatement)));
      }
      await runInBatches(dest, statements, sizing.statementsPerBatch, pacer);
      deferredSelfRefUpdates.push(...selfRefUpdates(dest, table, page));
      copied += page.length;
    }
    perTable[table.name] = copied;
    inserted += copied;
  }

  // 3. Restore self-references now that every row exists.
  await runInBatches(dest, deferredSelfRefUpdates, MAX_BATCH_STATEMENTS, pacer);

  return { inserted, perTable };
}
