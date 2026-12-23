/**
 * tier-copy.ts: copy one Postgres tier's app data onto another (AECI-2637, DRAFT for the
 * AECI-2594 move, pending the go ruling AECI-2600). Replaces the `apps/datatool` copy.
 *
 * WHAT IT DOES. A data-only `pg_dump` of the source's `public` schema, then, on the
 * destination, ONE transaction: `TRUNCATE` every `public` table and replay the dump. The
 * schema itself is never copied. Both tiers must carry the same migrations, which the
 * preflight checks, so the destination keeps its own tables, grants and roles. A failure
 * anywhere rolls the whole transaction back, so the destination is either the old copy or
 * the new one, never half of each (the datatool copy could leave it half replaced).
 *
 * THREE RULES THAT NO FLAG CHANGES.
 *   1. Production is never a destination (AECI-1946). Production may be the SOURCE, behind
 *      the shared helper's `--allow-production`.
 *   2. Saved software lists are never copied (AECI-2468, `docs/MY_STACK_SPEC.md` §4 rules 2
 *      and 9). The dump excludes the data of every `public.stack_*` table by pattern, so a
 *      new `stack_*` table is covered with no list to update. Nothing here reads a
 *      `stack_*` row on either tier, not even to count. The destination's `stack_*` tables
 *      are truncated with everything else, so they end empty. Before anything is restored,
 *      the dump's table of contents is checked for a `stack_*` data entry, and the copy
 *      refuses if it finds one.
 *   3. Log tables arrive empty ({@link LOG_TABLES}, AECI-2408). Their data is excluded from
 *      the dump and the destination's rows are truncated. No other table references a log
 *      table, so the empty tables leave every foreign key valid. The same TOC check covers
 *      them, and the replay's last statement aborts the transaction if one is not empty.
 *
 * ROLES. The source connects as `readonly`, the destination as `migrator`, which owns the
 * tables and so may truncate them. Each connection string comes from the shared helper's
 * env var (`AECI_PG_URL_<TIER>_<ROLE>`). It is passed to `pg_dump` and `psql` as libpq
 * environment variables, never on the command line, so it never shows in a process list.
 *
 * The tools are `pg_dump`, `pg_restore` and `psql` from libpq 18 or later. `pg_dump` refuses
 * a server newer than itself, so the GitHub workflow installs the PGDG client.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type pg from 'pg';

import {
  PG_TIERS,
  PgScriptError,
  pgUrlEnvVar,
  redactConnectionString,
  type PgRole,
  type PgTier,
} from './pg-script';

/**
 * Tables whose rows are emptied on the destination and never copied (AECI-2408):
 * traffic, audit and job logs, and the per-URL search console and outbound click pulls
 * (production figures, never pruned). Carried over from the datatool's list.
 * `page_view_product_daily` is NOT here: the home page's Most viewed and trending reads use
 * it, so it is copied. Nor is `promote_jobs`, the promote ledger, which must travel with
 * the rows it describes (AECI-571).
 */
export const LOG_TABLES: readonly string[] = [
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

/** The prefix of every saved-software-list table. Their data is never copied. */
export const STACK_TABLE_PREFIX = 'stack_';

/** Tiers a copy may write. Production is not one of them, and no flag adds it. */
export const COPY_DESTINATIONS = ['local', 'staging', 'demo'] as const satisfies readonly PgTier[];

export const SOURCE_ROLE: PgRole = 'readonly';
export const DEST_ROLE: PgRole = 'migrator';

/** True for a table whose rows the copy never reads or loads. */
export function isStackTable(table: string): boolean {
  return table.startsWith(STACK_TABLE_PREFIX);
}

export interface TierCopyArgs {
  source: PgTier;
  dest: (typeof COPY_DESTINATIONS)[number];
  sourceEnvVar: string;
  destEnvVar: string;
  allowProduction: boolean;
  dryRun: boolean;
}

export type TierCopyParse = { ok: true; args: TierCopyArgs } | { ok: false; error: string };

/** The refusal for a production destination. The datatool's 400 code, kept as the marker. */
export const PRODUCTION_DEST_REFUSED =
  'PRODUCTION_WRITE_REFUSED: production is never a copy destination (AECI-1946). It may be the source.';

/**
 * Parse `--source <tier> --dest <tier> [--apply] [--allow-production]`. A dry run unless
 * `--apply`. Refuses production as the destination whatever else is passed, a source equal
 * to the destination, and a production source without `--allow-production`.
 */
export function parseTierCopyArgs(argv: readonly string[]): TierCopyParse {
  let source: string | undefined;
  let dest: string | undefined;
  let apply = false;
  let allowProduction = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const value = (): string | undefined => (eq > 0 ? a.slice(eq + 1) : argv[++i]);
    if (a === '--') continue;
    else if (flag === '--source') source = value();
    else if (flag === '--dest') dest = value();
    else if (a === '--apply') apply = true;
    else if (a === '--dry-run') apply = false;
    else if (a === '--allow-production') allowProduction = true;
    else return { ok: false, error: `Unknown argument "${a}".` };
  }
  const tiers = PG_TIERS as readonly string[];
  if (!source || !tiers.includes(source)) {
    return { ok: false, error: `Set --source to one of ${PG_TIERS.join(', ')}.` };
  }
  if (dest === 'production') return { ok: false, error: PRODUCTION_DEST_REFUSED };
  if (!dest || !(COPY_DESTINATIONS as readonly string[]).includes(dest)) {
    return { ok: false, error: `Set --dest to one of ${COPY_DESTINATIONS.join(', ')}.` };
  }
  if (source === dest) return { ok: false, error: 'The source and the destination are the same.' };
  if (source === 'production' && !allowProduction) {
    return {
      ok: false,
      error:
        'Refusing to read production without --allow-production. Re-run with it if you mean production.',
    };
  }
  const src = source as PgTier;
  const dst = dest as TierCopyArgs['dest'];
  return {
    ok: true,
    args: {
      source: src,
      dest: dst,
      sourceEnvVar: pgUrlEnvVar(src, SOURCE_ROLE),
      destEnvVar: pgUrlEnvVar(dst, DEST_ROLE),
      allowProduction,
      dryRun: !apply,
    },
  };
}

/**
 * libpq environment variables for a `postgres://` URL, so `pg_dump` and `psql` connect
 * without the string on their command line. Query parameters libpq understands
 * (`sslmode`, `sslrootcert`, ...) map to their `PG*` variables. Any other parameter is
 * refused rather than silently dropped.
 */
export function libpqEnv(connectionString: string): Record<string, string> {
  const url = new URL(connectionString);
  const env: Record<string, string> = {};
  if (url.hostname) env.PGHOST = decodeURIComponent(url.hostname).replace(/^\[|\]$/g, '');
  if (url.port) env.PGPORT = url.port;
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (database) env.PGDATABASE = database;
  const params: Record<string, string> = {
    sslmode: 'PGSSLMODE',
    sslrootcert: 'PGSSLROOTCERT',
    sslcert: 'PGSSLCERT',
    sslkey: 'PGSSLKEY',
    sslnegotiation: 'PGSSLNEGOTIATION',
    options: 'PGOPTIONS',
    application_name: 'PGAPPNAME',
    connect_timeout: 'PGCONNECT_TIMEOUT',
    target_session_attrs: 'PGTARGETSESSIONATTRS',
  };
  for (const [key, value] of url.searchParams) {
    const name = params[key];
    if (!name) {
      throw new PgScriptError(
        `The connection string carries a "${key}" parameter this copy does not pass on. Its value is not shown.`,
      );
    }
    env[name] = value;
  }
  return env;
}

/** `pg_dump` arguments: data only, `public` only, log and `stack_*` data excluded. */
export function pgDumpArgs(file: string): string[] {
  return [
    '--format=custom',
    '--data-only',
    '--schema=public',
    '--no-owner',
    '--no-privileges',
    '--no-password',
    ...LOG_TABLES.map((t) => `--exclude-table-data=public.${t}`),
    `--exclude-table-data=public.${STACK_TABLE_PREFIX}*`,
    `--file=${file}`,
  ];
}

/** One `TABLE DATA` entry in a dump's table of contents. */
export interface TocDataEntry {
  schema: string;
  table: string;
}

const TOC_DATA_LINE = /^\d+;\s+\d+\s+\d+\s+TABLE DATA\s+(\S+)\s+(\S+)(?:\s|$)/;

/**
 * The `TABLE DATA` entries of `pg_restore --list` output. A line reads
 * `4321; 0 16390 TABLE DATA public products postgres`; with `--no-owner` the owner may be
 * `-`. Comment lines start with `;`.
 */
export function parseTocDataEntries(listing: string): TocDataEntry[] {
  const out: TocDataEntry[] = [];
  for (const line of listing.split('\n')) {
    if (line.startsWith(';')) continue;
    const m = line.match(TOC_DATA_LINE);
    if (m) out.push({ schema: m[1]!, table: m[2]! });
  }
  return out;
}

/**
 * Refuse a dump that carries data the copy must never load: a `stack_*` table or a log
 * table. The exclusions should already have kept them out. This is the second gate, read
 * off the dump itself before a single row reaches the destination.
 */
export function assertTocExcludes(entries: readonly TocDataEntry[]): void {
  const stack = entries.filter((e) => isStackTable(e.table));
  if (stack.length > 0) {
    throw new PgScriptError(
      `Refusing to restore: the dump carries data for ${stack.length} stack_* table(s) (${stack
        .map((e) => e.table)
        .join(', ')}). Saved software lists are never copied (MY_STACK_SPEC.md §4 rule 2).`,
    );
  }
  const logs = entries.filter((e) => LOG_TABLES.includes(e.table));
  if (logs.length > 0) {
    throw new PgScriptError(
      `Refusing to restore: the dump carries data for log table(s) ${logs
        .map((e) => e.table)
        .join(', ')}. Log tables arrive empty.`,
    );
  }
}

/** One quoted identifier. Table names come from the catalog, never from input. */
function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** The SQL run before the replay, inside the same transaction: empty every table. */
export function truncateSql(tables: readonly string[]): string {
  if (tables.length === 0) throw new PgScriptError('The destination has no public tables.');
  const list = [...tables]
    .sort()
    .map((t) => `public.${ident(t)}`)
    .join(',\n  ');
  return [
    '-- AECI-2637 tier copy: empty every public table, then the replay below loads the dump.',
    "SET LOCAL lock_timeout = '30s';",
    `TRUNCATE TABLE\n  ${list}\nRESTART IDENTITY;`,
    '',
  ].join('\n');
}

/**
 * The SQL run after the replay, inside the same transaction: every log table must be
 * empty, or the transaction aborts. `stack_*` tables are not read (rule 2 above).
 */
export function logTablesEmptySql(present: readonly string[]): string {
  const logs = LOG_TABLES.filter((t) => present.includes(t));
  if (logs.length === 0) return '-- No log tables on this schema.\n';
  const checks = logs
    .map(
      (t) =>
        `  IF EXISTS (SELECT 1 FROM public.${ident(t)}) THEN RAISE EXCEPTION 'tier copy: log table ${t} is not empty'; END IF;`,
    )
    .join('\n');
  return `DO $tier_copy$\nBEGIN\n${checks}\nEND\n$tier_copy$;\n`;
}

// ─── Catalog reads (no table rows) ─────────────────────────────────────────────

export interface SchemaState {
  /** `public` base tables, sorted. */
  tables: string[];
  /** Rows in the migration ledger, and the newest entry's timestamp. */
  migrations: { count: number; last: string | null };
  /** `server_version_num`, for the tool version check. */
  serverVersionNum: number;
}

/** The drizzle migrator's ledger (`scripts/pg-migrate.ts`). */
const LEDGER = '"drizzle"."__drizzle_migrations"';

/** Read the tables, the migration ledger and the server version. Reads no table rows. */
export async function readSchemaState(client: pg.Client): Promise<SchemaState> {
  const tables = await client.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
  );
  const reg = await client.query<{ t: string | null }>(`SELECT to_regclass($1) AS t`, [LEDGER]);
  let migrations: SchemaState['migrations'] = { count: 0, last: null };
  if (reg.rows[0]?.t) {
    const r = await client.query<{ n: string; last: string | null }>(
      `SELECT count(*)::text AS n, max(created_at)::text AS last FROM ${LEDGER}`,
    );
    migrations = { count: Number(r.rows[0]?.n ?? 0), last: r.rows[0]?.last ?? null };
  }
  const v = await client.query<{ v: string }>(`SELECT current_setting('server_version_num') AS v`);
  return {
    tables: tables.rows.map((r) => r.name),
    migrations,
    serverVersionNum: Number(v.rows[0]?.v ?? 0),
  };
}

/** Every reason the two tiers cannot be copied between. Empty means go. */
export function preflightProblems(source: SchemaState, dest: SchemaState): string[] {
  const problems: string[] = [];
  if (
    source.migrations.count !== dest.migrations.count ||
    source.migrations.last !== dest.migrations.last
  ) {
    problems.push(
      `The migration ledgers differ: source ${source.migrations.count} (newest ${source.migrations.last ?? 'none'}), destination ${dest.migrations.count} (newest ${dest.migrations.last ?? 'none'}). Migrate the one behind first.`,
    );
  }
  const destSet = new Set(dest.tables);
  const sourceSet = new Set(source.tables);
  const onlySource = source.tables.filter((t) => !destSet.has(t));
  const onlyDest = dest.tables.filter((t) => !sourceSet.has(t));
  if (onlySource.length) problems.push(`Tables only on the source: ${onlySource.join(', ')}.`);
  if (onlyDest.length) problems.push(`Tables only on the destination: ${onlyDest.join(', ')}.`);
  if (source.tables.length === 0) problems.push('The source has no public tables.');
  return problems;
}

/**
 * Exact row counts of the copied tables: every table except log and `stack_*` tables.
 * Reads no `stack_*` table.
 */
export async function copiedRowCounts(
  client: pg.Client,
  tables: readonly string[],
): Promise<Map<string, number>> {
  const copied = tables.filter((t) => !isStackTable(t) && !LOG_TABLES.includes(t));
  const out = new Map<string, number>();
  for (const t of copied) {
    const r = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.${ident(t)}`,
    );
    out.set(t, Number(r.rows[0]?.n ?? 0));
  }
  return out;
}

// ─── Running the tools ─────────────────────────────────────────────────────────

export interface ToolResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a libpq tool with no shell and a scrubbed environment: argv is passed as a list,
 * and the output never holds the connection string.
 */
export function runTool(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  secrets: readonly string[],
): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      // PATH and HOME only from this process, plus the libpq variables. A stray PG* in the
      // caller's shell must not redirect the tool.
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout += d));
    child.stderr.on('data', (d: string) => (stderr += d));
    const scrub = (s: string) => secrets.reduce((acc, x) => redactConnectionString(acc, x), s);
    child.on('error', (err) =>
      resolve({ code: 127, stdout: '', stderr: scrub(`${command}: ${err.message}`) }),
    );
    child.on('close', (code) =>
      resolve({ code: code ?? 1, stdout: scrub(stdout), stderr: scrub(stderr) }),
    );
  });
}

/** The major version a libpq tool reports (`pg_dump (PostgreSQL) 18.4`). */
export function toolMajor(versionOutput: string): number | null {
  const m = versionOutput.match(/\(PostgreSQL\)\s+(\d+)/);
  return m ? Number(m[1]) : null;
}

export interface CopyIo {
  log: (line: string) => void;
  /** Where the dump and the SQL files go. Deleted when the copy ends. */
  makeWorkDir?: () => string;
}

export interface CopyConnections {
  source: { client: pg.Client; connectionString: string };
  dest: { client: pg.Client; connectionString: string };
}

export interface CopyReport {
  dryRun: boolean;
  /** Tables copied, with the source's exact row count read before the dump. */
  copied: { table: string; sourceRows: number; destRows?: number }[];
  /** Log tables: truncated on the destination, never copied. */
  logTables: string[];
  /** `stack_*` tables: truncated on the destination, never read or copied. */
  stackTables: string[];
  /** Copied tables whose destination count differs from the pre-dump source count. */
  moved: string[];
}

/**
 * Run the copy over two open clients. A dry run reads the two catalogs and the source
 * counts and stops. `--apply` dumps, checks the dump, and replays it in one transaction.
 */
export async function runTierCopy(
  args: TierCopyArgs,
  conns: CopyConnections,
  io: CopyIo,
): Promise<CopyReport> {
  // A last check on the parsed args, so a caller that built them by hand cannot aim a
  // copy at production either.
  if ((args.dest as string) === 'production') throw new PgScriptError(PRODUCTION_DEST_REFUSED);
  const secrets = [conns.source.connectionString, conns.dest.connectionString];
  const source = await readSchemaState(conns.source.client);
  const dest = await readSchemaState(conns.dest.client);
  const problems = preflightProblems(source, dest);
  if (problems.length) {
    throw new PgScriptError(
      `Preflight failed, nothing was written:\n  - ${problems.join('\n  - ')}`,
    );
  }
  const logTables = LOG_TABLES.filter((t) => source.tables.includes(t));
  const stackTables = source.tables.filter(isStackTable);
  const counts = await copiedRowCounts(conns.source.client, source.tables);
  const report: CopyReport = {
    dryRun: args.dryRun,
    copied: [...counts].map(([table, sourceRows]) => ({ table, sourceRows })),
    logTables,
    stackTables,
    moved: [],
  };
  io.log(
    `Preflight passed: ${source.tables.length} tables, ${source.migrations.count} migration(s) on both tiers.`,
  );
  io.log(`Copies ${counts.size} tables, ${[...counts.values()].reduce((a, b) => a + b, 0)} rows.`);
  io.log(`Log tables, emptied on ${args.dest} and not copied: ${logTables.join(', ') || 'none'}.`);
  io.log(
    `Saved software lists, emptied on ${args.dest} and never read: ${stackTables.join(', ') || 'none'}.`,
  );
  if (args.dryRun) return report;

  const version = await runTool('pg_dump', ['--version'], {}, secrets);
  const major = toolMajor(version.stdout);
  const serverMajor = Math.floor(source.serverVersionNum / 10000);
  if (major === null) throw new PgScriptError(`pg_dump is not on PATH: ${version.stderr.trim()}`);
  if (major < serverMajor) {
    throw new PgScriptError(
      `pg_dump ${major} cannot dump a Postgres ${serverMajor} server. Install libpq ${serverMajor} or later.`,
    );
  }

  const work = io.makeWorkDir?.() ?? mkdtempSync(join(tmpdir(), 'aeci-tier-copy-'));
  try {
    const dumpFile = join(work, 'copy.dump');
    const dump = await runTool(
      'pg_dump',
      pgDumpArgs(dumpFile),
      libpqEnv(conns.source.connectionString),
      secrets,
    );
    if (dump.code !== 0) throw new PgScriptError(`pg_dump failed: ${dump.stderr.trim()}`);
    // pg_dump warns about circular foreign keys on `vendor_requests`. The cycle is a
    // self-reference, which a data-only replay loads safely: each table is one COPY, and
    // Postgres checks a non-deferrable key at the end of the statement. The spec copies a
    // forward self-reference to prove it. A cycle across two tables would not be safe.
    if (dump.stderr.trim()) io.log(`pg_dump: ${dump.stderr.trim()}`);

    const list = await runTool('pg_restore', ['--list', dumpFile], {}, secrets);
    if (list.code !== 0) throw new PgScriptError(`pg_restore --list failed: ${list.stderr.trim()}`);
    assertTocExcludes(parseTocDataEntries(list.stdout));

    const dataFile = join(work, 'data.sql');
    const render = await runTool('pg_restore', [`--file=${dataFile}`, dumpFile], {}, secrets);
    if (render.code !== 0) throw new PgScriptError(`pg_restore failed: ${render.stderr.trim()}`);

    const preFile = join(work, 'truncate.sql');
    const postFile = join(work, 'verify.sql');
    writeFileSync(preFile, truncateSql(dest.tables));
    writeFileSync(postFile, logTablesEmptySql(dest.tables));

    io.log(`Replacing ${args.dest} in one transaction.`);
    const replay = await runTool(
      'psql',
      [
        '--no-psqlrc',
        '--quiet',
        '--no-password',
        '--single-transaction',
        '--set=ON_ERROR_STOP=1',
        `--file=${preFile}`,
        `--file=${dataFile}`,
        `--file=${postFile}`,
      ],
      libpqEnv(conns.dest.connectionString),
      secrets,
    );
    if (replay.code !== 0) {
      throw new PgScriptError(
        `The replay failed and was rolled back, so ${args.dest} is unchanged: ${replay.stderr.trim()}`,
      );
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const after = await copiedRowCounts(conns.dest.client, dest.tables);
  for (const row of report.copied) {
    row.destRows = after.get(row.table);
    if (row.destRows !== row.sourceRows) report.moved.push(row.table);
  }
  io.log(`Copied ${report.copied.length} tables onto ${args.dest}.`);
  if (report.moved.length) {
    // The dump is one snapshot, taken after the counts above. A live source can gain rows
    // in between, so a difference is reported, not treated as a failure.
    io.log(
      `Row counts differ from the pre-dump source count on: ${report.moved.join(', ')}. The source changed between the count and the dump, or the copy is wrong. Compare by hand.`,
    );
  }
  return report;
}

/** Where each connection string comes from, without its value. */
export function describeTierCopy(args: TierCopyArgs): string {
  return `${args.source} (role ${SOURCE_ROLE}, ${args.sourceEnvVar}) onto ${args.dest} (role ${DEST_ROLE}, ${args.destEnvVar})`;
}
