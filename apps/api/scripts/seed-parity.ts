/**
 * seed-parity.ts: prove the Postgres seeds build the same database the SQLite seeds did
 * (AECI-2630, DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
 *
 * It builds two databases and compares them table by table, row by row:
 *
 *   SQLite    the 164 archived D1 migrations (`migrations-sqlite-archive/`, with every
 *             in-migration data backfill), then the SQLite seed files from a git ref
 *             (default: where this branch meets `origin/main`, whose seeds stay SQLite
 *             until the flip merges; after that pass the last pre-flip commit), in the
 *             `db:seed:local` order. better-sqlite3, in memory.
 *   Postgres  the baseline (`migrations-pg/`), then the Postgres seed files in this tree,
 *             in the same order, on a throwaway embedded server (or `--pg-url`).
 *
 * Both sides read "now" as one frozen instant (`--at`, default the current minute), so a
 * timestamp the seeds compute from now compares exactly. The SQLite text has each `'now'`
 * literal replaced, and the Postgres text each `now()` call.
 *
 * Values are compared after the type mapping pg-load uses (`scripts/pg-load/convert.ts`):
 * integer 0/1 to boolean, JSON text to `jsonb` compared with sorted keys, `json` byte for
 * byte, integers and floats as numbers. A table matches when both sides hold the same
 * multiset of rows.
 *
 * Usage (from apps/api):
 *   pnpm db:seed-parity
 *   pnpm db:seed-parity -- --with-opt-in              also the two opt-in fixture files
 *   pnpm db:seed-parity -- --sqlite-ref <commit>      the SQLite seeds at another commit
 *   pnpm db:seed-parity -- --sqlite-seed-dir <dir>    the SQLite seeds from a folder
 *   pnpm db:seed-parity -- --pg-url postgres://...    an existing server (its admin database)
 *
 * Exit codes: 0 every table matches; 1 a mismatch or a failure; 2 bad arguments.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import pg from 'pg';

import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { createDatabaseOptions } from '../src/db/pg-locale';
import { startEmbeddedPg, withDatabase, type RunningPg } from '../src/test/pg-server';
import { LOCAL_SEED_FILES, OPT_IN_SEED_FILES } from './lib/local-seeds.mjs';
import { quoteIdent, readTargetCatalog } from './pg-load/catalog';
import { canonicalToken, convertValue, fromPg, type TargetColumn } from './pg-load/convert';
import { isInternalTable, iterateRows, type SourceDb, type SourceTable } from './pg-load/source';

const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE_MIGRATIONS = join(API_DIR, 'migrations-sqlite-archive');
const PG_MIGRATIONS = join(API_DIR, 'migrations-pg');
const SEED_DIR = join(API_DIR, 'seed');

/** Every `pg` type parser set to identity, so values come back as Postgres prints them. */
const RAW_TYPES = { getTypeParser: () => (v: string) => v } as unknown as pg.CustomTypesConfig;

export interface ParityArgs {
  sqliteRef: string;
  sqliteSeedDir: string | null;
  withOptIn: boolean;
  pgUrl: string | null;
  at: Date;
}

export function parseParityArgs(argv: readonly string[], now = new Date()): ParityArgs {
  const at = new Date(now);
  at.setUTCSeconds(0, 0);
  const args: ParityArgs = {
    sqliteRef: '',
    sqliteSeedDir: null,
    withOptIn: false,
    pgUrl: null,
    at,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value.`);
      return v;
    };
    if (a === '--') continue;
    else if (a === '--sqlite-ref') args.sqliteRef = value();
    else if (a === '--sqlite-seed-dir') args.sqliteSeedDir = resolve(value());
    else if (a === '--with-opt-in') args.withOptIn = true;
    else if (a === '--pg-url') args.pgUrl = value();
    else if (a === '--at') {
      const d = new Date(value());
      if (Number.isNaN(d.getTime())) throw new Error('--at needs an ISO timestamp.');
      args.at = d;
    } else throw new Error(`Unknown argument "${a}".`);
  }
  return args;
}

/** Where HEAD meets origin/main: the newest commit whose seeds are still SQLite. */
function defaultSqliteRef(): string {
  const r = spawnSync('git', ['merge-base', 'HEAD', 'origin/main'], {
    cwd: API_DIR,
    encoding: 'utf8',
  });
  if (r.status !== 0)
    throw new Error(`git merge-base HEAD origin/main failed. Pass --sqlite-ref. ${r.stderr}`);
  return r.stdout.trim();
}

/** The SQLite seed text with every `'now'` literal pinned to `at`. */
export function freezeSqliteNow(sql: string, at: Date): string {
  if (/\bCURRENT_(TIMESTAMP|DATE|TIME)\b/i.test(sql)) {
    throw new Error('A SQLite seed uses CURRENT_TIMESTAMP, which this script cannot freeze.');
  }
  const pinned = at.toISOString().replace('T', ' ').replace('Z', '');
  return sql.split("'now'").join(`'${pinned}'`);
}

/** The Postgres seed text with every `now()` pinned to `at`. */
export function freezePgNow(sql: string, at: Date): string {
  const other =
    /\b(current_timestamp|current_date|localtimestamp|clock_timestamp|statement_timestamp|transaction_timestamp)\b/i;
  if (other.test(sql)) {
    throw new Error(
      'A Postgres seed reads the time other than through now(). Use now() so it can be frozen.',
    );
  }
  return sql.replace(/\bnow\(\)/gi, `('${at.toISOString()}'::timestamptz)`);
}

/** The files to apply, in order. The opt-in files go before the counts, which run last. */
export function seedFiles(withOptIn: boolean): string[] {
  if (!withOptIn) return [...LOCAL_SEED_FILES];
  const files = LOCAL_SEED_FILES.filter((f) => f !== 'taxonomy-counts.sql');
  return [...files, ...OPT_IN_SEED_FILES, 'taxonomy-counts.sql'];
}

function sqliteSeedText(args: ParityArgs, file: string): string {
  if (args.sqliteSeedDir) return readFileSync(join(args.sqliteSeedDir, file), 'utf8');
  const r = spawnSync('git', ['show', `${args.sqliteRef}:apps/api/seed/${file}`], {
    cwd: API_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(`git show ${args.sqliteRef}:apps/api/seed/${file}: ${r.stderr}`);
  return r.stdout;
}

/** The archived D1 migrations, then the SQLite seeds. */
export function buildSqlite(args: ParityArgs): Database.Database {
  const db = new Database(':memory:');
  for (const f of readdirSync(SQLITE_MIGRATIONS)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(join(SQLITE_MIGRATIONS, f), 'utf8'));
  }
  for (const f of seedFiles(args.withOptIn)) {
    try {
      db.exec(freezeSqliteNow(sqliteSeedText(args, f), args.at));
    } catch (err) {
      throw new Error(`SQLite seed ${f}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }
  return db;
}

function sourceDb(db: Database.Database): SourceDb {
  const tables = new Map<string, SourceTable>();
  const names = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .all() as { name: string }[];
  for (const { name } of names) {
    if (isInternalTable(name)) continue;
    const info = db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all() as {
      name: string;
      pk: number;
    }[];
    tables.set(name, {
      name,
      columns: info.map((c) => c.name),
      primaryKey: info
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name),
    });
  }
  return { db, tables, fileUtf8Problems: [], otherObjects: [], bytes: 0 };
}

/** The baseline, then the Postgres seeds, into a new database on the server at `adminUrl`. */
async function buildPg(adminUrl: string, name: string, args: ParityArgs): Promise<pg.Client> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${quoteIdent(name)} ${createDatabaseOptions()}`);
  } finally {
    await admin.end();
  }
  const client = new pg.Client({ connectionString: withDatabase(adminUrl, name) });
  await client.connect();
  for (const f of readdirSync(PG_MIGRATIONS)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    for (const stmt of readFileSync(join(PG_MIGRATIONS, f), 'utf8').split(
      '--> statement-breakpoint',
    )) {
      if (stmt.trim()) await client.query(stmt);
    }
  }
  for (const f of seedFiles(args.withOptIn)) {
    try {
      await client.query(freezePgNow(readFileSync(join(SEED_DIR, f), 'utf8'), args.at));
    } catch (err) {
      throw new Error(`Postgres seed ${f}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
  }
  return client;
}

export interface TableParity {
  table: string;
  sqliteRows: number | null;
  pgRows: number | null;
  match: boolean;
  notes: string[];
}

/** Multiset difference: the tokens in `a` not matched one for one in `b`. */
function minus(a: readonly string[], b: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const t of b) counts.set(t, (counts.get(t) ?? 0) + 1);
  const out: string[] = [];
  for (const t of a) {
    const n = counts.get(t) ?? 0;
    if (n > 0) counts.set(t, n - 1);
    else out.push(t);
  }
  return out;
}

async function countPg(client: pg.Client, table: string): Promise<number> {
  const res = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${quoteIdent(table)}`,
  );
  return Number(res.rows[0]!.n);
}

/** Compare every table of the two databases. */
export async function compare(
  sqlite: Database.Database,
  client: pg.Client,
): Promise<TableParity[]> {
  const src = sourceDb(sqlite);
  const catalog = await readTargetCatalog(client, 'public');
  const names = [...new Set([...src.tables.keys(), ...catalog.tables.keys()])].sort();
  const out: TableParity[] = [];
  for (const table of names) {
    const cols: TargetColumn[] | undefined = catalog.tables.get(table);
    const s = src.tables.get(table);
    if (!cols || !s) {
      const rows = s
        ? Number(
            (
              sqlite.prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)}`).get() as {
                n: number;
              }
            ).n,
          )
        : await countPg(client, table);
      out.push({
        table,
        sqliteRows: s ? rows : null,
        pgRows: cols ? rows : null,
        match: rows === 0,
        notes: [`only in ${s ? 'SQLite' : 'Postgres'}`],
      });
      continue;
    }
    const notes: string[] = [];
    const missing = cols.filter((c) => !s.columns.includes(c.name)).map((c) => c.name);
    if (missing.length) notes.push(`columns missing in SQLite: ${missing.join(', ')}`);
    const extra = s.columns.filter((c) => !cols.some((t) => t.name === c));
    if (extra.length) notes.push(`columns only in SQLite: ${extra.join(', ')}`);
    const shared = cols.filter((c) => s.columns.includes(c.name));

    const left: string[] = [];
    for (const row of iterateRows(
      src,
      table,
      shared.map((c) => c.name),
    )) {
      const tokens = row.values.map((v, i) => {
        const r = convertValue(v, shared[i]!);
        if (!r.ok) {
          notes.push(`SQLite ${row.key} ${shared[i]!.name}: ${r.reason}`);
          return `!${r.reason}`;
        }
        return canonicalToken(r.value, shared[i]!);
      });
      left.push(JSON.stringify(tokens));
    }
    const res = await client.query({
      text: `SELECT ${shared.map((c) => quoteIdent(c.name)).join(', ')} FROM ${quoteIdent(table)}`,
      rowMode: 'array',
      types: RAW_TYPES,
    });
    const right = (res.rows as (string | null)[][]).map((r) =>
      JSON.stringify(r.map((raw, i) => canonicalToken(fromPg(raw, shared[i]!), shared[i]!))),
    );
    const onlySqlite = minus(left, right);
    const onlyPg = minus(right, left);
    for (const t of onlySqlite.slice(0, 5)) notes.push(`only in SQLite: ${t.slice(0, 400)}`);
    for (const t of onlyPg.slice(0, 5)) notes.push(`only in Postgres: ${t.slice(0, 400)}`);
    out.push({
      table,
      sqliteRows: left.length,
      pgRows: right.length,
      match: !onlySqlite.length && !onlyPg.length && !missing.length && !extra.length,
      notes,
    });
  }
  return out;
}

/** The report: one line per table, then a summary line. */
export function formatParity(result: readonly TableParity[]): string[] {
  const width = Math.max(5, ...result.map((r) => r.table.length));
  const lines = [`${'table'.padEnd(width)}  sqlite  postgres  result`];
  for (const r of result) {
    lines.push(
      `${r.table.padEnd(width)}  ${String(r.sqliteRows ?? '-').padStart(6)}  ${String(r.pgRows ?? '-').padStart(8)}  ${r.match ? 'same' : 'DIFFERENT'}`,
    );
    if (!r.match) for (const n of r.notes) lines.push(`    ${n}`);
  }
  const bad = result.filter((r) => !r.match);
  const withRows = result.filter((r) => (r.sqliteRows ?? 0) + (r.pgRows ?? 0) > 0);
  const rows = result.reduce((n, r) => n + (r.pgRows ?? 0), 0);
  lines.push(
    `${result.length} tables compared, ${withRows.length} with rows, ${rows} Postgres rows. ` +
      (bad.length ? `${bad.length} table(s) differ.` : 'Every table holds the same rows.'),
  );
  return lines;
}

export async function main(argv: string[]): Promise<number> {
  let args: ParityArgs;
  try {
    args = parseParityArgs(argv);
    if (!args.sqliteSeedDir && !args.sqliteRef) args.sqliteRef = defaultSqliteRef();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  console.log(
    `SQLite: migrations-sqlite-archive/ + seeds from ${args.sqliteSeedDir ?? `git ${args.sqliteRef}`}`,
  );
  console.log('Postgres: migrations-pg/ + seed/ in this tree');
  console.log(`Seeds: ${seedFiles(args.withOptIn).join(', ')}`);
  console.log(`Now frozen at ${args.at.toISOString()}\n`);

  let server: RunningPg | null = null;
  let client: pg.Client | null = null;
  const sqlite = buildSqlite(args);
  const dbName = `aeci_seed_parity_${process.pid}`;
  try {
    if (!args.pgUrl) server = await startEmbeddedPg();
    client = await buildPg(args.pgUrl ?? server!.url, dbName, args);
    const result = await compare(sqlite, client);
    for (const line of formatParity(result)) console.log(line);
    return result.every((r) => r.match) ? 0 : 1;
  } finally {
    sqlite.close();
    await client?.end().catch(() => {});
    if (args.pgUrl) {
      const admin = new pg.Client({ connectionString: args.pgUrl });
      await admin.connect();
      await admin
        .query(`DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE)`)
        .catch(() => {});
      await admin.end();
    }
    if (server) await server.stop();
  }
}

if (isEntryPoint(import.meta.url)) {
  // exitCode, not exit(): embedded-postgres hooks process.exit and warns when it is called.
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
