/**
 * rename-slug.ts — change the slug of a live vendor or product and leave a 301 behind
 * (AECI-1960). The Node shell around the tested core `src/lib/rename-slug.ts`: argv,
 * Postgres I/O through `scripts/lib/pg-script.ts` (AECI-2636), the purge call and
 * `console`. Same shape as `retract-product.ts`.
 *
 * WHAT IT DOES (on `--apply`):
 *   1. Database, one SERIALIZABLE transaction: a precondition sentinel, the slug `UPDATE` with a watermark-safe
 *      `updated_at`, the `slug_redirects` row old to new (and the removal of any
 *      redirect FROM the new slug), and the `vendor.updated` / `product.updated`
 *      audit row. A verify read follows.
 *   2. Cache: `POST /admin/purge` on the tier's SSR Worker with the old and new
 *      `vendor:` / `product:` tags and `route:404`, when `ADMIN_PURGE_TOKEN` is set.
 *      Staging and demo sit behind Cloudflare Access, so set `CF_ACCESS_CLIENT_ID` and
 *      `CF_ACCESS_CLIENT_SECRET` there too. Otherwise it prints the call.
 *   3. Sitemap: puts `sitemap:dirty` in TAXONOMY_KV through `wrangler kv`, so the next
 *      `sitemap-rebuild` tick lists the new URL and drops the old one.
 *   4. Prints what stays manual, in run order.
 *
 * SAFETY:
 *   - Dry run by default: it prints the plan, the statements and the follow-ups.
 *   - Refuses any production run, a dry run included, without `--allow-production`.
 *   - Connects as the tier's `readonly` role for a dry run and as `app` for `--apply`.
 *   - Refuses a new slug that is not canonical, is reserved, or is already held.
 *   - The batch's first statement aborts the whole batch if the row moved since the
 *     dry run, so nothing is half-written.
 *
 * USAGE (from apps/api). The database connection string comes from
 * `AECI_PG_URL_<TIER>_READONLY` for a dry run and `AECI_PG_URL_<TIER>_APP` for `--apply`.
 * The `sitemap:dirty` put still goes through `wrangler kv`, so a remote `--apply` also
 * needs CLOUDFLARE_API_TOKEN with Workers KV edit:
 *   pnpm --filter @aeci/api ops:rename-slug -- --vendor <uuid> --to superhuman --env staging
 *   pnpm --filter @aeci/api ops:rename-slug -- --vendor <uuid> --to superhuman --env production --allow-production
 *   pnpm --filter @aeci/api ops:rename-slug -- --product <uuid> --to openasset-source \
 *     --env production --apply --allow-production --operator you@example.com --issue AECI-N
 *   pnpm --filter @aeci/api ops:rename-slug -- --product <uuid> --to new-slug --local --apply
 *
 * Rollback is the same command with the old slug as `--to`.
 * Runbook: docs/runbooks/catalog.md "Rename a live slug".
 */

import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { discardResponseBody } from '@aeci/shared/response-drain';
import { sql } from 'drizzle-orm';

import { runBatch } from '../src/db/batch';

import {
  buildEndpointMovesCountSql,
  buildPreflightSql,
  formatRenamePlan,
  parseEndpointMovesCount,
  buildQueuedUrlSql,
  buildRenameStatements,
  buildVerifySql,
  isOldSlugUrl,
  isPreconditionAbort,
  parsePreflight,
  parseRenameArgs,
  PRECONDITION_ABORT_MESSAGE,
  refusal,
  renameCacheTags,
  renameFollowUps,
  TIER_HOSTS,
  type PreflightRow,
  type RenameArgs,
  type VerifyRow,
  verifyProblems,
} from '../src/lib/rename-slug';
import {
  formatFollowUps,
  sitemapDirtyManualCommand,
  sitemapDirtyWranglerArgs,
  type RetractCliTarget,
} from '../src/lib/retract-followups';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { describePgTarget, pgRows, pgTargetFor, type PgTarget } from './lib/pg-script';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';

/** The `wrangler kv` target for the sitemap put. The database is reached through Postgres. */
function kvTargetFor(args: RenameArgs): RetractCliTarget {
  if (!args.env) return { label: 'local', flags: ['--local'], remote: false };
  return { label: args.env, flags: ['--env', args.env, '--remote'], remote: true };
}

/** The database target: `readonly` for a dry run, `app` for `--apply`. */
export function pgTargetOfRename(args: Pick<RenameArgs, 'env' | 'apply'>): PgTarget {
  return pgTargetFor(args.env, args.apply ? 'app' : 'readonly');
}

/** `POST /admin/purge` on the tier. Returns whether it answered 200. */
async function purge(env: keyof typeof TIER_HOSTS, tags: readonly string[]): Promise<boolean> {
  const token = process.env.ADMIN_PURGE_TOKEN;
  if (!token) {
    console.warn('⚠  Cache: ADMIN_PURGE_TOKEN unset. The purge call is in the follow-ups.');
    return false;
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    headers['cf-access-client-id'] = process.env.CF_ACCESS_CLIENT_ID;
    headers['cf-access-client-secret'] = process.env.CF_ACCESS_CLIENT_SECRET;
  }
  try {
    const res = await fetch(`${TIER_HOSTS[env]}/admin/purge?source=ops-rename-slug`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tags }),
    });
    if (res.status === 200) {
      discardResponseBody(res);
      console.log(`✓ Cache: purged ${tags.join(', ')}.`);
      return true;
    }
    console.error(
      `✗ Cache: POST /admin/purge answered ${res.status}. ${(await res.text()).slice(0, 300)}`,
    );
  } catch (err) {
    console.error(`✗ Cache: POST /admin/purge failed. ${err instanceof Error ? err.message : err}`);
  }
  return false;
}

function markSitemapDirty(target: RetractCliTarget): boolean {
  const res = spawnSync('wrangler', sitemapDirtyWranglerArgs(target, new Date().toISOString()), {
    encoding: 'utf8',
  });
  if (res.error || res.status !== 0) {
    console.error(
      `✗ Sitemap: could not mark sitemap:dirty (exit ${res.status ?? 'n/a'}). ${res.stderr ?? res.error?.message ?? ''}`.trim(),
    );
    return false;
  }
  console.log('✓ Sitemap: marked dirty. The next sitemap-rebuild tick lists the new URL.');
  return true;
}

function usage(): void {
  console.log(`
ops:rename-slug — rename a live vendor or product slug and leave a 301 (AECI-1960)

  --vendor <id> | --product <id>    the row to rename (exactly one)
  --to <slug>                       the new slug, in canonical form
  --env staging|demo|production     the tier, or --local for the local database
  --apply                           write. Dry run otherwise
  --allow-production                required for any production run, a dry run included
  --operator <email>                recorded in the audit row's metadata
  --issue <AECI-N>                  recorded in the audit row and the redirect reason
  --reason <text>                   recorded the same way
  --skip-cache                      do not call POST /admin/purge
`);
}

export interface RenameIo {
  /** An open database for the target (a spec passes the test database's). */
  sdb?: ScriptDb;
  env?: Readonly<Record<string, string | undefined>>;
  /** Skip the `wrangler kv` sitemap put and the purge (a spec has neither). */
  offline?: boolean;
}

export async function main(argv: string[], io: RenameIo = {}): Promise<number> {
  const parsed = parseRenameArgs(argv);
  if (parsed.kind === 'help') {
    usage();
    return 0;
  }
  if (parsed.kind === 'error') {
    console.error(parsed.message);
    usage();
    return 1;
  }
  const args = parsed;
  const target = kvTargetFor(args);
  const pgTarget = pgTargetOfRename(args);

  console.log('── rename-slug ─────────────────────────────────────────────');
  console.log(`Mode:  ${args.apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(`DB:    ${describePgTarget(pgTarget)}`);
  console.log('');

  const sdb =
    io.sdb ?? (await openScriptDb(pgTarget, { env: io.env, applicationName: 'rename-slug' }));
  try {
    return await run(args, target, pgTarget, sdb, io);
  } finally {
    if (!io.sdb) await sdb.end();
  }
}

async function run(
  args: RenameArgs,
  target: RetractCliTarget,
  pgTarget: PgTarget,
  sdb: ScriptDb,
  io: RenameIo,
): Promise<number> {
  const client = sdb.client;

  const preflight = parsePreflight(
    await pgRows<PreflightRow>(client, buildPreflightSql(args.entity, args.id, args.newSlug)),
  );
  if (!preflight) {
    console.error(`No ${args.entity} with id ${args.id} on ${pgTarget.tier}.`);
    return 1;
  }
  const refused = refusal(preflight, args.newSlug);
  if (refused) {
    console.error(refused);
    return 1;
  }
  const oldSlug = preflight.row.slug;
  const owned =
    args.entity === 'vendor'
      ? preflight.row.ownedAt !== null
      : preflight.vendors.some((v) => v.ownedAt !== null);
  const tags = renameCacheTags(args.entity, oldSlug, args.newSlug);
  // A product rename also rewrites its old slug in integration_endpoint_moves.
  const endpointMoves =
    args.entity === 'product'
      ? parseEndpointMovesCount(
          (
            await pgRows<{ touching: number; dropped: number }>(
              client,
              buildEndpointMovesCountSql(oldSlug, args.newSlug),
            )
          )[0],
        )
      : undefined;
  const auditId = randomUUID();
  const statements = buildRenameStatements({
    entity: args.entity,
    preflight,
    newSlug: args.newSlug,
    auditId,
    now: new Date().toISOString(),
    operator: args.operator,
    issue: args.issue,
    reason: args.reason,
    endpointMoves,
  });

  for (const line of formatRenamePlan({
    entity: args.entity,
    preflight,
    newSlug: args.newSlug,
    owned,
    tags,
    endpointMoves,
  })) {
    console.log(line);
  }
  console.log('');
  console.log('Statements (one transaction)');
  for (const s of statements) console.log(`  ${s}`);
  console.log('');

  const queued = (await pgRows<{ url: string }>(client, buildQueuedUrlSql(args.entity, oldSlug)))
    .map((r) => r.url)
    .filter((u) => isOldSlugUrl(args.entity, oldSlug, u));

  if (!args.apply) {
    console.log('Dry run. Nothing written. Re-run with --apply to write.');
    console.log('');
    console.log('After --apply, these would remain:');
    console.log(
      formatFollowUps(
        renameFollowUps({
          entity: args.entity,
          env: args.env,
          oldSlug,
          newSlug: args.newSlug,
          tags,
          purged: false,
          cacheSkipped: args.skipCache,
          sitemapMarked: true,
          sitemapCommand: sitemapDirtyManualCommand(target),
          owned,
          queuedOldUrls: queued,
        }),
      ),
    );
    return 0;
  }

  try {
    // `runBatch`, not `pgTransaction(client, …)`: the app client retries a lone read on a
    // fresh connection after a transient error, which inside a hand-opened transaction would
    // run the rest outside it. Inside `runBatch` it holds the connection and never retries.
    const [first, ...rest] = statements.map((statement) => sdb.db.execute(sql.raw(statement)));
    await runBatch(sdb.db, [first!, ...rest]);
  } catch (err) {
    if (isPreconditionAbort(err)) {
      console.error(PRECONDITION_ABORT_MESSAGE);
      return 1;
    }
    throw err;
  }
  const verify = await pgRows<VerifyRow>(
    client,
    buildVerifySql(args.entity, args.id, oldSlug, auditId),
  );
  const problems = verifyProblems(verify, args.newSlug);
  if (problems.length > 0) {
    console.error(`✗ Database: the verify read disagrees: ${problems.join('; ')}.`);
    return 1;
  }
  const row = verify.find((r) => r.kind === 'row');
  console.log(`✓ Database: ${args.entity} now at "${args.newSlug}", updated_at ${row?.b ?? '?'}.`);
  console.log(`   Redirect ${oldSlug} → ${args.newSlug} and audit row ${auditId} written.`);
  console.log('');

  let purged = !target.remote;
  if (io.offline) console.log('Cache and sitemap: skipped (offline).');
  else if (args.env && !args.skipCache) purged = await purge(args.env, tags);
  else if (args.skipCache) console.log('Cache: skipped (--skip-cache).');
  const sitemapMarked = io.offline ? false : markSitemapDirty(target);
  console.log('');

  console.log(
    formatFollowUps(
      renameFollowUps({
        entity: args.entity,
        env: args.env,
        oldSlug,
        newSlug: args.newSlug,
        tags,
        purged,
        cacheSkipped: args.skipCache,
        sitemapMarked,
        sitemapCommand: sitemapDirtyManualCommand(target),
        owned,
        queuedOldUrls: queued,
      }),
    ),
  );
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
