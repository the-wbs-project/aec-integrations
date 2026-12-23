/**
 * seed-local.ts: apply the local seed files to this workspace's Postgres database
 * (AECI-2630; was `seed-local.mjs` on D1, AECI-2409).
 *
 * `db:seed:local` runs this, then the two grant scripts. The file list and its order are in
 * `scripts/lib/local-seeds.mjs`. All files run in ONE transaction, so a failing statement
 * rolls back the whole seed, and the command exits non-zero, which stops the boot.
 *
 * Every seed file is idempotent: a second run inserts nothing new and rewrites nothing that
 * already matches. Rows whose timestamps are relative to now (a license that ends in 20
 * days) move forward to the time of the run, as they did on D1.
 *
 * `--file=seed/<name>.sql` (repeatable) applies only those files. Each
 * `db:seed:<name>:local` script uses it to reseed one fixture by hand.
 *
 * The connection: `AECI_PG_URL_LOCAL_MIGRATOR` when it is set (CI), else this workspace's
 * database on the shared local server, started and created on demand
 * (`scripts/lib/local-pg.ts`).
 *
 * Usage (from apps/api):
 *   pnpm db:seed:local                               all files, then the grants
 *   tsx scripts/seed-local.ts --file=seed/catalog.sql
 */
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { applyLocalPgEnv } from './lib/local-pg';
import { LOCAL_SEED_FILES, buildSeedSql } from './lib/local-seeds.mjs';
import { connectPg, pgUrlEnvVar } from './lib/pg-script';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEED_DIR = join(PACKAGE_ROOT, 'seed');

/** The seed files `argv` names with `--file=`, as names inside `seed/`. Empty means all. */
export function parseSeedFiles(argv: readonly string[], cwd = process.cwd()): string[] {
  const files: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') continue;
    const value = a.startsWith('--file=')
      ? a.slice('--file='.length)
      : a === '--file'
        ? argv[++i]
        : null;
    if (value === null || value === undefined) throw new Error(`Unknown argument "${a}".`);
    const rel = relative(SEED_DIR, resolve(cwd, value));
    if (rel.startsWith('..') || rel.includes('/'))
      throw new Error(`${value} is not a file in seed/.`);
    files.push(rel);
  }
  return files;
}

/** "seed/<file>: " for the file holding a Postgres error's position, else "". */
export function failedFile(sql: string, err: unknown): string {
  const position = Number((err as { position?: string }).position);
  if (!Number.isInteger(position) || position < 1) return '';
  const before = sql.slice(0, position);
  const markers = [...before.matchAll(/^-- >>> (seed\/\S+)$/gm)];
  const line = before.split('\n').length;
  return markers.length ? `${markers.at(-1)![1]} (joined line ${line}): ` : '';
}

export async function main(argv: string[]): Promise<number> {
  let files: string[];
  try {
    const named = parseSeedFiles(argv);
    files = named.length ? named : LOCAL_SEED_FILES;
  } catch (err) {
    console.error(`[seed-local] ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const local = await applyLocalPgEnv({ log: (l) => console.log(l) });
  const sql = buildSeedSql(SEED_DIR, files);
  const client = await connectPg(
    { tier: 'local', role: 'migrator', envVar: pgUrlEnvVar('local', 'migrator') },
    { applicationName: 'aeci-seed-local' },
  );
  try {
    console.log(
      `[seed-local] applying ${files.length} seed file(s) to ${local.database} in one transaction`,
    );
    await client.query('BEGIN');
    try {
      // No parameters, so `pg` uses the simple protocol, which runs many statements at once.
      await client.query(sql);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw new Error(
        `${failedFile(sql, err)}${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  } finally {
    await client.end().catch(() => {});
  }
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(`[seed-local] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
