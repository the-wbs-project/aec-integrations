/**
 * Seat your own second Supabase account as a vendor admin in this workspace's LOCAL
 * Postgres database, so the vendor portal is reachable while developing it (ported from
 * `grant-local-vendor.mjs` on D1 by AECI-2630).
 *
 * Why a second account: `requireVendor()` (`src/lib/authz.ts`) rejects site admins, so the
 * id in `LOCAL_ADMIN_USER_ID` can never open `/vendor`. The seeded
 * `vendor@thewbsproject.com` persona works for e2e but needs its password. This grants
 * whichever account you sign in with locally.
 *
 * Reads from `apps/api/.dev.vars` (Conductor copies it into every workspace):
 *   LOCAL_VENDOR_USER_ID  your Supabase `auth.users.id` (the JWT `sub`)
 *   LOCAL_VENDOR_SLUG     the vendor to seat it on. Default `autodesk`, the seeded verified
 *                         vendor with the most products
 *
 * The row gets `role='vendor_admin'`, that vendor's id, and `seat_owner = true` so the
 * Seats page's invite controls render. If the id is the same as `LOCAL_ADMIN_USER_ID` the
 * script refuses: it would demote your admin row.
 *
 * Contract: it ALWAYS exits 0, like `grant-local-admin.ts`. It runs as the last step of
 * `db:seed:local`, which `pnpm dev` and `dev:agent` run before booting, so a failure here
 * must not take the dev server down.
 *
 * Usage:
 *   pnpm --filter @aeci/api db:grant-vendor:local                                 reads .dev.vars
 *   pnpm --filter @aeci/api exec tsx scripts/grant-local-vendor.ts <id> [slug]    explicit override
 *
 * See docs/environments.md, "Local dev: Supabase auth (Phase 5)".
 */
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { NOW_ISO } from './grant-local-admin';
import { readDevVar, UUID_RE } from './lib/local-dev-vars.mjs';
import { applyLocalPgEnv } from './lib/local-pg';
import { connectPg, pgUrlEnvVar } from './lib/pg-script';

const TAG = '[grant-local-vendor]';
const read = (name: string): string => (process.env[name] ?? readDevVar(name)).trim();

// `created_at` and `updated_at` have no SQL default (Drizzle fills them), so a raw INSERT
// supplies them. Idempotent: a re-run changes nothing when the seat already matches.
export const GRANT_VENDOR_SQL =
  `INSERT INTO "profiles" ("id", "display_name", "role", "vendor_id", "seat_owner", "created_at", "updated_at") ` +
  `VALUES ($1, 'Local Vendor (LOCAL_VENDOR_USER_ID)', 'vendor_admin', $2, true, ${NOW_ISO}, ${NOW_ISO}) ` +
  `ON CONFLICT ("id") DO UPDATE SET "role" = 'vendor_admin', "vendor_id" = excluded."vendor_id", ` +
  `"seat_owner" = true, "updated_at" = ${NOW_ISO} ` +
  `WHERE ("profiles"."role", "profiles"."vendor_id", "profiles"."seat_owner") ` +
  `IS DISTINCT FROM ('vendor_admin', excluded."vendor_id", true)`;

// AECI-1415: the seat makes the vendor owned (ADR 0042), as the claim grant does.
export const MARK_OWNED_SQL = `UPDATE "vendors" SET "owned_at" = ${NOW_ISO} WHERE "id" = $1 AND "owned_at" IS NULL`;

export async function main(argv: string[]): Promise<void> {
  const userId = (argv[0] ?? read('LOCAL_VENDOR_USER_ID')).trim();
  const slug = (argv[1] ?? read('LOCAL_VENDOR_SLUG')).trim() || 'autodesk';

  if (!userId) {
    console.log(`${TAG} LOCAL_VENDOR_USER_ID is unset. Skipping.`);
    return;
  }
  if (!UUID_RE.test(userId)) {
    console.error(`${TAG} ERROR: LOCAL_VENDOR_USER_ID is not a UUID: ${JSON.stringify(userId)}.`);
    return;
  }
  if (!/^[a-z0-9-]+$/.test(slug)) {
    console.error(`${TAG} ERROR: LOCAL_VENDOR_SLUG is not a slug: ${JSON.stringify(slug)}.`);
    return;
  }
  if (userId.toLowerCase() === read('LOCAL_ADMIN_USER_ID').toLowerCase()) {
    console.error(
      `${TAG} ERROR: LOCAL_VENDOR_USER_ID equals LOCAL_ADMIN_USER_ID. A site admin cannot ` +
        'hold a vendor seat, and granting one would demote your admin row. Use a second account.',
    );
    return;
  }

  try {
    await applyLocalPgEnv();
    const client = await connectPg(
      { tier: 'local', role: 'migrator', envVar: pgUrlEnvVar('local', 'migrator') },
      { applicationName: 'aeci-grant-local-vendor' },
    );
    try {
      const lookup = await client.query<{ id: string }>('SELECT id FROM vendors WHERE slug = $1', [
        slug,
      ]);
      const vendorId = lookup.rows[0]?.id;
      if (!vendorId) {
        console.error(
          `${TAG} ERROR: no vendor with slug '${slug}' in the local database. Nothing granted.`,
        );
        return;
      }
      await client.query('BEGIN');
      await client.query(GRANT_VENDOR_SQL, [userId, vendorId]);
      await client.query(MARK_OWNED_SQL, [vendorId]);
      await client.query('COMMIT');
    } finally {
      await client.end().catch(() => {});
    }
  } catch (error) {
    console.error(`${TAG} ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  console.log(`${TAG} ${userId} is vendor_admin of '${slug}' in the local database. Open /vendor.`);
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2).filter((a) => a !== '--'))
    .catch((err: unknown) => console.error(`${TAG} ERROR: ${String(err)}`))
    .finally(() => process.exit(0));
}
