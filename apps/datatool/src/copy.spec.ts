import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';

import {
  copyDryRun,
  copyExecute,
  isD1Overloaded,
  LOG_TABLES,
  NEVER_COPY_TABLES,
  STACK_TABLES_WITHOUT_ACCOUNT_DATA,
  type Pacer,
} from './copy';
import { introspect } from './introspect';
import { makeShimDb, type ShimHandle } from './test/d1';
import { seedCatalog, seedProfileAndReview, seedSelfRefRequests } from './test/seed-fixture';

/** Wraps a shim so every D1 query is counted the way the platform counts them: one
 * per `all`/`first`/`run`, one per `batch()` whatever its length. */
function counted(db: D1Database): { db: D1Database; queries: () => number } {
  let n = 0;
  type Inner = D1PreparedStatement;
  const wrap = (stmt: Inner): Inner =>
    ({
      inner: stmt,
      bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
      all: () => (n++, stmt.all()),
      first: (col?: string) => (n++, stmt.first(col as string)),
      run: () => (n++, stmt.run()),
    }) as unknown as Inner;
  const proxy = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (stmts: Inner[]) => (
      n++,
      db.batch(stmts.map((s) => (s as unknown as { inner: Inner }).inner))
    ),
  } as unknown as D1Database;
  return { db: proxy, queries: () => n };
}

/** A clock that only moves when the code sleeps, and records every sleep. */
function fakePacer(): Pacer & { sleeps: number[] } {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

const OVERLOADED =
  'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window';

/** Fails the first `failures` destination batches whose first statement matches
 * `match`, the way D1 refuses an overloaded batch: nothing is applied. */
function flakyBatches(
  db: D1Database,
  match: RegExp,
  failures: number,
  message = OVERLOADED,
): { db: D1Database; refused: () => number } {
  let refused = 0;
  const proxy = {
    prepare: (sql: string) => {
      const stmt = db.prepare(sql) as D1PreparedStatement & { __sql?: string };
      const tag = (s: D1PreparedStatement): D1PreparedStatement => {
        (s as D1PreparedStatement & { __sql?: string }).__sql = sql;
        const bind = s.bind.bind(s);
        s.bind = (...args: unknown[]) => tag(bind(...args));
        return s;
      };
      return tag(stmt);
    },
    batch: async (stmts: (D1PreparedStatement & { __sql?: string })[]) => {
      if (refused < failures && match.test(stmts[0]?.__sql ?? '')) {
        refused++;
        throw new Error(message);
      }
      return db.batch(stmts);
    },
  } as unknown as D1Database;
  return { db: proxy, refused: () => refused };
}

function count(raw: Database.Database, table: string): number {
  return (raw.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n;
}

describe('introspect', () => {
  let h: ShimHandle;
  beforeEach(async () => {
    h = await makeShimDb();
  });
  afterEach(() => h.dispose());

  it('discovers user tables and excludes d1_migrations + internals', async () => {
    const { tablesByName } = await introspect(h.db);
    const names = [...tablesByName.keys()];
    expect(names).toContain('products');
    expect(names).toContain('vendor_requests');
    expect(names).not.toContain('d1_migrations');
    expect(names.some((n) => n.startsWith('sqlite_'))).toBe(false);
    expect(names.some((n) => n.startsWith('_cf_'))).toBe(false);
  });

  it('orders parents before children (topological insert order)', async () => {
    const { insertOrder } = await introspect(h.db);
    const at = (n: string) => insertOrder.indexOf(n);
    expect(at('products')).toBeLessThan(at('integrations'));
    expect(at('products')).toBeLessThan(at('reviews'));
    expect(at('vendors')).toBeLessThan(at('integrations'));
    expect(at('taxonomy_categories')).toBeLessThan(at('product_categories'));
    expect(at('workflow_instances')).toBeLessThan(at('workflow_transitions'));
    expect(at('vendors')).toBeLessThan(at('profiles')); // profiles -> vendors
  });

  it('detects the vendor_requests self-FK column', async () => {
    const { tablesByName } = await introspect(h.db);
    expect(tablesByName.get('vendor_requests')!.selfRefColumns).toContain(
      'duplicate_of_request_id',
    );
  });
});

describe('copy — full clone, replace/mirror', () => {
  let src: ShimHandle;
  let dst: ShimHandle;
  beforeEach(async () => {
    src = await makeShimDb();
    dst = await makeShimDb();
  });
  afterEach(() => {
    src.dispose();
    dst.dispose();
  });

  function seedSource(): void {
    const ids = seedCatalog(src.raw);
    seedProfileAndReview(src.raw, ids.productA);
    seedSelfRefRequests(src.raw, ids.productA);
  }

  it('dry-run reports per-table counts and writes nothing', async () => {
    seedSource();
    const plan = await copyDryRun(src.db, dst.db);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const products = plan.tables.find((t) => t.table === 'products')!;
    expect(products.sourceRows).toBe(2);
    expect(products.destRows).toBe(0);
    expect(count(dst.raw, 'products')).toBe(0); // untouched by dry-run
  });

  it('mirrors every table into an empty destination, preserving the self-FK', async () => {
    seedSource();
    const plan = await copyDryRun(src.db, dst.db, { skipLogTables: false });
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    const result = await copyExecute(src.db, dst.db, plan, fakePacer());

    for (const t of plan.tables) {
      expect(count(dst.raw, t.table), t.table).toBe(t.sourceRows);
    }
    expect(result.inserted).toBe(plan.totalSourceRows);

    const reqB = dst.raw
      .prepare("SELECT duplicate_of_request_id AS d FROM vendor_requests WHERE id = 'req-B'")
      .get() as { d: string | null };
    expect(reqB.d).toBe('req-A'); // self-FK restored

    const orphans = dst.raw
      .prepare(
        'SELECT count(*) AS n FROM reviews WHERE product_id NOT IN (SELECT id FROM products)',
      )
      .get() as { n: number };
    expect(orphans.n).toBe(0); // FK integrity
  });

  it('replaces pre-existing destination data (mirror, not merge)', async () => {
    seedSource();
    seedCatalog(dst.raw); // different starting data on dest
    dst.raw
      .prepare(
        `INSERT INTO vendor_requests (id, kind, target_type, target_id, submitter_email, body, created_at)
         VALUES ('dest-only', 'correction', 'vendor', 'x', 'z@example.com', 'stale dest row', '2026-01-01T00:00:00.000Z')`,
      )
      .run();

    const plan = await copyDryRun(src.db, dst.db);
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    await copyExecute(src.db, dst.db, plan, fakePacer());

    expect(count(dst.raw, 'vendor_requests')).toBe(count(src.raw, 'vendor_requests'));
    const stale = dst.raw
      .prepare("SELECT count(*) AS n FROM vendor_requests WHERE id = 'dest-only'")
      .get() as { n: number };
    expect(stale.n).toBe(0); // replaced, not merged
  });

  it('aborts with SCHEMA_MISMATCH when columns differ', async () => {
    dst.raw.prepare('ALTER TABLE products ADD COLUMN __drift TEXT').run();
    const plan = await copyDryRun(src.db, dst.db);
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.code).toBe('SCHEMA_MISMATCH');
    expect(plan.messages.join(' ')).toContain('products');
  });

  it('streams a table larger than one read page and spends exactly the estimated queries', async () => {
    seedSource();
    const insert = src.raw.prepare('INSERT INTO page_views (path, created_at) VALUES (?, ?)');
    src.raw.transaction(() => {
      for (let i = 0; i < 25_000; i++) insert.run(`/products/p-${i}`, '2026-10-01T00:00:00.000Z');
    })();
    const source = counted(src.db);
    const dest = counted(dst.db);

    const plan = await copyDryRun(source.db, dest.db, { skipLogTables: false });
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    const pageViews = plan.tables.find((t) => t.table === 'page_views')!;
    expect(pageViews.readPage).toBeLessThan(25_000); // more than one page
    expect(pageViews.rowsPerStatement).toBeGreaterThan(1); // multi-row INSERTs

    const result = await copyExecute(source.db, dest.db, plan, fakePacer());
    expect(count(dst.raw, 'page_views')).toBe(25_000);
    expect(result.perTable['page_views']).toBe(25_000);
    expect(result.inserted).toBe(plan.totalSourceRows);
    expect(source.queries() + dest.queries()).toBe(plan.estimatedQueries);
    expect(plan.estimatedQueries).toBeLessThan(plan.queryBudget);
  }, 60_000);

  describe('log tables (AECI-2408)', () => {
    /** One row in each log table, on the given database. */
    function seedLogs(raw: Database.Database, tag: string): void {
      raw
        .prepare('INSERT INTO page_views (id, path, created_at) VALUES (?, ?, ?)')
        .run(1, '/' + tag, '2026-10-01T00:00:00.000Z');
      raw
        .prepare(
          `INSERT INTO page_view_classifications
             (page_view_id, class, reason_codes, classifier_version, evaluated_at, evidence_from, evidence_to, view_day, created_at)
           VALUES (1, 'unresolved', '[]', ?, '2026-10-02T00:00:00.000Z', '2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z', '2026-10-01', '2026-10-02T00:00:00.000Z')`,
        )
        .run(tag);
      raw
        .prepare(
          `INSERT INTO page_view_classification_days (view_day, classifier_version, last_evaluated_at)
           VALUES ('2026-10-01', ?, '2026-10-02T00:00:00.000Z')`,
        )
        .run(tag);
      raw
        .prepare(
          `INSERT INTO audit_log (id, actor_type, action, created_at)
           VALUES (?, 'system', 'test.' || ?, '2026-10-01T00:00:00.000Z')`,
        )
        .run(tag + '-audit', tag);
      raw
        .prepare('INSERT INTO job_runs (job, started_at) VALUES (?, ?)')
        .run(tag, '2026-10-01T00:00:00.000Z');
      raw
        .prepare('INSERT INTO google_inspection_usage (hour, lane, requests) VALUES (?, ?, 1)')
        .run('2026-10-01T00', tag);
      // AECI-936: the search-console tables, with no entity, so no parent is needed.
      const url = `https://www.aecintegrations.com/${tag}`;
      raw
        .prepare(
          `INSERT INTO search_console_daily (day, engine, host, url, impressions, clicks, fetched_at)
           VALUES ('2026-10-01', 'google', 'www.aecintegrations.com', ?, 1, 0, '2026-10-02T00:00:00.000Z')`,
        )
        .run(url);
      raw
        .prepare(
          `INSERT INTO search_console_pulls (engine, host, day, rows, fetched_at, source)
           VALUES ('google', ?, '2026-10-01', 1, '2026-10-02T00:00:00.000Z', 'weekly')`,
        )
        .run(tag);
      raw
        .prepare(
          `INSERT INTO search_console_query_windows
             (engine, host, url, window_end, window_start, distinct_queries, named_clicks, named_impressions, top_queries, fetched_at)
           VALUES ('google', 'www.aecintegrations.com', ?, '2026-10-01', '2026-09-04', 0, 0, 0, '[]', '2026-10-02T00:00:00.000Z')`,
        )
        .run(url);
      raw
        .prepare(
          `INSERT INTO search_console_url_status (engine, url, host, checked_at)
           VALUES ('google', ?, 'www.aecintegrations.com', '2026-10-02T00:00:00.000Z')`,
        )
        .run(url);
      // AECI-940: the outbound click tables, with no entity, so no parent is needed.
      raw
        .prepare(
          `INSERT INTO outbound_click_daily
             (day, source_entity_type, source_key, owner_key, link_origin, link_purpose, clicks, pulled_at)
           VALUES ('2026-10-01', 'vendor', ?, '', 'vendor', 'website', 1, '2026-10-02T00:00:00.000Z')`,
        )
        .run(tag);
      raw
        .prepare(
          `INSERT INTO outbound_click_pulls (day, rows, clicks, unattributed, pulled_at, source)
           VALUES ('2026-10-01', 1, 1, 0, '2026-10-02T00:00:00.000Z', 'daily')`,
        )
        .run();
      raw
        .prepare(
          `INSERT INTO search_console_window_pulls (engine, host, window_end, window_start, rows, fetched_at, source)
           VALUES ('google', ?, '2026-10-01', '2026-09-04', 1, '2026-10-02T00:00:00.000Z', 'weekly')`,
        )
        .run(tag);
    }

    it('skips the log tables by default: listed and marked, excluded from the estimate', async () => {
      seedSource();
      seedLogs(src.raw, 'src');
      const skipping = await copyDryRun(src.db, dst.db);
      const full = await copyDryRun(src.db, dst.db, { skipLogTables: false });
      if (!skipping.ok || !full.ok) throw new Error('unexpected schema mismatch');

      expect([...skipping.skippedTables].sort()).toEqual(
        [...LOG_TABLES, ...NEVER_COPY_TABLES].sort(),
      );
      expect([...full.skippedTables].sort()).toEqual([...NEVER_COPY_TABLES].sort());
      for (const name of LOG_TABLES) {
        const t = skipping.tables.find((x) => x.table === name)!;
        expect(t.skipped, name).toBe(true);
        expect(t.queries, name).toBe(0);
        expect(t.sourceRows, name).toBe(1); // still in the count diff
      }
      for (const name of ['page_view_product_daily', 'promote_jobs', 'products']) {
        expect(skipping.tables.find((x) => x.table === name)!.skipped, name).toBe(false);
      }
      const logCost = full.tables
        .filter((t) => LOG_TABLES.includes(t.table))
        .reduce((n, t) => n + t.queries, 0);
      expect(logCost).toBeGreaterThan(0);
      expect(skipping.estimatedQueries).toBe(full.estimatedQueries - logCost);
    });

    it('clears the destination log tables, reloads nothing into them, and spends exactly the estimate', async () => {
      seedSource();
      seedLogs(src.raw, 'src');
      seedCatalog(dst.raw);
      seedLogs(dst.raw, 'dst');
      const source = counted(src.db);
      const dest = counted(dst.db);
      const inserts: string[] = [];
      const watched = {
        prepare: (sql: string) => {
          if (sql.startsWith('INSERT')) inserts.push(sql.slice(0, 60));
          return dest.db.prepare(sql);
        },
        batch: (stmts: D1PreparedStatement[]) => dest.db.batch(stmts),
      } as unknown as D1Database;

      const plan = await copyDryRun(source.db, watched);
      if (!plan.ok) throw new Error('unexpected schema mismatch');
      const result = await copyExecute(source.db, watched, plan, fakePacer());

      for (const name of LOG_TABLES) {
        expect(count(dst.raw, name), name).toBe(0); // cleared, not reloaded
        expect(result.perTable[name], name).toBe(0);
        expect(
          inserts.some((sql) => sql.startsWith(`INSERT INTO "${name}"`)),
          name,
        ).toBe(false);
      }
      for (const t of plan.tables.filter((x) => !x.skipped)) {
        expect(count(dst.raw, t.table), t.table).toBe(t.sourceRows);
      }
      expect(source.queries() + dest.queries()).toBe(plan.estimatedQueries);
    });

    it('copies the log tables when skipLogTables is false', async () => {
      seedSource();
      seedLogs(src.raw, 'src');
      seedLogs(dst.raw, 'dst');
      const plan = await copyDryRun(src.db, dst.db, { skipLogTables: false });
      if (!plan.ok) throw new Error('unexpected schema mismatch');
      await copyExecute(src.db, dst.db, plan, fakePacer());
      for (const name of LOG_TABLES) expect(count(dst.raw, name), name).toBe(1);
      const job = dst.raw.prepare('SELECT job FROM job_runs').get() as { job: string };
      expect(job.job).toBe('src'); // the source's row, not the destination's
    });
  });

  describe('saved software lists are never copied (AECI-2468, MY_STACK_SPEC §4 rule 2)', () => {
    const LABEL = 'Estimating secret group';

    /** One group and two items (one grouped, one not) for a profile, on `raw`. */
    function seedStack(raw: Database.Database, tag: string, productId: string): void {
      const now = '2026-12-01T00:00:00.000Z';
      raw
        .prepare(
          'INSERT INTO stack_groups (id, profile_id, label, position, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
        )
        .run(`${tag}-group`, 'prof-1', LABEL, now, now);
      const item = raw.prepare(
        'INSERT INTO stack_items (id, profile_id, product_id, group_id, added_at) VALUES (?, ?, ?, ?, ?)',
      );
      item.run(`${tag}-item-1`, 'prof-1', productId, `${tag}-group`, now);
      item.run(`${tag}-item-2`, 'prof-1', productId, null, now);
    }

    function seedBoth(): void {
      const srcIds = seedCatalog(src.raw);
      seedProfileAndReview(src.raw, srcIds.productA);
      seedStack(src.raw, 'src', srcIds.productA);
      const dstIds = seedCatalog(dst.raw);
      seedProfileAndReview(dst.raw, dstIds.productA);
      seedStack(dst.raw, 'dst', dstIds.productA);
    }

    it.each([{}, { skipLogTables: true }, { skipLogTables: false }])(
      'clears the destination lists and loads none from the source (options %j)',
      async (options) => {
        seedBoth();
        const sent: string[] = [];
        const read: string[] = [];
        const watch = (db: D1Database, seen: string[]): D1Database =>
          ({
            prepare: (sql: string) => {
              seen.push(sql);
              return db.prepare(sql);
            },
            batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
          }) as unknown as D1Database;

        const plan = await copyDryRun(watch(src.db, read), watch(dst.db, sent), options);
        if (!plan.ok) throw new Error('unexpected schema mismatch');
        for (const name of NEVER_COPY_TABLES) {
          const t = plan.tables.find((x) => x.table === name)!;
          expect(t.skipped, name).toBe(true);
          expect(t.queries, name).toBe(0);
          expect(plan.skippedTables, name).toContain(name);
        }
        const result = await copyExecute(
          watch(src.db, read),
          watch(dst.db, sent),
          plan,
          fakePacer(),
        );

        for (const name of NEVER_COPY_TABLES) {
          expect(count(dst.raw, name), name).toBe(0); // the destination's own rows are gone
          expect(result.perTable[name], name).toBe(0);
          expect(
            sent.some((sql) => sql.startsWith(`INSERT INTO "${name}"`)),
            name,
          ).toBe(false);
          // The source is asked for a row count and nothing else.
          const reads = read.filter((sql) => sql.includes(`"${name}"`));
          expect(reads.length, name).toBeGreaterThan(0);
          for (const sql of reads) {
            expect(sql, name).toBe(`SELECT count(*) AS n, 0 AS bytes FROM "${name}"`);
          }
        }
        // The rest of the clone still lands, and the source keeps its lists.
        expect(count(dst.raw, 'profiles')).toBe(1);
        expect(count(dst.raw, 'products')).toBe(count(src.raw, 'products'));
        expect(count(src.raw, 'stack_items')).toBe(2);
        expect(dst.raw.pragma('foreign_key_check')).toEqual([]);
      },
    );

    it('a plan edited to un-skip a list still loads nothing', async () => {
      seedBoth();
      const plan = await copyDryRun(src.db, dst.db, { skipLogTables: false });
      if (!plan.ok) throw new Error('unexpected schema mismatch');
      const forged = {
        ...plan,
        skippedTables: [],
        tables: plan.tables.map((t) => ({ ...t, skipped: false })),
      };
      const result = await copyExecute(src.db, dst.db, forged, fakePacer());
      for (const name of NEVER_COPY_TABLES) {
        expect(count(dst.raw, name), name).toBe(0);
        expect(result.perTable[name], name).toBe(0);
      }
    });

    it('no table outside the list references a never-copied table', async () => {
      // An emptied table is only FK-safe while nothing that IS reloaded points at it.
      const { tablesByName } = await introspect(src.db);
      for (const table of tablesByName.keys()) {
        if (NEVER_COPY_TABLES.includes(table)) continue;
        const parents = (
          src.raw.prepare(`PRAGMA foreign_key_list("${table}")`).all() as { table: string }[]
        ).map((fk) => fk.table);
        for (const parent of parents) {
          expect(NEVER_COPY_TABLES, `${table} → ${parent}`).not.toContain(parent);
        }
      }
    });

    /** The `stack_*` names on neither list, or on both. */
    const unclassified = (names: readonly string[]): string[] =>
      names.filter(
        (n) => NEVER_COPY_TABLES.includes(n) === STACK_TABLES_WITHOUT_ACCOUNT_DATA.includes(n),
      );

    /**
     * The guard for the next table. Every `stack_*` table is either never copied or
     * named in `STACK_TABLES_WITHOUT_ACCOUNT_DATA`, so a new one fails here until
     * someone decides. The names come from `apps/api/src/db/schema.ts` and from the
     * migrated database, so the test trips on the schema edit and on the migration.
     */
    it('every stack_* table is classified: never copied, or holds no account data', async () => {
      const schemaTs = readFileSync(
        join(process.cwd(), '..', 'api', 'src', 'db', 'schema.ts'),
        'utf8',
      );
      const declared = [...schemaTs.matchAll(/sqliteTable\(\s*'(stack_[a-z0-9_]+)'/g)].map(
        (m) => m[1]!,
      );
      const { tablesByName } = await introspect(src.db);
      const migrated = [...tablesByName.keys()].filter((n) => n.startsWith('stack_'));
      const all = [...new Set([...declared, ...migrated])];

      // The regex still finds today's tables. An empty list would pass everything.
      expect(declared).toEqual(expect.arrayContaining(['stack_items', 'stack_groups']));
      expect(migrated).toEqual(expect.arrayContaining(['stack_items', 'stack_groups']));

      expect(
        unclassified(all),
        'add each to NEVER_COPY_TABLES in copy.ts if it holds per-reader data, or to STACK_TABLES_WITHOUT_ACCOUNT_DATA if it holds none',
      ).toEqual([]);
      // A table that keys to an account can never be on the safe list.
      for (const name of STACK_TABLES_WITHOUT_ACCOUNT_DATA) {
        expect(tablesByName.get(name)?.columns ?? [], name).not.toContain('profile_id');
      }
    });

    it('the classification rule flags a new stack_* table, and one on both lists', () => {
      expect(unclassified(['stack_items', 'stack_groups', 'stack_usage_snapshots'])).toEqual([]);
      // Step D's table does not exist yet. It must fail until someone lists it.
      expect(unclassified(['stack_items', 'stack_email_consents'])).toEqual([
        'stack_email_consents',
      ]);
    });
  });

  it('rests a full 10 s window after the destination clear, before the first INSERT', async () => {
    seedSource();
    const plan = await copyDryRun(src.db, dst.db);
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    const pacer = fakePacer();
    await copyExecute(src.db, dst.db, plan, pacer);
    expect(pacer.sleeps[0]).toBe(10_000);
  });

  it('retries a batch D1 refuses as overloaded, and still mirrors every row', async () => {
    seedSource();
    const plan = await copyDryRun(src.db, dst.db);
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    const dest = flakyBatches(dst.db, /^INSERT INTO "products"/, 2);
    const pacer = fakePacer();
    const result = await copyExecute(src.db, dest.db, plan, pacer);

    expect(dest.refused()).toBe(2);
    expect(pacer.sleeps).toContain(2_000);
    expect(pacer.sleeps).toContain(5_000);
    for (const t of plan.tables) {
      expect(count(dst.raw, t.table), t.table).toBe(t.sourceRows);
    }
    expect(result.inserted).toBe(plan.totalSourceRows);
  });

  it('retries an overloaded clear', async () => {
    seedSource();
    seedCatalog(dst.raw);
    const plan = await copyDryRun(src.db, dst.db);
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    const dest = flakyBatches(dst.db, /^(UPDATE|DELETE)/, 1);
    await copyExecute(src.db, dest.db, plan, fakePacer());
    expect(dest.refused()).toBe(1);
    expect(count(dst.raw, 'products')).toBe(count(src.raw, 'products'));
  });

  it('gives up after five retries and surfaces the overload error', async () => {
    seedSource();
    const plan = await copyDryRun(src.db, dst.db);
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    const dest = flakyBatches(dst.db, /^INSERT INTO "products"/, 99);
    await expect(copyExecute(src.db, dest.db, plan, fakePacer())).rejects.toThrow(
      /D1 DB is overloaded/,
    );
    expect(dest.refused()).toBe(6); // first try + five retries
  });

  it('does not retry an error that is not an overload', async () => {
    seedSource();
    const plan = await copyDryRun(src.db, dst.db);
    if (!plan.ok) throw new Error('unexpected schema mismatch');
    const dest = flakyBatches(
      dst.db,
      /^INSERT INTO "products"/,
      99,
      'D1_ERROR: UNIQUE constraint failed',
    );
    await expect(copyExecute(src.db, dest.db, plan, fakePacer())).rejects.toThrow(/UNIQUE/);
    expect(dest.refused()).toBe(1);
  });
});

describe('isD1Overloaded', () => {
  it('matches every D1 overload variant and nothing else', () => {
    expect(isD1Overloaded(new Error(OVERLOADED))).toBe(true);
    expect(isD1Overloaded(new Error('D1 DB is overloaded. Too many requests queued.'))).toBe(true);
    expect(isD1Overloaded(new Error('D1 DB is overloaded. Requests queued for too long.'))).toBe(
      true,
    );
    expect(
      isD1Overloaded(new Error("D1 DB's isolate exceeded its memory limit and was reset.")),
    ).toBe(false);
    expect(isD1Overloaded(new Error('UNIQUE constraint failed'))).toBe(false);
  });
});
