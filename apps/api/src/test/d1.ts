/**
 * In-memory D1 test harness (ADR 0016 / AECI-253). Spins a real SQLite database
 * via better-sqlite3, applies the actual generated Drizzle migrations, and
 * returns a Drizzle client cast to the production `Db` type plus a `DbFactory` to
 * inject into route-handler factories. Specs seed real rows and assert real query
 * + mapper output — far more faithful than mocking the client, and the relational
 * query builder parses correctly here (sql.js does not).
 *
 * `db.batch()` is D1-only; better-sqlite3 is synchronous and has none, so we shim
 * it to run the statements inside one better-sqlite3 transaction (atomic, rolls
 * back on a thrown constraint error). That preserves the Spec §26.1 audit-in-tx
 * invariant the write paths rely on. WRITE handlers must still NOT depend on batch
 * return values (generate ids up front) — that is the cleaner production pattern
 * regardless.
 *
 * The shim does return one result **per statement**, positionally, because
 * `db.batch()` is not only a write construct: `GET /api/vendor/updates` (AECI-627)
 * batches eight SELECTs to buy one D1 round trip instead of eight, and a shim that
 * answered `[]` would make every cursor read `undefined` — the endpoint would
 * "pass" its specs while reporting that nothing ever changes. better-sqlite3 needs
 * the read/write split made explicit (`.run()` on a SELECT returns no rows;
 * `.all()` on an INSERT without RETURNING throws), so it is taken from the
 * statement's own compiled SQL rather than guessed from the builder type.
 *
 * Relational builders (`db.query.*.findFirst` / `findMany`) have neither `.all()` nor
 * `.run()` on the sync client — they have `.sync()`, which returns the MAPPED rows
 * (`findFirst` → one object or `undefined`), exactly what D1's native `batch` hands
 * back for them, so the shim takes that branch first.
 *
 * A batched `findFirst` that matches nothing throws, as it does under D1: drizzle
 * 0.45 maps the miss through the row mapper and crashes (AECI-1507). Batch
 * `findMany({ limit: 1 })` instead.
 *
 * A batched statement whose output has two columns with the same NAME is refused
 * too. In a D1 batch drizzle rebuilds each row from `Object.keys(row)`, so
 * duplicate names collapse and every later field shifts. better-sqlite3 reads rows
 * as arrays and never sees it. Alias the columns (`sql\`…\`.as('a_slug')`).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import type { Db, DbContext, GetDbOptions } from '../db/client';
import { schema } from '../db/schema';
import type { DbFactory } from '../lib/handler-utils';

// Every committed migration, in order, split into individual statements on
// Drizzle's `--> statement-breakpoint` marker. cwd is the `apps/api` package
// when vitest runs.
const MIGRATIONS_DIR = join(process.cwd(), 'migrations');

/** Committed migration filenames, in apply order. */
export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/** One migration's statements, split on Drizzle's marker. Exported so a spec can
 *  apply a single migration to an ALREADY-SEEDED database — the only way to test a
 *  destructive migration honestly, since one that applies cleanly to an empty table
 *  proves nothing (`docs/migrations.md` §3.3a rule 3). */
export function statementsForMigration(file: string): string[] {
  return readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
    .split('--> statement-breakpoint')
    .map((part) => part.trim())
    .filter(Boolean);
}

function migrationStatements(upToExclusive?: string): string[] {
  const out: string[] = [];
  for (const file of migrationFiles()) {
    if (upToExclusive && file >= upToExclusive) break;
    out.push(...statementsForMigration(file));
  }
  return out;
}

/**
 * The real `setImmediate`, captured when this module loads. A spec that later calls
 * `vi.useFakeTimers()` replaces the global, and a faked one would never fire.
 */
const realSetImmediate = globalThis.setImmediate;

/**
 * Let the event loop run once (AECI-1916). Everything this harness does is
 * synchronous, and a route spec over it settles in microtasks alone, so without
 * this a whole spec file can run without the event loop turning. The vitest worker
 * then cannot read the main process's reply to its `onTaskUpdate` RPC. When the
 * file has run longer than birpc's 60 s timeout, the timer fires first and the run
 * exits 1 with "Timeout calling onTaskUpdate", every test green.
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => realSetImmediate(resolve));
}

/**
 * The migrated schema as a serialized SQLite image, built once per spec file and
 * keyed by `upToExclusive`. Replaying about 600 migration statements cost about
 * 110 ms per test. Opening a copy of the image costs about 1 ms. The image is the
 * database file only: connection pragmas such as `foreign_keys` are set again on
 * every open.
 */
const migratedImages = new Map<string, Buffer>();

function migratedImage(upToExclusive?: string): Buffer {
  const key = upToExclusive ?? '';
  let image = migratedImages.get(key);
  if (!image) {
    const build = new Database(':memory:');
    build.pragma('foreign_keys = ON');
    for (const stmt of migrationStatements(upToExclusive)) build.prepare(stmt).run();
    image = build.serialize();
    build.close();
    migratedImages.set(key, image);
  }
  return image;
}

type Stmt = {
  run?: () => unknown;
  all?: () => unknown;
  sync?: () => unknown;
  /** Set on relational queries: `'first'` for `findFirst`, `'many'` for `findMany`. */
  mode?: string;
  toSQL?: () => { sql: string };
};

/** Does this statement return rows? Read off the compiled SQL, so a builder shape
 *  that cannot be introspected simply falls back to the write path. */
function returnsRows(stmt: Stmt): boolean {
  if (typeof stmt.all !== 'function' || typeof stmt.toSQL !== 'function') return false;
  // AECI-2260: a write with RETURNING yields rows on D1's batch path too, as drizzle's D1
  // session maps it in `all` mode. Treating it as a plain run here lost the rows.
  const text = stmt.toSQL().sql;
  return /^\s*(select|with)\b/i.test(text) || /\breturning\b/i.test(text);
}

/** D1's batch path keys rows by column name (see header); refuse a statement that
 *  would lose a column to a duplicate name. */
function assertDistinctColumnNames(raw: Database.Database, stmt: Stmt): void {
  if (typeof stmt.toSQL !== 'function') return;
  const names = raw
    .prepare(stmt.toSQL().sql)
    .columns()
    .map((c) => c.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) {
    throw new Error(
      `db.batch() statement returns two columns named "${dup}"; D1 collapses them. Alias one with .as(): ${stmt.toSQL().sql.slice(0, 160)}`,
    );
  }
}

export interface TestDb {
  /** Drizzle client over the in-memory DB, typed as the production `Db`. */
  db: Db;
  /** `{ db, getBookmark }` — the shape route handlers consume. */
  dbCtx: DbContext;
  /** Inject into a handler factory: `createXHandler(testDb.factory)`. */
  factory: DbFactory;
  /** Underlying better-sqlite3 handle (for raw seeding / teardown). */
  raw: Database.Database;
  /** Apply one migration file by name, against whatever is already in the DB. */
  applyMigration(file: string): void;
  dispose(): void;
}

/**
 * Build a fresh, migrated, empty in-memory D1. Call per test (cheap, sync init).
 *
 * `opts.upToExclusive` stops BEFORE the named migration file, so a spec can seed
 * the pre-migration shape and then apply that one migration itself. Used to test
 * destructive migrations against non-empty data.
 */
export async function makeTestDb(opts: { upToExclusive?: string } = {}): Promise<TestDb> {
  // Yield one macrotask before the synchronous work below. See `yieldToEventLoop`.
  await yieldToEventLoop();
  const raw = new Database(migratedImage(opts.upToExclusive));
  raw.pragma('foreign_keys = ON');

  const sqlDb = drizzle(raw, { schema });

  // Shim the D1-only `batch()` onto the sync better-sqlite3 client (see header).
  (sqlDb as unknown as { batch: (stmts: ReadonlyArray<Stmt>) => Promise<unknown[]> }).batch =
    async (stmts) => {
      const runAll = raw.transaction(() => {
        const results: unknown[] = [];
        for (const stmt of stmts) {
          // A relational query (`db.query.x.findFirst/findMany`) has neither
          // `run()` nor `all()` on the sync driver. `sync()` runs it AND applies
          // the relational mapper (`GET /api/products/:slug`, AECI-1507).
          if (typeof stmt.sync === 'function') {
            assertDistinctColumnNames(raw, stmt);
            const result = stmt.sync();
            // drizzle 0.45's D1 batch maps an EMPTY `findFirst` as `[undefined]`
            // and throws a TypeError (`mapGetResult` in `drizzle-orm/d1/session`).
            // better-sqlite3 returns `undefined` cleanly, so mirror the crash here
            // or a spec passes on a read that 500s in production.
            if (stmt.mode === 'first' && result === undefined) {
              throw new TypeError(
                'findFirst in db.batch matched no row: D1 throws here. Use findMany with limit 1.',
              );
            }
            results.push(result);
          } else if (returnsRows(stmt)) {
            assertDistinctColumnNames(raw, stmt);
            results.push(stmt.all?.());
          } else results.push(stmt.run?.());
        }
        return results;
      });
      return runAll(); // throws → transaction rolls back → returned promise rejects
    };

  const db = sqlDb as unknown as Db;
  const dbCtx: DbContext = { db, getBookmark: () => null };
  return {
    db,
    dbCtx,
    factory: () => dbCtx,
    raw,
    applyMigration: (file: string) => {
      // `defer_foreign_keys` is the pragma D1 supports and the migration sets, but
      // better-sqlite3 resets it at each transaction boundary, so set it here too —
      // the harness runs statements outside an explicit transaction.
      raw.pragma('defer_foreign_keys = true');
      for (const stmt of statementsForMigration(file)) raw.prepare(stmt).run();
    },
    dispose: () => raw.close(),
  };
}

/**
 * A `DbFactory` over an existing `Db` that records the `opts` each call received
 * and lets a test set the bookmark `getBookmark()` reports. The in-memory harness
 * has no real D1 session, so this is how route specs assert the Sessions-API
 * threading (AECI-250): inbound `x-d1-bookmark` → `opts.bookmark`, the
 * `first-primary` write anchor, and the outbound `x-d1-bookmark` header.
 */
export interface RecordingFactory {
  /** Pass to a handler factory in place of `t.factory`. */
  factory: DbFactory;
  /** Every `opts` the factory was called with, in order (`{}` when omitted). */
  calls: GetDbOptions[];
  /** Set the bookmark the returned `DbContext.getBookmark()` reports. */
  setBookmark(bookmark: string | null): void;
}

export function recordingFactory(db: Db): RecordingFactory {
  const calls: GetDbOptions[] = [];
  let bookmark: string | null = null;
  const factory: DbFactory = (_env, opts) => {
    calls.push(opts ?? {});
    return { db, getBookmark: () => bookmark };
  };
  return {
    factory,
    calls,
    setBookmark: (b) => {
      bookmark = b;
    },
  };
}
