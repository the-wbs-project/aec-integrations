/**
 * pg-load.ts: copy a `wrangler d1 export` file into a Postgres app database and prove the
 * copy (AECI-2641, DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
 *
 * An ops script, not a migration. The target must already hold the Postgres baseline
 * (`db:migrate:pg`). THE TARGET DRIVES CONVERSION: column types, foreign keys, CHECKs and
 * identity sequences are read from the target's catalog, never from the Drizzle schema.
 * Rules: `scripts/pg-load/convert.ts`. Operator guide: `scripts/pg-load/README.md`.
 *
 * Subcommands:
 *   preflight     Check every source value against its target column with `typeof()`,
 *                 scan text for U+0000 and invalid UTF-8, and check that the two sides
 *                 hold the same tables and columns. Reports failing rows by table, column
 *                 and primary key. Writes nothing. Exit 1 on any failure.
 *   load          Runs preflight first and stops on any failure. Dry run by default: prints
 *                 the plan. With `--apply`, in ONE transaction: truncates every target
 *                 table, COPYs each table in foreign-key order, and resets every identity
 *                 and serial sequence past its table's highest key. A rerun truncates and
 *                 reloads, so it is safe. Prints the time per table and the total.
 *   verify        Row count and an order-independent checksum per table, export against
 *                 Postgres. Then every foreign key and CHECK on the target, by query.
 *                 With `--d1-counts <file>`, also compares the export's row counts with a
 *                 live D1 count taken after it (cutover step 11). Exit 1 on any mismatch.
 *   d1-count-sql  Prints the SQL that counts every exported table on D1, for
 *                 `wrangler d1 execute --json --command`. Its output feeds `--d1-counts`.
 *
 * Usage (from the repo root; a relative path resolves against the directory you ran
 * pnpm from):
 *   pnpm --filter @aeci/api ops:pg-load preflight --env staging --export .context/pg-cutover/staging.sql
 *   pnpm --filter @aeci/api ops:pg-load load --env staging --export .context/pg-cutover/staging.sql --apply
 *   pnpm --filter @aeci/api ops:pg-load verify --env staging --export .context/pg-cutover/staging.sql
 *
 * Flags:
 *   --env local|staging|demo|production (or --local)   the tier; picks the env var
 *   --export <file>            the `wrangler d1 export` file. Required
 *   --allow-production         required for any production run, dry or not
 *   --role app|migrator|readonly   default readonly for preflight and verify, migrator for load
 *   --apply                    load only: write. Dry run otherwise
 *   --schema <name>            the target schema. Default public
 *   --d1-counts <file>         verify only: the `wrangler d1 execute --json` output of d1-count-sql
 *   --out <file>               d1-count-sql only: write the SQL there instead of stdout
 *
 * Exit codes: 0 clean; 1 a failure or mismatch; 2 bad arguments.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type pg from 'pg';
import Cursor from 'pg-cursor';
import { from as copyFrom } from 'pg-copy-streams';

import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import {
  loadOrder,
  qualified,
  quoteIdent,
  readTargetCatalog,
  type TargetCatalog,
} from './pg-load/catalog';
import { TableChecksum } from './pg-load/checksum';
import {
  byteOrder,
  convertValue,
  fromPg,
  toCsvField,
  type Converted,
  type TargetColumn,
} from './pg-load/convert';
import {
  iterateRows,
  openExport,
  sourceCount,
  sourceTableNames,
  type SourceDb,
} from './pg-load/source';
import {
  connectPg,
  describePgTarget,
  parsePgScriptArgs,
  redactedErrorMessage,
  resolvePgConnectionString,
  type PgRole,
  type PgScriptArgs,
} from './lib/pg-script';

const APPLICATION_NAME = 'aeci-pg-load';
export const COMMANDS = ['preflight', 'load', 'verify', 'd1-count-sql'] as const;
export type Command = (typeof COMMANDS)[number];

const DEFAULT_ROLE: Record<Command, PgRole> = {
  preflight: 'readonly',
  load: 'migrator',
  verify: 'readonly',
  'd1-count-sql': 'readonly',
};

/** Rows per COPY chunk written to the socket. */
const COPY_CHUNK_ROWS = 2_000;
/** Rows per cursor read on the Postgres side of verify. */
const CURSOR_ROWS = 5_000;
/** Example keys kept per failing (table, column, reason). */
const KEYS_PER_FAILURE = 10;
/** Tables per D1 count statement. D1 caps a table at 100 columns; stay well under. */
const D1_COUNT_CHUNK = 40;

export interface LoadArgs extends PgScriptArgs {
  command: Command;
  exportPath: string;
  schema: string;
  d1CountsPath: string | null;
  outPath: string | null;
}

export type LoadParse = { ok: true; args: LoadArgs } | { ok: false; error: string };

export function parseLoadArgs(argv: readonly string[], cwd: string): LoadParse {
  const idx = argv.findIndex((a) => !a.startsWith('-'));
  const command = idx >= 0 ? argv[idx] : undefined;
  if (!command || !(COMMANDS as readonly string[]).includes(command)) {
    return { ok: false, error: `Give a subcommand first: ${COMMANDS.join(', ')}.` };
  }
  const cmd = command as Command;
  const base = parsePgScriptArgs(
    argv.filter((_, i) => i !== idx),
    { role: DEFAULT_ROLE[cmd], supportsDryRun: cmd === 'load' },
  );
  if (!base.ok) return base;
  let exportPath: string | undefined;
  let schema = 'public';
  let d1CountsPath: string | null = null;
  let outPath: string | null = null;
  const rest = base.args.rest;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const inline = a.startsWith('--') && eq > 0 ? a.slice(eq + 1) : undefined;
    const value = (): string | undefined => inline ?? rest[++i];
    if (flag === '--export') {
      const v = value();
      if (!v) return { ok: false, error: '--export needs a file.' };
      exportPath = resolve(cwd, v);
    } else if (flag === '--schema') {
      const v = value();
      if (!v) return { ok: false, error: '--schema needs a name.' };
      schema = v;
    } else if (flag === '--d1-counts' && cmd === 'verify') {
      const v = value();
      if (!v) return { ok: false, error: '--d1-counts needs a file.' };
      d1CountsPath = resolve(cwd, v);
    } else if (flag === '--out' && cmd === 'd1-count-sql') {
      const v = value();
      if (!v) return { ok: false, error: '--out needs a file.' };
      outPath = resolve(cwd, v);
    } else {
      return { ok: false, error: `Unknown argument "${a}" for ${cmd}.` };
    }
  }
  if (!exportPath) return { ok: false, error: '--export <file> is required.' };
  return {
    ok: true,
    args: { ...base.args, rest: [], command: cmd, exportPath, schema, d1CountsPath, outPath },
  };
}

// ─── Preflight ───────────────────────────────────────────────────────────────────────

export interface ValueFailure {
  table: string;
  column: string;
  reason: string;
  count: number;
  keys: string[];
}

export interface PreflightReport {
  /** Schema-level problems: missing tables or columns, an unloadable FK cycle, bad bytes. */
  problems: string[];
  /** Value-level failures grouped by table, column and reason. */
  failures: ValueFailure[];
  /** Notes that do not fail the run. */
  notes: string[];
  /** Tables both sides hold with matching columns, which load and verify use. */
  tables: string[];
  rowsChecked: number;
}

export function preflight(src: SourceDb, cat: TargetCatalog): PreflightReport {
  const problems: string[] = [];
  const notes: string[] = [];
  for (const p of src.fileUtf8Problems) {
    problems.push(`export file: invalid UTF-8 at line ${p.line}, byte ${p.column}`);
  }
  for (const o of src.otherObjects) notes.push(`export holds ${o}; the loader does not move it`);

  const srcNames = new Set(sourceTableNames(src));
  const tgtNames = new Set([...cat.tables.keys()]);
  for (const t of [...srcNames].sort(byteOrder)) {
    if (!tgtNames.has(t)) problems.push(`table ${t}: in the export, missing on the target`);
  }
  for (const t of [...tgtNames].sort(byteOrder)) {
    if (!srcNames.has(t)) problems.push(`table ${t}: on the target, missing in the export`);
  }

  const tables: string[] = [];
  for (const t of [...srcNames].filter((n) => tgtNames.has(n)).sort(byteOrder)) {
    const srcCols = new Set(src.tables.get(t)!.columns);
    const tgtCols = cat.tables.get(t)!.map((c) => c.name);
    let ok = true;
    for (const c of tgtCols) {
      if (!srcCols.has(c)) {
        problems.push(`column ${t}.${c}: on the target, missing in the export`);
        ok = false;
      }
    }
    const tgtSet = new Set(tgtCols);
    for (const c of srcCols) {
      if (!tgtSet.has(c)) {
        problems.push(`column ${t}.${c}: in the export, missing on the target`);
        ok = false;
      }
    }
    if (ok) tables.push(t);
  }

  const order = loadOrder([...tgtNames], cat.foreignKeys);
  if (!order.ok) {
    problems.push(
      `foreign keys form a cycle that is not DEFERRABLE, or depend on one: ${order.cycle.join(', ')}`,
    );
  }

  const grouped = new Map<string, ValueFailure>();
  let rowsChecked = 0;
  for (const t of tables) {
    const cols = cat.tables.get(t)!;
    for (const row of iterateRows(
      src,
      t,
      cols.map((c) => c.name),
    )) {
      rowsChecked++;
      for (let i = 0; i < cols.length; i++) {
        const r = convertValue(row.values[i]!, cols[i]!);
        if (r.ok) continue;
        const k = `${t}\u0001${cols[i]!.name}\u0001${r.reason}`;
        let f = grouped.get(k);
        if (!f) {
          f = { table: t, column: cols[i]!.name, reason: r.reason, count: 0, keys: [] };
          grouped.set(k, f);
        }
        f.count++;
        if (f.keys.length < KEYS_PER_FAILURE) f.keys.push(row.key);
      }
    }
  }
  const failures = [...grouped.values()].sort(
    (a, b) =>
      byteOrder(a.table, b.table) || byteOrder(a.column, b.column) || byteOrder(a.reason, b.reason),
  );
  return { problems, failures, notes, tables, rowsChecked };
}

export function preflightClean(r: PreflightReport): boolean {
  return r.problems.length === 0 && r.failures.length === 0;
}

function printPreflight(r: PreflightReport, io: Io): void {
  for (const n of r.notes) io.log(`note ${n}`);
  for (const p of r.problems) io.error(`FAIL ${p}`);
  for (const f of r.failures) {
    const more = f.count > f.keys.length ? ` (and ${f.count - f.keys.length} more)` : '';
    io.error(
      `FAIL ${f.table}.${f.column}: ${f.reason}: ${f.count} row(s): ${f.keys.join('; ')}${more}`,
    );
  }
  if (preflightClean(r)) {
    io.log(`Preflight clean: ${r.tables.length} tables, ${r.rowsChecked} rows checked.`);
  } else {
    io.error(
      `Preflight FAILED: ${r.problems.length} schema problem(s), ${r.failures.length} failing value group(s). Fix them in D1 and export again. Nothing is coerced.`,
    );
  }
}

// ─── Load ────────────────────────────────────────────────────────────────────────────

export interface TableTiming {
  table: string;
  rows: number;
  ms: number;
}

function* csvChunks(
  src: SourceDb,
  table: string,
  cols: readonly TargetColumn[],
): Generator<string> {
  let buf: string[] = [];
  for (const row of iterateRows(
    src,
    table,
    cols.map((c) => c.name),
  )) {
    const fields: string[] = [];
    for (let i = 0; i < cols.length; i++) {
      const r = convertValue(row.values[i]!, cols[i]!);
      if (!r.ok) {
        // Preflight ran first, so this means the export changed under us.
        throw new Error(`${table}.${cols[i]!.name} ${row.key}: ${r.reason}`);
      }
      fields.push(toCsvField(r.value));
    }
    buf.push(fields.join(','));
    if (buf.length >= COPY_CHUNK_ROWS) {
      yield `${buf.join('\n')}\n`;
      buf = [];
    }
  }
  if (buf.length) yield `${buf.join('\n')}\n`;
}

/** Truncate, COPY in FK order and reset sequences, in one transaction. */
export async function runLoad(
  client: pg.Client,
  src: SourceDb,
  cat: TargetCatalog,
  io: Pick<Io, 'log' | 'now'>,
): Promise<TableTiming[]> {
  const order = loadOrder([...cat.tables.keys()], cat.foreignKeys);
  if (!order.ok) throw new Error(`Foreign-key cycle: ${order.cycle.join(', ')}`);
  const timings: TableTiming[] = [];
  await client.query('BEGIN');
  try {
    const all = order.order.map((t) => qualified(cat.schema, t)).join(', ');
    if (all) await client.query(`TRUNCATE TABLE ONLY ${all} RESTART IDENTITY`);
    if (order.deferred.length) await client.query('SET CONSTRAINTS ALL DEFERRED');
    for (const t of order.order) {
      const cols = cat.tables.get(t)!;
      const started = io.now();
      const colList = cols.map((c) => quoteIdent(c.name)).join(', ');
      const copy = client.query(
        copyFrom(`COPY ${qualified(cat.schema, t)} (${colList}) FROM STDIN WITH (FORMAT csv)`),
      );
      await pipeline(Readable.from(csvChunks(src, t, cols)), copy);
      const ms = io.now() - started;
      timings.push({ table: t, rows: copy.rowCount, ms });
      io.log(`  ${t}: ${copy.rowCount} rows in ${(ms / 1000).toFixed(2)} s`);
    }
    for (const s of cat.sequences) {
      const max = await client.query<{ m: string | null }>(
        `SELECT max(${quoteIdent(s.column)})::text AS m FROM ${qualified(cat.schema, s.table)}`,
      );
      const m = max.rows[0]?.m ?? null;
      if (m === null)
        await client.query(`SELECT setval($1::regclass, $2::bigint, false)`, [s.sequence, s.start]);
      else await client.query(`SELECT setval($1::regclass, $2::bigint, true)`, [s.sequence, m]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
  return timings;
}

// ─── Verify ──────────────────────────────────────────────────────────────────────────

/** Every `pg` type parser set to identity, so values come back as Postgres prints them. */
const RAW_TYPES = {
  getTypeParser: () => (v: string) => v,
} as unknown as pg.CustomTypesConfig;

export interface TableVerify {
  table: string;
  sourceRows: number;
  targetRows: number;
  sourceChecksum: string;
  targetChecksum: string;
  /** A source value that cannot be converted makes the source checksum meaningless. */
  sourceFailures: number;
}

export function sourceChecksum(
  src: SourceDb,
  table: string,
  cols: readonly TargetColumn[],
): { checksum: TableChecksum; failures: number } {
  const sum = new TableChecksum(cols);
  let failures = 0;
  for (const row of iterateRows(
    src,
    table,
    cols.map((c) => c.name),
  )) {
    const values: Converted[] = [];
    for (let i = 0; i < cols.length; i++) {
      const r = convertValue(row.values[i]!, cols[i]!);
      if (!r.ok) failures++;
      values.push(r.ok ? r.value : null);
    }
    sum.add(values);
  }
  return { checksum: sum, failures };
}

export async function targetChecksum(
  client: pg.Client,
  schema: string,
  table: string,
  cols: readonly TargetColumn[],
): Promise<TableChecksum> {
  const sum = new TableChecksum(cols);
  const colList = cols.map((c) => quoteIdent(c.name)).join(', ');
  const cursor = client.query(
    new Cursor<string[]>(`SELECT ${colList} FROM ${qualified(schema, table)}`, [], {
      rowMode: 'array',
      types: RAW_TYPES,
    }),
  );
  try {
    for (;;) {
      const rows = await cursor.read(CURSOR_ROWS);
      if (rows.length === 0) break;
      for (const r of rows) sum.add(r.map((v, i) => fromPg(v as string | null, cols[i]!)));
    }
  } finally {
    await cursor.close();
  }
  return sum;
}

export interface ConstraintViolation {
  kind: 'foreign key' | 'check';
  table: string;
  name: string;
  rows: number;
}

/** Count the rows that break each FK (MATCH SIMPLE) and CHECK on the target, by query. */
export async function checkConstraints(
  client: pg.Client,
  cat: TargetCatalog,
): Promise<{ checked: number; violations: ConstraintViolation[] }> {
  const violations: ConstraintViolation[] = [];
  let checked = 0;
  for (const fk of cat.foreignKeys) {
    checked++;
    const notNull = fk.columns.map((c) => `c.${quoteIdent(c)} IS NOT NULL`).join(' AND ');
    const join = fk.columns
      .map((c, i) => `p.${quoteIdent(fk.refColumns[i]!)} = c.${quoteIdent(c)}`)
      .join(' AND ');
    const res = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ${qualified(cat.schema, fk.table)} c
        WHERE ${notNull} AND NOT EXISTS (SELECT 1 FROM ${qualified(cat.schema, fk.refTable)} p WHERE ${join})`,
    );
    const n = Number(res.rows[0]!.n);
    if (n > 0) violations.push({ kind: 'foreign key', table: fk.table, name: fk.name, rows: n });
  }
  for (const ck of cat.checks) {
    checked++;
    // A CHECK passes when its expression is true or NULL, so count only the false rows.
    const res = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ${qualified(cat.schema, ck.table)} WHERE NOT (${ck.expression})`,
    );
    const n = Number(res.rows[0]!.n);
    if (n > 0) violations.push({ kind: 'check', table: ck.table, name: ck.name, rows: n });
  }
  return { checked, violations };
}

/**
 * Parse `wrangler d1 execute --json` output of the d1-count-sql statements: an array with
 * one `{ results: [row] }` per statement, each row a table-to-count map.
 */
export function parseD1Counts(text: string): Map<string, number> {
  const start = text.indexOf('[');
  if (start < 0) throw new Error('No JSON array in the D1 counts file.');
  const parsed = JSON.parse(text.slice(start)) as { results?: Record<string, unknown>[] }[];
  const out = new Map<string, number>();
  for (const stmt of parsed) {
    for (const row of stmt.results ?? []) {
      for (const [k, v] of Object.entries(row)) out.set(k, Number(v));
    }
  }
  return out;
}

/** Statements that count every table on D1, one row per statement. */
export function d1CountSql(tables: readonly string[]): string {
  const out: string[] = [];
  for (let i = 0; i < tables.length; i += D1_COUNT_CHUNK) {
    const part = tables
      .slice(i, i + D1_COUNT_CHUNK)
      .map((t) => `(SELECT count(*) FROM ${quoteIdent(t)}) AS ${quoteIdent(t)}`);
    out.push(`SELECT ${part.join(', ')};`);
  }
  return out.join('\n');
}

// ─── Main ────────────────────────────────────────────────────────────────────────────

export interface Io {
  log: (line: string) => void;
  error: (line: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now: () => number;
}

const defaultIo: Io = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  env: process.env,
  // pnpm --filter runs the script in apps/api. INIT_CWD is where the operator typed it.
  cwd: process.env.INIT_CWD || process.cwd(),
  now: () => performance.now(),
};

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  const parsed = parseLoadArgs(argv, io.cwd);
  if (!parsed.ok) {
    io.error(parsed.error);
    return 2;
  }
  const args = parsed.args;
  const t0 = io.now();

  let src: SourceDb;
  try {
    src = openExport(args.exportPath);
  } catch (err) {
    io.error(
      `Cannot load the export ${args.exportPath} into SQLite: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
  try {
    // d1-count-sql may print its SQL to stdout for capture, so its header goes to stderr.
    const header = args.command === 'd1-count-sql' && !args.outPath ? io.error : io.log;
    header(
      `Export: ${args.exportPath} (${(src.bytes / 1e6).toFixed(1)} MB, ${src.tables.size} tables, parsed in ${seconds(io.now() - t0)})`,
    );

    if (args.command === 'd1-count-sql') {
      const sql = d1CountSql(sourceTableNames(src));
      if (args.outPath) {
        writeFileSync(args.outPath, `${sql}\n`);
        io.log(`Wrote ${args.outPath}.`);
      } else io.log(sql);
      return 0;
    }

    let connectionString: string;
    try {
      connectionString = resolvePgConnectionString(args, io.env);
    } catch (err) {
      io.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
    io.log(
      `Target: ${describePgTarget(args)}, schema ${args.schema}${args.dryRun ? ' (dry run)' : ''}`,
    );

    let client: pg.Client;
    try {
      client = await connectPg(args, { env: io.env, applicationName: APPLICATION_NAME });
    } catch (err) {
      io.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
    try {
      const cat = await readTargetCatalog(client, args.schema);
      if (cat.tables.size === 0) {
        io.error(`The target schema ${args.schema} has no tables. Apply the baseline first.`);
        return 1;
      }
      if (args.command === 'preflight') {
        const r = preflight(src, cat);
        printPreflight(r, io);
        io.log(`Total ${seconds(io.now() - t0)}.`);
        return preflightClean(r) ? 0 : 1;
      }
      if (args.command === 'load') return await commandLoad(args, client, src, cat, io, t0);
      return await commandVerify(args, client, src, cat, io, t0);
    } catch (err) {
      io.error(`Failed: ${redactedErrorMessage(err, connectionString)}`);
      return 1;
    } finally {
      await client.end().catch(() => {});
    }
  } finally {
    src.db.close();
  }
}

async function commandLoad(
  args: LoadArgs,
  client: pg.Client,
  src: SourceDb,
  cat: TargetCatalog,
  io: Io,
  t0: number,
): Promise<number> {
  const r = preflight(src, cat);
  printPreflight(r, io);
  if (!preflightClean(r)) {
    io.error('Load refused: preflight failed. The target was not touched.');
    return 1;
  }
  const order = loadOrder([...cat.tables.keys()], cat.foreignKeys);
  if (!order.ok) return 1; // preflight already reported it
  if (args.dryRun) {
    io.log('Plan: truncate every table, then COPY in this order:');
    for (const t of order.order) io.log(`  ${t}: ${sourceCount(src, t)} rows`);
    if (order.deferred.length) io.log(`Deferred constraints for: ${order.deferred.join(', ')}`);
    io.log(`Then reset ${cat.sequences.length} identity or serial sequence(s).`);
    io.log('Dry run. Nothing written. Re-run with --apply to load.');
    return 0;
  }
  io.log(`Loading ${order.order.length} tables in one transaction.`);
  const loadStart = io.now();
  const timings = await runLoad(client, src, cat, io);
  const rows = timings.reduce((n, t) => n + t.rows, 0);
  io.log(
    `Loaded ${rows} rows into ${timings.length} tables in ${seconds(io.now() - loadStart)}. Reset ${cat.sequences.length} sequence(s).`,
  );
  io.log(`Total ${seconds(io.now() - t0)}, export parse and preflight included.`);
  return 0;
}

async function commandVerify(
  args: LoadArgs,
  client: pg.Client,
  src: SourceDb,
  cat: TargetCatalog,
  io: Io,
  t0: number,
): Promise<number> {
  let failed = 0;
  const srcNames = new Set(sourceTableNames(src));
  for (const t of [...srcNames].sort(byteOrder)) {
    if (!cat.tables.has(t)) {
      io.error(`FAIL ${t}: in the export, missing on the target`);
      failed++;
    }
  }
  for (const t of [...cat.tables.keys()].sort(byteOrder)) {
    if (!srcNames.has(t)) {
      io.error(`FAIL ${t}: on the target, missing in the export`);
      failed++;
    }
  }

  for (const t of [...cat.tables.keys()].filter((n) => srcNames.has(n)).sort(byteOrder)) {
    const cols = cat.tables.get(t)!;
    const srcCols = new Set(src.tables.get(t)!.columns);
    const missing = cols.filter((c) => !srcCols.has(c.name)).map((c) => c.name);
    if (missing.length) {
      io.error(`FAIL ${t}: the export lacks column(s) ${missing.join(', ')}`);
      failed++;
      continue;
    }
    const s = sourceChecksum(src, t, cols);
    const p = await targetChecksum(client, args.schema, t, cols);
    const same =
      s.failures === 0 && s.checksum.count === p.count && s.checksum.digest() === p.digest();
    if (same) {
      io.log(`ok   ${t}: ${p.count} rows, checksum ${p.digest()}`);
    } else {
      failed++;
      io.error(
        `FAIL ${t}: export ${s.checksum.count} rows ${s.checksum.digest()}, Postgres ${p.count} rows ${p.digest()}${s.failures ? `, ${s.failures} unconvertible source value(s)` : ''}`,
      );
    }
  }

  const c = await checkConstraints(client, cat);
  for (const v of c.violations) {
    io.error(`FAIL ${v.kind} ${v.name} on ${v.table}: ${v.rows} row(s) break it`);
    failed++;
  }
  if (c.violations.length === 0)
    io.log(`ok   ${c.checked} foreign keys and CHECKs hold on the target`);

  if (args.d1CountsPath) {
    let live: Map<string, number>;
    try {
      live = parseD1Counts(readFileSync(args.d1CountsPath, 'utf8'));
    } catch (err) {
      io.error(
        `Cannot read ${args.d1CountsPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
    let drift = 0;
    for (const t of sourceTableNames(src)) {
      const exported = sourceCount(src, t);
      const now = live.get(t);
      if (now === undefined) {
        io.error(`FAIL ${t}: no live D1 count in ${args.d1CountsPath}`);
        drift++;
      } else if (now !== exported) {
        io.error(`FAIL ${t}: export ${exported} rows, live D1 now ${now}`);
        drift++;
      }
    }
    if (drift === 0)
      io.log(`ok   live D1 row counts equal the export for all ${srcNames.size} tables`);
    failed += drift;
  }

  io.log(`Total ${seconds(io.now() - t0)}.`);
  if (failed) {
    io.error(`VERIFY FAILED: ${failed} problem(s).`);
    return 1;
  }
  io.log('VERIFY CLEAN.');
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
