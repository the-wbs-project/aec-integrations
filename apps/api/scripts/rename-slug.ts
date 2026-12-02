/**
 * rename-slug.ts — change the slug of a live vendor or product and leave a 301 behind
 * (AECI-1960). The Node shell around the tested core `src/lib/rename-slug.ts`: argv,
 * `wrangler d1 execute` I/O, the purge call and `console`. Same shape as
 * `retract-product.ts`.
 *
 * WHAT IT DOES (on `--apply`):
 *   1. D1, one batch: a precondition sentinel, the slug `UPDATE` with a watermark-safe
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
 *   - Refuses `--apply` on production without `--allow-production`.
 *   - Refuses a new slug that is not canonical, is reserved, or is already held.
 *   - The batch's first statement aborts the whole batch if the row moved since the
 *     dry run, so nothing is half-written.
 *
 * USAGE (from apps/api; remote needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID):
 *   pnpm --filter @aeci/api ops:rename-slug -- --vendor <uuid> --to superhuman --env staging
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

import {
  buildPreflightSql,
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

interface Target extends RetractCliTarget {
  db: string;
}

function targetFor(args: RenameArgs): Target {
  if (!args.env)
    return { label: 'local', db: 'aeci-app-preview', flags: ['--local'], remote: false };
  return {
    label: args.env,
    db: `aeci-app-${args.env}`,
    flags: ['--env', args.env, '--remote'],
    remote: true,
  };
}

interface D1ExecResult<T> {
  results: T[];
  success: boolean;
  meta?: { changes?: number };
}

class D1ExecError extends Error {
  constructor(
    message: string,
    readonly output: string,
  ) {
    super(message);
  }
}

function runD1<T>(target: Target, sql: string): D1ExecResult<T>[] {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--json', '--command', sql],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        '`wrangler` not found. Run via pnpm:\n  pnpm --filter @aeci/api ops:rename-slug -- …',
      );
    }
    throw res.error;
  }
  if (res.status !== 0) {
    const hint = target.remote
      ? `Check CLOUDFLARE_API_TOKEN (Account→D1→Edit, Account→Workers KV Storage→Edit) and CLOUDFLARE_ACCOUNT_ID.`
      : 'Set up the local D1 first:  pnpm --filter @aeci/api db:setup:local';
    throw new D1ExecError(
      `wrangler d1 execute failed on "${target.db}" (exit ${res.status}).\n${hint}\n\n${res.stderr}`,
      `${res.stderr ?? ''}\n${res.stdout ?? ''}`,
    );
  }
  const start = res.stdout.indexOf('[');
  if (start === -1) throw new Error(`Unexpected wrangler output (no JSON):\n${res.stdout}`);
  return JSON.parse(res.stdout.slice(start)) as D1ExecResult<T>[];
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

function markSitemapDirty(target: Target): boolean {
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
  --env staging|demo|production     the tier, or --local for the seeded local D1
  --apply                           write. Dry run otherwise
  --allow-production                required with --apply on production
  --operator <email>                recorded in the audit row's metadata
  --issue <AECI-N>                  recorded in the audit row and the redirect reason
  --reason <text>                   recorded the same way
  --skip-cache                      do not call POST /admin/purge
`);
}

export async function main(argv: string[]): Promise<number> {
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
  const target = targetFor(args);
  if (target.remote && !process.env.CLOUDFLARE_API_TOKEN) {
    console.warn('⚠  CLOUDFLARE_API_TOKEN is unset. wrangler --remote will fail to authenticate.');
  }

  console.log('── rename-slug ─────────────────────────────────────────────');
  console.log(`Mode:  ${args.apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(
    `DB:    ${target.db}${target.remote ? ` (--env ${target.label}, remote)` : ' (local)'}`,
  );
  console.log('');

  const preflight = parsePreflight(
    runD1<PreflightRow>(target, buildPreflightSql(args.entity, args.id, args.newSlug))[0]
      ?.results ?? [],
  );
  if (!preflight) {
    console.error(`No ${args.entity} with id ${args.id} in ${target.db}.`);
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
  });

  console.log('Plan');
  console.log(`  ${args.entity.padEnd(11)}: ${preflight.row.name} (${preflight.row.id})`);
  console.log(`  slug       : ${oldSlug} → ${args.newSlug}`);
  console.log(`  redirect   : ${args.entity} ${oldSlug} → ${args.newSlug}`);
  if (preflight.redirectFromNew) {
    console.log(
      `  removes    : the redirect ${args.newSlug} → ${preflight.redirectFromNew} (the new slug is live)`,
    );
  }
  if (preflight.redirectFromOld) {
    console.log(`  replaces   : the stale redirect ${oldSlug} → ${preflight.redirectFromOld}`);
  }
  if (args.entity === 'product') {
    console.log(`  vendors    : ${preflight.vendors.map((v) => v.slug).join(', ') || '(none)'}`);
  }
  console.log(`  owned      : ${owned ? 'yes, promote skips the vendor row' : 'no'}`);
  console.log(`  cache tags : ${tags.join(', ')}`);
  console.log('');
  console.log('Statements (one batch)');
  for (const s of statements) console.log(`  ${s}`);
  console.log('');

  const queued =
    runD1<{ url: string }>(target, buildQueuedUrlSql(args.entity, oldSlug))[0]
      ?.results.map((r) => r.url)
      .filter((u) => isOldSlugUrl(args.entity, oldSlug, u)) ?? [];

  if (!args.apply) {
    console.log(
      `Dry run. Nothing written. Re-run with --apply${args.env === 'production' ? ' --allow-production' : ''} to write.`,
    );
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
    runD1<unknown>(target, statements.join('\n'));
  } catch (err) {
    if (err instanceof D1ExecError && isPreconditionAbort(err.output)) {
      console.error(PRECONDITION_ABORT_MESSAGE);
      return 1;
    }
    throw err;
  }
  const verify =
    runD1<VerifyRow>(target, buildVerifySql(args.entity, args.id, oldSlug, auditId))[0]?.results ??
    [];
  const problems = verifyProblems(verify, args.newSlug);
  if (problems.length > 0) {
    console.error(`✗ D1: the verify read disagrees: ${problems.join('; ')}.`);
    return 1;
  }
  const row = verify.find((r) => r.kind === 'row');
  console.log(`✓ D1: ${args.entity} now at "${args.newSlug}", updated_at ${row?.b ?? '?'}.`);
  console.log(`   Redirect ${oldSlug} → ${args.newSlug} and audit row ${auditId} written.`);
  console.log('');

  let purged = !target.remote;
  if (args.env && !args.skipCache) purged = await purge(args.env, tags);
  else if (args.skipCache) console.log('Cache: skipped (--skip-cache).');
  const sitemapMarked = markSitemapDirty(target);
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
