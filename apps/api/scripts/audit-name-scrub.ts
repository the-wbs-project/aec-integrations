/**
 * audit-name-scrub.ts: clear the names of deleted accounts from the audit record
 * (AECI-2396, `AUTH_AND_RLS.md` "Erasure"). The Postgres port (AECI-2636) of
 * `scripts/ops/2026-12-audit-name-scrub/`, whose SQL is D1 history now.
 *
 * Since AECI-2396 the erasure clears these values itself (`auditNameErasure` in
 * `src/routes/account.ts`). This script does the same for accounts deleted before. The
 * keys must match `AUDIT_NAME_KEYS` in that file (`audit-name-scrub.spec.ts` pins them).
 *
 *   - "Deleted" means no `profiles` row has the id. A live account is never touched.
 *   - Every row is kept. Only a value that holds text is set to JSON `null`.
 *   - Only a JSON object is changed. A hand-written scalar or array is skipped, never an
 *     error. (`jsonb` holds no malformed JSON, so the D1 `json_valid` guard is this.)
 *   - Safe to run twice. The marker row needs at least one row to clear, and each UPDATE
 *     matches only rows that still hold a name.
 *   - No rollback, by design. Nothing holds a copy of a cleared name. The only way back is
 *     a point-in-time restore, and only to recover from a broken scrub. Run `--apply`
 *     again straight after any restore.
 *
 * Connects as the `app` role, from `AECI_PG_URL_<TIER>_APP`. A production run needs
 * `--allow-production`, a dry run too. The dry run prints the count and writes nothing.
 * `--apply` runs the marker insert and both UPDATEs in one transaction, then counts again.
 *
 * USAGE (from apps/api):
 *   pnpm --filter @aeci/api ops:audit-name-scrub -- --env staging
 *   pnpm --filter @aeci/api ops:audit-name-scrub -- --env production --apply --allow-production
 */

import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';
import {
  describePgTarget,
  parsePgScriptArgs,
  pgChanges,
  pgRows,
  pgTransaction,
  PgScriptError,
} from './lib/pg-script';

/** The JSON keys the scrub clears. The same values as `AUDIT_NAME_KEYS`, without `$.`. */
export const SCRUB_KEYS = {
  profileStates: 'display_name',
  profileMetadata: 'seatName',
  grantStates: 'seat_display_name',
} as const;

const { profileStates, profileMetadata, grantStates } = SCRUB_KEYS;

/** `column` is a JSON object, so a key can be set in it. */
const isObject = (column: string) => `jsonb_typeof(${column}) = 'object'`;
/** `column` holds a text value at `key`. False for a scalar, an array or NULL. */
const holdsText = (column: string, key: string) => `jsonb_typeof(${column} -> '${key}') = 'string'`;
/** `column` with `key` set to JSON null, where it exists. Other values pass unchanged. */
const cleared = (column: string, key: string) =>
  `CASE WHEN ${isObject(column)} THEN jsonb_set(${column}, '{${key}}', 'null'::jsonb, false) ELSE ${column} END`;
/** `metadata`, or an empty object, with `names_cleared` set. */
const marked = `jsonb_set(coalesce(metadata, '{}'::jsonb), '{names_cleared}', '"AECI-2396"'::jsonb, true)`;
const markedIfObject = (inner: string) =>
  `CASE WHEN ${isObject(`coalesce(metadata, '{}'::jsonb)`)} THEN ${inner} ELSE metadata END`;

/** Rows about a deleted profile that still hold its name. Alias `a`. */
const PROFILE_ROWS = `a.entity_type = 'profile' AND a.entity_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = a.entity_id)
  AND (${holdsText('a.before_state', profileStates)} OR ${holdsText('a.after_state', profileStates)}
    OR ${holdsText('a.metadata', profileMetadata)})`;

/** Claim grants whose seat is a deleted profile and that still hold its name. Alias `a`. */
const GRANT_ROWS = `a.action = 'vendor_claim.granted' AND (a.metadata ->> 'seat_user_id') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.id = (a.metadata ->> 'seat_user_id'))
  AND (${holdsText('a.before_state', grantStates)} OR ${holdsText('a.after_state', grantStates)})`;

/** Read-only. Audit rows that still hold the name of an account that no longer exists. */
export const COUNT_SQL = `SELECT count(*)::integer AS rows_with_names FROM audit_log a
WHERE (${PROFILE_ROWS}) OR (${GRANT_ROWS})`;

/** The three writes, in order. Run them in one transaction. */
export const APPLY_STATEMENTS: readonly string[] = [
  // 1. One system audit row recording the scrub and how many rows it changes.
  `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, metadata, created_at)
SELECT gen_random_uuid()::text, 'system', 'audit_log.names_scrubbed', 'audit_log', NULL,
  jsonb_build_object('source', 'ops', 'issue', 'AECI-2396',
    'script', 'apps/api/scripts/audit-name-scrub.ts', 'rows', n.c),
  to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM (${COUNT_SQL.replace('AS rows_with_names', 'AS c')}) AS n
WHERE n.c > 0`,
  // 2. Rows about a deleted profile: display_name in either state, seatName in metadata.
  `UPDATE audit_log AS a SET
  before_state = ${cleared('a.before_state', profileStates)},
  after_state = ${cleared('a.after_state', profileStates)},
  metadata = ${markedIfObject(`jsonb_set(${marked}, '{${profileMetadata}}', 'null'::jsonb, false)`)}
WHERE ${PROFILE_ROWS}`,
  // 3. Claim grants whose seat is a deleted profile: seat_display_name in either state.
  `UPDATE audit_log AS a SET
  before_state = ${cleared('a.before_state', grantStates)},
  after_state = ${cleared('a.after_state', grantStates)},
  metadata = ${markedIfObject(marked)}
WHERE ${GRANT_ROWS}`,
];

export interface ScrubIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connection the caller owns (a spec's test database). Not ended here. */
  sdb?: ScriptDb;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

function usage(log: (line: string) => void): void {
  log(`
ops:audit-name-scrub: clear the names of deleted accounts from the audit record (AECI-2396)

  --env <local|staging|demo|production>   the tier, or --local
  --apply                                 write. Dry run otherwise
  --allow-production                      required for any production run, a dry run too

Connects as the app role, from AECI_PG_URL_<TIER>_APP.
`);
}

async function countRows(sdb: ScriptDb): Promise<number> {
  const [row] = await pgRows<{ rows_with_names: number }>(sdb.client, COUNT_SQL);
  return Number(row?.rows_with_names ?? 0);
}

export async function main(argv: string[], io: ScrubIo = {}): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line));
  const error = io.error ?? ((line: string) => console.error(line));
  if (argv.includes('--help') || argv.includes('-h')) {
    usage(log);
    return 0;
  }
  const parsed = parsePgScriptArgs(argv, { role: 'app', supportsDryRun: true });
  if (!parsed.ok) {
    error(parsed.error);
    usage(log);
    return 1;
  }
  const args = parsed.args;
  if (args.rest.length > 0) {
    error(`Unknown argument: ${args.rest[0]}`);
    usage(log);
    return 1;
  }
  log('── audit-name-scrub (AECI-2396) ───────────────────────────');
  log(`Mode: ${args.dryRun ? 'DRY RUN' : 'APPLY'}`);
  log(`DB:   ${describePgTarget(args)}`);

  let sdb: ScriptDb;
  try {
    sdb =
      io.sdb ?? (await openScriptDb(args, { env: io.env, applicationName: 'audit-name-scrub' }));
  } catch (err) {
    if (err instanceof PgScriptError) {
      error(err.message);
      return 1;
    }
    throw err;
  }
  try {
    const before = await countRows(sdb);
    log(`Rows that hold a deleted account's name: ${before}`);
    if (args.dryRun) {
      log('Dry run. Nothing written. Re-run with --apply to write.');
      return 0;
    }
    const changed = await pgTransaction(sdb.client, async () => {
      const counts: number[] = [];
      for (const statement of APPLY_STATEMENTS) counts.push(await pgChanges(sdb.client, statement));
      return counts;
    });
    log(`Marker rows written: ${changed[0]}`);
    log(`Profile rows cleared: ${changed[1]}`);
    log(`Claim-grant rows cleared: ${changed[2]}`);
    const after = await countRows(sdb);
    log(`Rows that hold a deleted account's name, after: ${after}`);
    if (after !== 0) {
      error('The count is not 0 after the scrub. Do not re-run blind: read the rows first.');
      return 1;
    }
    return 0;
  } finally {
    if (!io.sdb) await sdb.end();
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
