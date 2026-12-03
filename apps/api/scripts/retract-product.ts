/**
 * retract-product.ts — Tier-0 ops CLI to remove a promoted product from a deployed
 * D1 (ADR 0016). The app has no product-delete path (`promote` only upserts), so a
 * mis-promoted / duplicate product — e.g. a stub that disambiguated to `box-2`
 * because `box` already existed — is removed by hand. This is the Node shell around
 * the tested core (`src/lib/retract-product.ts`): it supplies argv, the
 * `wrangler d1 execute` I/O, credentials, and `console`. Same shape as
 * `reconcile-product-counts.ts` / `purge-algolia-orphans.ts`.
 *
 * WHAT IT DOES (on `--apply`):
 *   1. D1: ordered child→parent delete of the product + everything hanging off it,
 *      with a tombstone `audit_log` row for each deleted domain row, in the SAME
 *      `wrangler d1 execute` batch (§26.1, AECI-687 — see the core-lib header).
 *      The same batch stamps `vendors.updated_at` on every vendor whose products sit
 *      on a deleted or detached edge, so the 08:00 Algolia sync rewrites their reach counts
 *      (AECI-2193, `vendorReachStampSql`). It also recomputes `integration_count` on
 *      every other product on those edges and stamps their `products.updated_at`, so the
 *      sync rewrites their search records too (AECI-2249). The product set and the edge
 *      ids come from one read (`buildEdgeScopeSql`) taken just before the delete. The
 *      recount is the count reconciler's own `recomputeSql`.
 *   2. Algolia: delete the `products` object (objectID = product id) and every deleted
 *      integration and pair record from `integrations` (objectID = row id), so search
 *      keeps no orphan (reuses the AECI-267 orphan-purge core, AECI-2249).
 *   3. Sitemap: put `sitemap:dirty` in TAXONOMY_KV through `wrangler kv`, so the next
 *      `sitemap-rebuild` tick drops the product's URLs (AECI-1945, `src/lib/retract-followups.ts`).
 *   4. Print the remaining follow-ups in run order: the edge-cache purge of the
 *      product/index/browse Cache-Tags, the Algolia drift and count reconcilers, and the
 *      upstream `delete_product` + `confirm_retractions` (production).
 *
 * SAFETY:
 *   - Dry-run by default; `--apply` performs the writes.
 *   - Refuses a product that has integrations, reviews, or product versions unless
 *     `--force` (those should be merged onto the canonical product, not cascaded away).
 *   - Refuses a product with a LIVE Managed license assigned unless `--force` (AECI-1350):
 *     retracting it frees a slot the vendor pays for. With `--force` every license on the
 *     product, live or ended, is unassigned explicitly with a `license.unassigned` audit
 *     row; the license stays on its billing account.
 *   - Refuses a product that is the connector or an endpoint of any connector-evidenced
 *     pair unless `--delete-evidenced-pairs`, which `--force` does NOT imply (AECI-904).
 *     The footprint prints the pair count per role. With the flag, the pairs, their
 *     claims and their attestations are deleted explicitly, child to parent, and
 *     tombstoned in the same batch; their `pair:` and endpoint `product:` Cache-Tags
 *     join the purge.
 *   - Refuses a vendor-held integration or connector-evidenced pair (claimed, or
 *     `origin = 'vendor'`) ALWAYS, `--force` or `--delete-evidenced-pairs` or not
 *     (AECI-1005 for integrations, AECI-1088 for pairs; ADR 0035).
 *   - `--withdraw-connector` (AECI-2047) withdraws a connector product with the pairs
 *     it delivers. It implies `--delete-evidenced-pairs` and lifts the vendor-held
 *     refusal for one class only: a pair this product delivers that its own vendor
 *     holds. The dry run lists every pair the run would delete, with its hold. Every
 *     other vendor-held row, and a connector catalogue, still refuses.
 *   - Refuses a connector catalogue or connector stub mapping ALWAYS, `--force` or
 *     not: the connector-catalogue sync owns those rows.
 *   - Refuses `production` writes without `--allow-production`.
 *   - Writes the §26.1 tombstones itself (`product.deleted`, `integration.deleted`,
 *     `integration.updated`, `review.deleted`, `product_version.deleted`,
 *     `license.unassigned`), actor
 *     `system`, operator named by `--operator <email>` in `metadata.operator`.
 *
 * USAGE (from apps/api; remote needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID):
 *   # dry-run — read + report footprint, delete nothing:
 *   pnpm --filter @aeci/api ops:retract-product -- --slug box-2 --env production
 *   # apply (production requires the extra guard flag):
 *   pnpm --filter @aeci/api ops:retract-product -- --slug box-2 --env production --apply --allow-production
 *   # withdraw a connector and the pairs it delivers (dry run lists them):
 *   pnpm --filter @aeci/api ops:retract-product -- --slug rivets-sync --env production --withdraw-connector
 *   # by id, against the local seeded D1:
 *   pnpm --filter @aeci/api ops:retract-product -- --id <uuid> --local --apply
 *
 * Side-effect credentials (best-effort; missing → warn + print the manual command):
 *   - Algolia:  ALGOLIA_APP_ID + ALGOLIA_ADMIN_KEY (or ALGOLIA_ADMIN_KEY_<ENV>)
 * Cache-tag purge is native now (WC-6): the SSR Worker's `POST /admin/purge` invalidates
 * in-process via `ctx.cache.purge()`. This CLI has no Worker cache context of its own, so
 * it prints that command for the operator to run rather than calling Cloudflare directly.
 * Skip either side effect with --skip-algolia / --skip-cache.
 */

import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { localizedIndexNamesFor, type AlgoliaEnv } from '@aeci/shared/algolia';

import { createOrphanPurgeClient, resolveAlgoliaCreds } from '../src/lib/algolia-orphan-purge';
import {
  buildCacheTagsForProduct,
  buildDeleteStatements,
  buildEdgeScopeSql,
  parseEdgeScope,
  type EdgeScopeRow,
  CONTESTS_DDL_SQL,
  ddlHasEvidencedContestAnchor,
  buildFootprintSql,
  ddlHasVendorHeldColumns,
  EVIDENCED_PAIRS_DDL_SQL,
  tableDdlOrThrow,
  isVendorHeldAbort,
  VENDOR_HELD_ABORT_MESSAGE,
  VENDOR_LINKS_TABLE_SQL,
  REVIEW_RESPONSES_TABLE_SQL,
  REVIEW_UPDATES_TABLE_SQL,
  PRODUCT_DATA_OBJECTS_TABLE_SQL,
  CLAIM_THREADS_TABLE_SQL,
  CLAIM_OWNER_ANSWERS_TABLE_SQL,
  CLAIM_AECI_CORRECTIONS_TABLE_SQL,
  TAXONOMY_STORED_COUNTS_SQL,
  taxonomyRecountStatements,
  AUDIT_LOG_DDL_SQL,
  PAGE_VIEWS_DDL_SQL,
  ddlHasPageViewPairColumns,
  ddlHasAuditVendorColumns,
  INTEGRATIONS_DDL_SQL,
  LICENSES_TABLE_SQL,
  buildProductLookupSql,
  buildConnectorPairListingSql,
  classifyRetraction,
  DELETE_EVIDENCED_PAIRS_FLAG,
  describeEvidencedPairs,
  formatConnectorPairListing,
  formatFootprintReport,
  WITHDRAW_CONNECTOR_FLAG,
  type ConnectorPairListingRow,
  parseFootprint,
  type ProductRow,
  type RawFootprintRow,
  type RetractTarget,
} from '../src/lib/retract-product';
import {
  formatFollowUps,
  productRetractFollowUps,
  sitemapDirtyWranglerArgs,
  type RetractCliTarget,
} from '../src/lib/retract-followups';

import { recomputeSql, retiredColumnsOf } from './reconcile-product-counts';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

// ─── Args + target resolution ────────────────────────────────────────────────

// The preview tier retired with AECI-1268; `--local` still reads the local D1.
const D1_ENVS = ['staging', 'demo', 'production'] as const;
type D1Env = (typeof D1_ENVS)[number];

/** Which Algolia index env a D1 env de-indexes against. Every deployed D1 env has
 *  its own `<env>_*` index set in `@aeci/shared/algolia` (including `demo`, which
 *  runs the same sync/drift crons as staging/production), so the mapping is 1:1.
 *  Only `--local` skips Algolia — it has no `target.env` (see `deindexAlgolia`). */
function algoliaEnvFor(env: D1Env): AlgoliaEnv {
  switch (env) {
    case 'staging':
      return 'staging';
    case 'production':
      return 'production';
    case 'demo':
      return 'demo';
  }
}

interface Target {
  label: string;
  db: string;
  flags: string[];
  remote: boolean;
  /** undefined for --local (the local D1 has no matching remote Algolia env). */
  env: D1Env | undefined;
}

function readValueFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

function resolveTarget(argv: string[]): Target {
  if (argv.includes('--local')) {
    return {
      label: 'local',
      db: 'aeci-app-preview',
      flags: ['--local'],
      remote: false,
      env: undefined,
    };
  }
  const env = readValueFlag(argv, '--env');
  if (!env || !(D1_ENVS as readonly string[]).includes(env)) {
    throw new Error(
      `Set --env ${D1_ENVS.join('|')} (or --local for the seeded local D1). Got: ${env ?? '(unset)'}.`,
    );
  }
  const e = env as D1Env;
  return { label: e, db: `aeci-app-${e}`, flags: ['--env', e, '--remote'], remote: true, env: e };
}

function resolveProductTarget(argv: string[]): RetractTarget {
  const slug = readValueFlag(argv, '--slug');
  const id = readValueFlag(argv, '--id');
  if (slug && id) throw new Error('Pass exactly one of --slug or --id, not both.');
  if (slug) return { slug };
  if (id) return { id };
  throw new Error('Identify the product with --slug <slug> or --id <uuid>.');
}

// ─── Wrangler I/O (mirrors reconcile-product-counts.ts) ──────────────────────

interface D1ExecResult<T> {
  results: T[];
  success: boolean;
  meta?: { changes?: number };
}

function parseWranglerJson<T>(stdout: string): D1ExecResult<T>[] {
  const start = stdout.indexOf('[');
  if (start === -1) throw new Error(`Unexpected wrangler output (no JSON):\n${stdout}`);
  return JSON.parse(stdout.slice(start)) as D1ExecResult<T>[];
}

function wranglerMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

const WRANGLER_HINT =
  'Run via pnpm so wrangler is on PATH:\n  pnpm --filter @aeci/api ops:retract-product -- …';

/** A failed `wrangler d1 execute`, carrying what it printed so a caller can classify
 *  the failure (the vendor-held sentinel) before falling back to the generic hint. */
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
    if (wranglerMissing(res.error)) throw new Error(`\`wrangler\` not found. ${WRANGLER_HINT}`);
    throw res.error;
  }
  if (res.status !== 0) {
    const hint = target.remote
      ? `Check CLOUDFLARE_API_TOKEN (Account→D1→Edit and Account→Workers KV Storage→Edit) + CLOUDFLARE_ACCOUNT_ID, and that "${target.db}" exists for --env ${target.label}.`
      : 'Set up the local D1 first:  pnpm --filter @aeci/api db:setup:local';
    throw new D1ExecError(
      `wrangler d1 execute failed on "${target.db}" (exit ${res.status}).\n${hint}\n\n${res.stderr}`,
      `${res.stderr ?? ''}\n${res.stdout ?? ''}`,
    );
  }
  return parseWranglerJson<T>(res.stdout);
}

// ─── Side effects ────────────────────────────────────────────────────────────

/** One index's objects to delete. objectID = the D1 row id for every entity. */
interface DeindexBatch {
  entity: 'products' | 'integrations';
  ids: readonly string[];
}

/** The `--ids` value `ops:purge-algolia-orphans` takes for the same deletes. */
function purgeIdsFlag(batches: readonly DeindexBatch[]): string {
  return batches.flatMap((b) => b.ids.map((id) => `${b.entity}:${id}`)).join(',');
}

/**
 * Delete the product's `products` record and, since AECI-2249, every deleted integration
 * and pair record in `integrations`. One batch per index, then a wait and a consistent
 * read of each id. Returns whether every object is gone.
 */
async function deindexAlgolia(target: Target, batches: readonly DeindexBatch[]): Promise<boolean> {
  const algoliaEnv = target.env ? algoliaEnvFor(target.env) : undefined;
  const manual = `ops:purge-algolia-orphans -- --env ${algoliaEnv ?? '<env>'} --ids ${purgeIdsFlag(batches)} --apply`;
  if (!algoliaEnv) {
    console.warn(
      `⚠  Algolia: no index env for "${target.label}" — skipping de-index. If this env has an ` +
        `index, remove the objects manually:  ${manual}`,
    );
    return false;
  }
  const creds = resolveAlgoliaCreds(algoliaEnv, process.env);
  if (!creds.appId || !creds.apiKey) {
    console.warn(
      '⚠  Algolia: ALGOLIA_APP_ID / ALGOLIA_ADMIN_KEY unset — search will keep orphans. ' +
        `Remove them with:  ${manual}`,
    );
    return false;
  }
  const client = createOrphanPurgeClient(creds, fetch);
  const names = localizedIndexNamesFor(algoliaEnv);
  let ok = true;
  for (const batch of batches) {
    if (batch.ids.length === 0) continue;
    const indexName = names[batch.entity];
    const outcome = await client.deleteObjects(indexName, [...batch.ids]);
    if (!outcome.ok) {
      console.error(
        `✗ Algolia: delete from ${indexName} failed — ${outcome.message} (HTTP ${outcome.status}).`,
      );
      ok = false;
      continue;
    }
    // Deletes publish asynchronously — wait, then verify on the write host.
    if (outcome.taskID !== undefined) await client.waitTask(indexName, outcome.taskID);
    const left: string[] = [];
    for (const id of batch.ids) {
      if ((await client.getObject(indexName, id, { consistent: true })).found) left.push(id);
    }
    if (left.length > 0) {
      console.error(
        `✗ Algolia: ${left.length} object(s) still in ${indexName}: ${left.join(', ')}.`,
      );
      ok = false;
    } else {
      console.log(`✓ Algolia: removed ${batch.ids.length} object(s) from ${indexName}.`);
    }
  }
  if (!ok) console.error(`  Remove what is left with:  ${manual}`);
  return ok;
}

/**
 * AECI-1945: put `sitemap:dirty` on the target's tier, as every Worker writer does through
 * `markSitemapDirty`. Returns whether the put landed. A failure warns, and the follow-up
 * list then carries the manual command.
 */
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
  console.log('✓ Sitemap: marked dirty. The next sitemap-rebuild tick drops the URLs.');
  return true;
}

// Cache-tag purge is native (WC-6): the SSR Worker's `POST /admin/purge` invalidates
// in-process via `ctx.cache.purge()`. This CLI runs outside any Worker (no cache context
// of its own), so it prints the exact purge command as a follow-up for the operator,
// authenticated with `ADMIN_PURGE_TOKEN`, rather than calling Cloudflare directly. The
// old zone HTTP purge (`callCloudflarePurge` / `CF_PURGE_API_TOKEN`) was retired in WC-10.

// ─── Main ────────────────────────────────────────────────────────────────────

export async function main(argv: string[]): Promise<number> {
  const apply = argv.includes('--apply');
  const force = argv.includes('--force');
  // AECI-2047: a withdrawal deletes the connector's pairs, so it implies the pair flag.
  const withdrawConnector = argv.includes(WITHDRAW_CONNECTOR_FLAG);
  const deleteEvidencedPairs = argv.includes(DELETE_EVIDENCED_PAIRS_FLAG) || withdrawConnector;
  const target = resolveTarget(argv);
  const productTarget = resolveProductTarget(argv);

  if (target.remote && !process.env.CLOUDFLARE_API_TOKEN) {
    console.warn('⚠  CLOUDFLARE_API_TOKEN is unset — wrangler --remote will fail to authenticate.');
  }
  if (apply && target.label === 'production' && !argv.includes('--allow-production')) {
    console.error(
      'Refusing to --apply against PRODUCTION without --allow-production. Re-run with both if intended.',
    );
    return 1;
  }

  console.log(`── retract-product ─────────────────────────────────────────`);
  console.log(`Mode:  ${apply ? 'APPLY' : 'DRY RUN'}`);
  console.log(
    `DB:    ${target.db}${target.remote ? ` (--env ${target.label}, remote)` : ' (local)'}`,
  );
  console.log('');

  // 1. Resolve the product.
  const product = runD1<ProductRow>(target, buildProductLookupSql(productTarget))[0]?.results[0];
  if (!product) {
    console.error(`No product found for ${JSON.stringify(productTarget)} in ${target.db}.`);
    return 1;
  }

  // 2. Footprint + report.
  // AECI-1005: probe for the vendor-held columns first. Migration 0044 reaches each
  // tier only at its next deploy, and naming a missing column would fail the read.
  // An empty read THROWS (could not check), never reads as "no columns", which would
  // count 0 vendor-held rows and switch the refusal off silently (AECI-1088 review).
  const integrationsDdl = tableDdlOrThrow(
    runD1<{ sql: string }>(target, INTEGRATIONS_DDL_SQL)[0]?.results[0]?.sql,
    'integrations',
  );
  // AECI-1088: the same for migration 0049's columns on `connector_evidenced_pairs`.
  const evidencedPairsDdl = tableDdlOrThrow(
    runD1<{ sql: string }>(target, EVIDENCED_PAIRS_DDL_SQL)[0]?.results[0]?.sql,
    'connector_evidenced_pairs',
  );
  const vendorHeldColumns = ddlHasVendorHeldColumns(integrationsDdl);
  const vendorHeldPairColumns = ddlHasVendorHeldColumns(evidencedPairsDdl);
  // AECI-1007: the same for migration 0045's per-side links table.
  const vendorLinksTable =
    (runD1<{ name: string }>(target, VENDOR_LINKS_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-1175: the same for migration 0058's vendor-reply table.
  const reviewResponsesTable =
    (runD1<{ name: string }>(target, REVIEW_RESPONSES_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-1613: the same for migration 0108's reviewer-update table.
  const reviewUpdatesTable =
    (runD1<{ name: string }>(target, REVIEW_UPDATES_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-2343: the same for migration 0146's data-object list table.
  const productDataObjectsTable =
    (runD1<{ name: string }>(target, PRODUCT_DATA_OBJECTS_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-1536: the same for migration 0100's private-thread table.
  const claimThreadsTable =
    (runD1<{ name: string }>(target, CLAIM_THREADS_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-2039: the same for migration 0131's owner-answer table.
  const claimOwnerAnswersTable =
    (runD1<{ name: string }>(target, CLAIM_OWNER_ANSWERS_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-2139: the same for migration 0138's AECi flow-correction table.
  const claimAeciCorrectionsTable =
    (runD1<{ name: string }>(target, CLAIM_AECI_CORRECTIONS_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-2257: the same for migration 0143's stored taxonomy counts.
  const taxonomyStoredCounts =
    (runD1<{ name: string }>(target, TAXONOMY_STORED_COUNTS_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-1350: the same for migration 0073's `licenses` table.
  const licensesTable =
    (runD1<{ name: string }>(target, LICENSES_TABLE_SQL)[0]?.results.length ?? 0) > 0;
  // AECI-1192: the same for migration 0063's `audit_log` columns. A tier without them
  // gets tombstones that never name them.
  const auditVendorColumns = ddlHasAuditVendorColumns(
    runD1<{ sql: string }>(target, AUDIT_LOG_DDL_SQL)[0]?.results[0]?.sql,
  );
  // AECI-929: the same for migration 0067's `page_views` pair columns.
  const pageViewPairColumns = ddlHasPageViewPairColumns(
    runD1<{ sql: string }>(target, PAGE_VIEWS_DDL_SQL)[0]?.results[0]?.sql,
  );
  // AECI-1092: the same for migration 0050's evidenced-pair contest anchor.
  const evidencedContestAnchor = ddlHasEvidencedContestAnchor(
    runD1<{ sql: string }>(target, CONTESTS_DDL_SQL)[0]?.results[0]?.sql ?? null,
  );
  const rawFootprint = runD1<RawFootprintRow>(
    target,
    buildFootprintSql(product.id, {
      vendorHeldColumns,
      vendorHeldPairColumns,
      vendorLinksTable,
      reviewResponsesTable,
      pageViewPairColumns,
      licensesTable,
      productDataObjectsTable,
    }),
  )[0]?.results[0];
  if (!rawFootprint) {
    console.error('Could not read footprint (empty result).');
    return 1;
  }
  const footprint = parseFootprint(rawFootprint);
  console.log(formatFootprintReport(product, footprint));
  console.log('');
  // AECI-2047: a withdrawal lists exactly which pairs it would delete, before any gate.
  if (withdrawConnector) {
    const listing = runD1<ConnectorPairListingRow>(
      target,
      buildConnectorPairListingSql(product.id),
    )[0]?.results;
    console.log(formatConnectorPairListing(listing ?? []));
    console.log('');
  }

  // 3. Safety gate.
  const classification = classifyRetraction(footprint, { deleteEvidencedPairs, withdrawConnector });
  if (classification.refusals.length > 0) {
    console.error('✗ This product cannot be retracted by this tool, --force or not:');
    for (const r of classification.refusals) console.error(`     • ${r}`);
    console.error(
      "\nA connector catalogue or stub mapping is the connector-catalogue sync's: unmap or\n" +
        'retire it upstream, let the sync carry it, then re-run. A vendor-held integration or\n' +
        "pair is its owner's (ADR 0035): the owner retires it, or AECi rules on it first.",
    );
    return 1;
  }
  if (classification.evidencedPairRefusal) {
    console.error(`✗ This product carries connector-evidenced pairs:`);
    console.error(`     • ${classification.evidencedPairRefusal}`);
    console.error(
      `\nRetracting it would delete every one of those delivered edges, with their claims and\n` +
        `attestations. --force does not cover them. Re-run with ${DELETE_EVIDENCED_PAIRS_FLAG} only if\n` +
        'you intend to delete them along with the product.',
    );
    return 1;
  }
  if (deleteEvidencedPairs && footprint.evidencedPairs > 0) {
    console.warn(
      `⚠  ${DELETE_EVIDENCED_PAIRS_FLAG} set: ${describeEvidencedPairs(footprint)} WILL be deleted.\n`,
    );
  }
  if (classification.blockers.length > 0) {
    console.warn(`⚠  Not a clean stub — this product carries content a delete would DESTROY:`);
    for (const b of classification.blockers) console.warn(`     • ${b}`);
    if (!force) {
      console.error(
        '\nRefusing without --force. Those integrations/reviews should be MERGED onto the canonical\n' +
          'product first (the merge-then-retract tool), not cascaded away. A live license should be\n' +
          'reassigned, or its vendor told, first. Re-run with --force only if you intend to delete\n' +
          'them along with the product and free any license slot.',
      );
      return 1;
    }
    console.warn('   --force set: proceeding; the above WILL be deleted.\n');
  }

  const tags = buildCacheTagsForProduct(product.slug, footprint);

  // 4. Dry-run stops here.
  if (!apply) {
    console.log('DRY RUN — nothing deleted.');
    console.log(
      `On --apply: delete the above from ${target.db}, de-index Algolia object ${product.id},`,
    );
    console.log(
      'recompute the endpoint counts and de-index the edge records, stamp the vendors whose',
    );
    console.log(
      `integration count moves, mark the sitemap dirty, and purge Cache-Tags: ${tags.join(', ')}.`,
    );
    console.log('Re-run with --apply to perform the deletion.');
    return 0;
  }

  // 5. Apply: edge scope read → D1 delete (one execute, ordered statements) → Algolia →
  //    sitemap → follow-ups.
  // AECI-2249: read the edges the delete removes and the other products they touch, now,
  // after the gate. A row that enters scope in the seconds before the execute is caught
  // by the drift and count follow-ups.
  const edgeScope = parseEdgeScope(
    runD1<EdgeScopeRow>(
      target,
      buildEdgeScopeSql(product.id, { includePairs: deleteEvidencedPairs }),
    )[0]?.results ?? [],
  );
  // The reconciler's own DDL probes, so the recount matches what it checks for drift.
  const countColumns = retiredColumnsOf(target);
  console.log('Deleting from D1…');
  const statements = buildDeleteStatements({
    product,
    footprint,
    auditId: randomUUID(),
    now: new Date().toISOString(),
    operator: readValueFlag(argv, '--operator'),
    force,
    deleteEvidencedPairs,
    withdrawConnector,
    vendorLinksTable,
    reviewResponsesTable,
    reviewUpdatesTable,
    productDataObjectsTable,
    pageViewPairColumns,
    vendorHeldColumns,
    vendorHeldPairColumns,
    evidencedContestAnchor,
    auditVendorColumns,
    licensesTable,
    claimThreadsTable,
    claimOwnerAnswersTable,
    claimAeciCorrectionsTable,
    recount: {
      productIds: edgeScope.recountProductIds,
      recomputeSql: recomputeSql(countColumns),
    },
  })
    // AECI-2257: the product's joins and integrations are gone, so its terms' stored
    // counts move. Same execute, after the plan.
    .concat(taxonomyStoredCounts ? taxonomyRecountStatements() : [])
    .join('\n');
  let results: D1ExecResult<unknown>[];
  try {
    results = runD1<unknown>(target, statements);
  } catch (err) {
    // AECI-1088: the plan's first statement aborts when a vendor-held row entered scope
    // after the dry run. Say that, not the generic credentials hint.
    if (err instanceof D1ExecError && isVendorHeldAbort(err.output)) {
      console.error(VENDOR_HELD_ABORT_MESSAGE);
      return 1;
    }
    throw err;
  }
  const changed = results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
  console.log(`✓ D1: ${changed} row(s) written across ${results.length} statement(s),`);
  console.log('   tombstones included (product.deleted + one per deleted edge/review/version).');
  console.log(
    `   Recomputed integration_count on ${edgeScope.recountProductIds.length} endpoint product(s).`,
  );
  console.log('');

  const edgeIds = [...edgeScope.integrationIds, ...edgeScope.pairIds];
  let deindexed = false;
  if (!argv.includes('--skip-algolia'))
    deindexed = await deindexAlgolia(target, [
      { entity: 'products', ids: [product.id] },
      { entity: 'integrations', ids: edgeIds },
    ]);
  else console.log('Algolia: skipped (--skip-algolia).');
  console.log('');

  const sitemapMarked = markSitemapDirty(target);
  const cacheSkipped = argv.includes('--skip-cache');
  if (cacheSkipped) console.log('Cache: skipped (--skip-cache).');

  console.log('');
  console.log(`✓ Retracted "${product.name}" (${product.slug}) from ${target.db}.`);
  console.log('');
  console.log(
    formatFollowUps(
      productRetractFollowUps({
        target,
        tags,
        cacheSkipped,
        sitemapMarked,
        recountedProducts: edgeScope.recountProductIds.length,
        deindexedEdges: edgeIds.length,
        deindexed,
      }),
    ),
  );
  // AECI-2047: a withdrawn pair a vendor held was listed in that vendor's ownership
  // record (§4d `deliveredPairs[]`). The record is whole state, so re-send it.
  if (withdrawConnector && footprint.vendorHeldOwnConnectorPairs > 0) {
    console.log('');
    console.log(
      "Then re-send the connector vendor's ownership record so the review app drops the withdrawn\n" +
        'pairs. Put the vendor id in place of VENDOR_UUID:\n' +
        `  pnpm --filter @aeci/api ops:backfill-ownership-sync -- --env ${target.label} --vendor VENDOR_UUID\n` +
        '(docs/runbooks/catalog.md "Withdrawing a connector").',
    );
  }
  return 0;
}

// Entrypoint guard — importing this module (e.g. in tests) must not run main().
if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
