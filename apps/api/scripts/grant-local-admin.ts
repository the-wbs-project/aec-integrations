/**
 * Grant `role='admin'` in this workspace's LOCAL Postgres database to your own Supabase user
 * (AECI-765; ported from `grant-local-admin.mjs` on D1 by AECI-2630).
 *
 * Why this exists: `/admin/*` authorizes server-side against a `profiles` row whose `id`
 * equals the Supabase `auth.users.id` (`requireAdmin()` in `src/lib/authz.ts` re-reads
 * `profiles.role` on every request), and a 401/403 is deliberately rendered as a 404.
 * `seed/auth-fixtures.sql` seeds the shared e2e personas, whose ids will never match a real
 * login, so signing in as yourself still yields 404 until a row exists for YOUR id.
 *
 * The id comes from `LOCAL_ADMIN_USER_ID` in `apps/api/.dev.vars`, which Conductor copies
 * into every new workspace (`file_include_globs`), so the grant follows you. Runs as the
 * last step of `db:seed:local`.
 *
 * Contract: it ALWAYS exits 0. An unset or malformed id, or a database failure, prints a
 * line and moves on. `pnpm dev` and `dev:agent` run `db:seed:local` before booting, so a
 * non-zero exit here would take the dev server down over a local-convenience grant.
 *
 * Usage:
 *   pnpm --filter @aeci/api db:grant-admin:local                        reads .dev.vars
 *   pnpm --filter @aeci/api exec tsx scripts/grant-local-admin.ts <id>  explicit override
 *
 * Finding your id: sign in at the local SSR origin, then read it back with
 * `pnpm --filter @aeci/api db:psql:local -c "SELECT id, display_name, role FROM profiles"`.
 * The magic-link callback's non-fatal `POST /api/auth/profile/ensure` creates the row as
 * `role='reviewer'`. This script promotes it. One id works in every workspace and every
 * environment (single shared auth project, ADR 0017).
 *
 * See docs/environments.md, "Local dev: Supabase auth (Phase 5)".
 */
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { readDevVar, UUID_RE } from './lib/local-dev-vars.mjs';
import { applyLocalPgEnv } from './lib/local-pg';
import { connectPg, pgUrlEnvVar } from './lib/pg-script';

const TAG = '[grant-local-admin]';
const VAR_NAME = 'LOCAL_ADMIN_USER_ID';

/** The stored timestamp format, as the app writes it (`Date#toISOString()`). */
export const NOW_ISO = `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// `created_at` and `updated_at` are `text NOT NULL` with no SQL default: Drizzle fills them
// at insert time, so a raw INSERT supplies them. Idempotent: a re-run changes nothing when
// the row is already an admin.
export const GRANT_ADMIN_SQL =
  `INSERT INTO "profiles" ("id", "display_name", "role", "created_at", "updated_at") ` +
  `VALUES ($1, 'Local Admin (LOCAL_ADMIN_USER_ID)', 'admin', ${NOW_ISO}, ${NOW_ISO}) ` +
  `ON CONFLICT ("id") DO UPDATE SET "role" = 'admin', "updated_at" = ${NOW_ISO} ` +
  `WHERE "profiles"."role" IS DISTINCT FROM 'admin'`;

export async function main(argv: string[]): Promise<void> {
  const userId = (argv[0] ?? process.env[VAR_NAME] ?? readDevVar(VAR_NAME)).trim();
  if (!userId) {
    console.log(
      `${TAG} ${VAR_NAME} is unset. Skipping. Set it in apps/api/.dev.vars to make /admin/* ` +
        'reachable locally (docs/environments.md, "Local dev: Supabase auth").',
    );
    return;
  }
  if (!UUID_RE.test(userId)) {
    console.error(
      `${TAG} ERROR: ${VAR_NAME} is not a UUID: ${JSON.stringify(userId)}. Expected a ` +
        'Supabase auth.users id (the JWT `sub`). Leaving the local database untouched.',
    );
    return;
  }
  try {
    await applyLocalPgEnv();
    const client = await connectPg(
      { tier: 'local', role: 'migrator', envVar: pgUrlEnvVar('local', 'migrator') },
      { applicationName: 'aeci-grant-local-admin' },
    );
    try {
      await client.query(GRANT_ADMIN_SQL, [userId]);
    } finally {
      await client.end().catch(() => {});
    }
  } catch (error) {
    // Warn, don't throw (see the contract above). The commonest cause is an unmigrated
    // database, which the migrate step ahead of this one in `db:setup:local` fixes.
    console.error(`${TAG} ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  console.log(`${TAG} ${userId} is role='admin' in the local database.`);
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2).filter((a) => a !== '--'))
    .catch((err: unknown) => console.error(`${TAG} ERROR: ${String(err)}`))
    .finally(() => process.exit(0));
}
