/**
 * reconcile-product-counts.ts — denormalized product-count drift guard for D1
 * (AECI-104 successor; ADR 0016 / AECI-253). Drizzle/D1 replacement for the
 * Prisma-era script of the same name deleted in the D1 migration (#359).
 *
 * The drift RULE lives once in `src/lib/recompute-counts.ts` (`diffProductCounts`
 * / `findProductCountDrift`). This script is the CI/CLI CALLER: it runs the
 * equivalent aggregation against a DEPLOYED D1 — which a plain Node process can
 * only reach through `wrangler d1 execute --remote`, not a Worker `env.DB`
 * binding — then compares stored vs recomputed and reports.
 *
 * Drift = a product whose stored `integration_count` / `review_count` /
 * `rating_*_avg` disagree with a recompute from the source `integrations` /
 * `reviews` rows — i.e. a write path mutated those without the post-batch
 * `recomputeProductCounts()` landing. Under D1 that recompute is a separate,
 * non-atomic write AFTER the mutating batch commits (recompute-counts.ts header),
 * so a brief lag is expected and this scheduled guard is the backstop.
 *
 * Scheduled daily, report-only, against staging + production by
 * `.github/workflows/reconcile-counts.yml`.
 *
 * `--fix` recomputes the drifted products' aggregates and, in the same execute, stamps
 * their `updated_at` (AECI-2299, {@link fixStatements}). The 08:00 Algolia sync reads
 * `updated_at` as its watermark, so the stamp is what makes it rewrite each repaired
 * product's search record. Without it the record kept ranking on the old count.
 *
 * Usage:
 *   # report-only (exit 1 on drift) against a deployed env — needs CLOUDFLARE_API_TOKEN:
 *   RECONCILE_ENV=staging CLOUDFLARE_API_TOKEN=… pnpm --filter @aeci/api db:reconcile-counts
 *   # repair in place (deliberate; NEVER in CI):
 *   RECONCILE_ENV=staging CLOUDFLARE_API_TOKEN=… pnpm --filter @aeci/api db:reconcile-counts -- --fix
 *   # against the local seeded D1 (no token; for testing the query):
 *   pnpm --filter @aeci/api db:reconcile-counts -- --local
 *
 * Emits the PostHog gauge `aeci.product_counts.drift` (count of drifted products;
 * 0 on a clean run) when POSTHOG_PROJECT_KEY is set, mirroring the Worker
 * `submitGauge` OTLP payload (packages/shared/src/posthog.ts) since that helper
 * is ctx/Request-bound.
 */

import { spawnSync } from 'node:child_process';

import {
  ddlHasRetiredColumn,
  ddlHasVetoedColumn,
  EVIDENCED_PAIRS_DDL_QUERY,
  evidencedPairsDdlOrThrow,
  INTEGRATIONS_DDL_QUERY,
  integrationsDdlOrThrow,
  liveEvidencedPairSqlIf,
  liveIntegrationSqlIf,
} from '@aeci/shared/live-integration';
import {
  ddlHasHiddenColumn,
  listingDdlOrThrow,
  PRODUCTS_DDL_QUERY,
} from '@aeci/shared/listing-visibility';
import { effectiveReviewRatingSql } from '@aeci/shared/seed-reviews';

import {
  diffProductCounts,
  type ExpectedProductCounts,
  type ProductCountDrift,
  type StoredProductCounts,
} from '../src/lib/recompute-counts';
import { recountStatements } from '../src/lib/retract-product';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

// ─── The delivered-edge count, as raw SQL ────────────────────────────────────
// `integration_count` counts DELIVERED edges regardless of which table holds them
// (`STAGE_1_5_SPEC.md` §13.5), so both expressions below sum two subqueries:
// `integrations` where the product is an endpoint, plus `connector_evidenced_pairs`
// where it is an endpoint in either canonical slot OR the connector (§12.5 option B).
//
// Both arms count LIVE rows only (`retired_at IS NULL`): the `integrations` arm since
// AECI-1010, the evidenced arm since AECI-1091.
//
// Each live filter is DDL-probed (`liveIntegrationSqlIf`, `liveEvidencedPairSqlIf`):
// this script runs daily against production, whose migrations lag `main` until the
// next prod promote, and a query naming a missing `retired_at` would fail every run
// until then. `main()` reads both table definitions first, separately, because `0044`
// and `0049` reach a tier at different promotes. Without the column no row of that
// table is retired.
//
// These two are sites 2 and 3 of the lockstep list (`LOCKSTEP_SITES` in
// `src/lib/count-lockstep.spec.ts`, which executes both), and they are the pair
// with the sharpest failure mode. `reconcile-counts.yml` runs this script daily: miss
// them and it reports 100% drift every morning, and `--fix` SILENTLY REVERTS the new
// rule across the whole catalogue — the recompute writing the old answer back over
// the right one. Kept as raw SQL (not Drizzle) because the script runs against a
// remote D1 through wrangler, so any change here has to be made twice on purpose;
// `computeExpected` in `../src/lib/recompute-counts.ts` is the definition being
// mirrored, and its header carries the reasoning.
const EVIDENCED_COUNT_SQL = (
  productIdExpr: string,
  pairsRetiredColumn: boolean,
  hiddenColumn: boolean,
  vetoedColumn: boolean,
) => `(SELECT COUNT(*)
     FROM "connector_evidenced_pairs" cep
     WHERE (cep."product_a_id" = ${productIdExpr}
        OR cep."product_b_id" = ${productIdExpr}
        OR cep."connector_product_id" = ${productIdExpr})
       AND ${liveEvidencedPairSqlIf('cep', pairsRetiredColumn, hiddenColumn, vetoedColumn)})`;

/** Which of the two tables carry `retired_at` on the target (migrations `0044` and
 *  `0049`). Both default to true: the exported constants are the migrated form.
 *
 *  `reviewUpdates` (AECI-1613) is whether the `review_updates` table exists yet
 *  (migration `0108`). Optional, read as true when absent. Production lags `main`
 *  until the next promote, and a query naming a missing table would fail every run. */
export interface RetiredColumns {
  integrations: boolean;
  evidencedPairs: boolean;
  reviewUpdates?: boolean;
  /** Whether `products.hidden_at` exists yet (migration `0113`, AECI-1238). Optional,
   *  read as true when absent. A row touching a hidden product is not live. */
  productsHidden?: boolean;
  /** Whether `vetoed_at` exists yet on both edge tables (migration `0132`, AECI-2042).
   *  Optional, read as true when absent. A vetoed row is not live. */
  vetoed?: boolean;
}
const MIGRATED: RetiredColumns = {
  integrations: true,
  evidencedPairs: true,
  reviewUpdates: true,
  productsHidden: true,
  vetoed: true,
};

/** The rating one approved review `r` contributes to an average: its effective
 *  rating (the latest approved update with ratings, else its own, AECI-1613), or
 *  its own when the target has no `review_updates` table yet. */
function averagedRatingSql(
  column: 'rating_overall' | 'rating_onboarding',
  columns: RetiredColumns,
): string {
  return (columns.reviewUpdates ?? true) ? effectiveReviewRatingSql(column, 'r') : `r."${column}"`;
}

// ─── Drift query ─────────────────────────────────────────────────────────────
// Per-product: the STORED aggregates alongside the EXPECTED values recomputed
// from source rows. The comparison (counts exact; averages 2dp/0.005 tolerance,
// null-aware) is done in TS by `diffProductCounts`, NOT in SQL, so the rule stays
// single-sourced and unit-tested. Mirrors `computeExpected` in recompute-counts.ts.
export function driftQuery(columns: RetiredColumns = MIGRATED): string {
  return `SELECT
  p."id" AS product_id,
  p."integration_count" AS stored_integration_count,
  ((SELECT COUNT(*) FROM "integrations" i
     WHERE (i."source_product_id" = p."id" OR i."target_product_id" = p."id")
       AND ${liveIntegrationSqlIf('i', columns.integrations, columns.productsHidden ?? true, columns.vetoed ?? true)})
   + ${EVIDENCED_COUNT_SQL('p."id"', columns.evidencedPairs, columns.productsHidden ?? true, columns.vetoed ?? true)}) AS expected_integration_count,
  p."review_count" AS stored_review_count,
  (SELECT COUNT(*) FROM "reviews" r
     WHERE r."product_id" = p."id" AND r."status" = 'approved') AS expected_review_count,
  p."rating_overall_avg" AS stored_rating_overall_avg,
  (SELECT ROUND(AVG(${averagedRatingSql('rating_overall', columns)}), 2) FROM "reviews" r
     WHERE r."product_id" = p."id" AND r."status" = 'approved') AS expected_rating_overall_avg,
  p."rating_onboarding_avg" AS stored_rating_onboarding_avg,
  (SELECT ROUND(AVG(${averagedRatingSql('rating_onboarding', columns)}), 2) FROM "reviews" r
     WHERE r."product_id" = p."id" AND r."status" = 'approved') AS expected_rating_onboarding_avg
FROM "products" p;`;
}
export const DRIFT_QUERY = driftQuery();

// `--fix` repair: recompute ALL four aggregates in place for the drifted ids.
// Same aggregation as DRIFT_QUERY's expected columns + the seed-reviews
// RECOMPUTE_PRODUCTS block. `__IDS__` is replaced with a quoted id list.
export function recomputeSql(columns: RetiredColumns = MIGRATED): string {
  return `UPDATE "products" SET
  "integration_count" = ((SELECT COUNT(*) FROM "integrations" i
     WHERE (i."source_product_id" = "products"."id" OR i."target_product_id" = "products"."id")
       AND ${liveIntegrationSqlIf('i', columns.integrations, columns.productsHidden ?? true, columns.vetoed ?? true)})
   + ${EVIDENCED_COUNT_SQL('"products"."id"', columns.evidencedPairs, columns.productsHidden ?? true, columns.vetoed ?? true)}),
  "review_count" = (SELECT COUNT(*) FROM "reviews" r
     WHERE r."product_id" = "products"."id" AND r."status" = 'approved'),
  "rating_overall_avg" = (SELECT ROUND(AVG(${averagedRatingSql('rating_overall', columns)}), 2) FROM "reviews" r
     WHERE r."product_id" = "products"."id" AND r."status" = 'approved'),
  "rating_onboarding_avg" = (SELECT ROUND(AVG(${averagedRatingSql('rating_onboarding', columns)}), 2) FROM "reviews" r
     WHERE r."product_id" = "products"."id" AND r."status" = 'approved')
WHERE "id" IN (__IDS__);`;
}
export const RECOMPUTE_SQL = recomputeSql();

/**
 * The `--fix` statements for the given drifted product ids (AECI-2299): the
 * {@link recomputeSql} repair, then a `products.updated_at` stamp on the same ids so the
 * 08:00 watermark sync rewrites each repaired product's search record. The stamp is the
 * watermark-safe `PRODUCT_FRESHNESS_STAMP_SQL` (`src/lib/retract-product.ts`). The pair
 * is the retract's own recount (`recountStatements`), so the two cannot drift apart. A
 * derived write (ADR 0022), so no audit row. Empty for no ids.
 */
export function fixStatements(
  productIds: readonly string[],
  columns: RetiredColumns = MIGRATED,
): string[] {
  return recountStatements({ productIds, recomputeSql: recomputeSql(columns) });
}

interface RawDriftRow {
  product_id: string;
  stored_integration_count: number;
  expected_integration_count: number;
  stored_review_count: number;
  expected_review_count: number;
  stored_rating_overall_avg: number | null;
  expected_rating_overall_avg: number | null;
  stored_rating_onboarding_avg: number | null;
  expected_rating_onboarding_avg: number | null;
}

/** Map raw D1 rows → the shared `diffProductCounts` rule. Exported for tests. */
export function evaluateDrift(rows: RawDriftRow[]): ProductCountDrift[] {
  const drift: ProductCountDrift[] = [];
  for (const r of rows) {
    const stored: StoredProductCounts = {
      integrationCount: r.stored_integration_count,
      reviewCount: r.stored_review_count,
      ratingOverallAvg: r.stored_rating_overall_avg,
      ratingOnboardingAvg: r.stored_rating_onboarding_avg,
    };
    const expected: ExpectedProductCounts = {
      integrationCount: r.expected_integration_count,
      reviewCount: r.expected_review_count,
      ratingOverallAvg: r.expected_rating_overall_avg,
      ratingOnboardingAvg: r.expected_rating_onboarding_avg,
    };
    drift.push(...diffProductCounts(r.product_id, stored, expected));
  }
  return drift;
}

// ─── Target resolution ───────────────────────────────────────────────────────

interface Target {
  /** Telemetry `env` dimension + display label. */
  label: string;
  /** D1 database name (`wrangler.jsonc` `d1_databases[].database_name`). */
  db: string;
  /** Extra wrangler flags selecting local vs remote+env. */
  flags: string[];
  remote: boolean;
}

function resolveTarget(argv: string[]): Target {
  if (argv.includes('--local')) {
    return {
      label: process.env.TELEMETRY_ENV ?? 'development',
      db: 'aeci-app-preview',
      flags: ['--local'],
      remote: false,
    };
  }
  const env = (process.env.RECONCILE_ENV ?? '').trim();
  if (env !== 'staging' && env !== 'production') {
    throw new Error(
      `Set RECONCILE_ENV=staging|production (or pass --local for the seeded local D1). Got: ${env || '(unset)'}.`,
    );
  }
  return { label: env, db: `aeci-app-${env}`, flags: ['--env', env, '--remote'], remote: true };
}

// ─── Wrangler I/O ────────────────────────────────────────────────────────────

interface D1ExecResult<T> {
  results: T[];
  success: boolean;
}

/** `wrangler d1 execute --json` prints `[{results, success, meta}, …]` to stdout;
 * tolerate any leading banner by parsing from the first `[`. (Mirrors the helper
 * in seed-reviews.ts.) */
function parseWranglerJson<T>(stdout: string): D1ExecResult<T>[] {
  const start = stdout.indexOf('[');
  if (start === -1) throw new Error(`Unexpected wrangler output (no JSON):\n${stdout}`);
  return JSON.parse(stdout.slice(start)) as D1ExecResult<T>[];
}

function wranglerMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

const WRANGLER_HINT =
  'Run via pnpm so wrangler is on PATH:\n  pnpm --filter @aeci/api db:reconcile-counts';

/** The `review_updates` definition, or no row before migration `0108`. */
const REVIEW_UPDATES_DDL_QUERY = `SELECT "sql" FROM "sqlite_master" WHERE "type" = 'table' AND "name" = 'review_updates';`;

/** The slice of a target the DDL probes read. Structural, so `retract-product.ts`
 *  can pass its own target (AECI-2249). */
export type DdlProbeTarget = Pick<Target, 'db'> & { flags: readonly string[] };

/** One table's `CREATE TABLE` text off the target. A failed read THROWS. */
function readDdl(target: DdlProbeTarget, query: string, table: string): unknown {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--json', '--command', query],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.error) {
    if (wranglerMissing(res.error)) throw new Error(`\`wrangler\` not found. ${WRANGLER_HINT}`);
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `Could not read the ${table} table definition from D1 "${target.db}" (wrangler exit ${res.status}).\n\n${res.stderr}`,
    );
  }
  const rows = parseWranglerJson<{ sql: string }>(res.stdout)[0]?.results ?? [];
  return rows[0]?.sql;
}

/** Whether each table has `retired_at` yet on the target: `integrations` since
 *  AECI-1010 (`0044`), `connector_evidenced_pairs` since AECI-1091 (`0049`). An empty
 *  or failed read THROWS: "could not check" is never "no column". */
export function retiredColumnsOf(target: DdlProbeTarget): RetiredColumns {
  return {
    // AECI-1613: an absent table reads as no row, so the averages use each review's
    // own rating until `0108` reaches the tier. A failed read still throws.
    reviewUpdates: readDdl(target, REVIEW_UPDATES_DDL_QUERY, 'review_updates') !== undefined,
    // AECI-2042: `vetoed_at` (`0132`) on both edge tables. Without it no row is vetoed.
    vetoed: ddlHasVetoedColumn(
      integrationsDdlOrThrow(readDdl(target, INTEGRATIONS_DDL_QUERY, 'integrations')),
    ),
    integrations: ddlHasRetiredColumn(
      integrationsDdlOrThrow(readDdl(target, INTEGRATIONS_DDL_QUERY, 'integrations')),
    ),
    evidencedPairs: ddlHasRetiredColumn(
      evidencedPairsDdlOrThrow(
        readDdl(target, EVIDENCED_PAIRS_DDL_QUERY, 'connector_evidenced_pairs'),
      ),
    ),
    // AECI-1238: `products.hidden_at` (`0113`). Without it no product is hidden.
    productsHidden: ddlHasHiddenColumn(
      listingDdlOrThrow(readDdl(target, PRODUCTS_DDL_QUERY, 'products'), 'products'),
    ),
  };
}

function runQuery(target: Target, columns: RetiredColumns): RawDriftRow[] {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--json', '--command', driftQuery(columns)],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  if (res.error) {
    if (wranglerMissing(res.error)) throw new Error(`\`wrangler\` not found. ${WRANGLER_HINT}`);
    throw res.error;
  }
  if (res.status !== 0) {
    const hint = target.remote
      ? `Check CLOUDFLARE_API_TOKEN (Account→D1→Read) + CLOUDFLARE_ACCOUNT_ID, and that "${target.db}" exists for --env ${target.label}.`
      : 'Set up the local D1 first:  pnpm --filter @aeci/api db:setup:local';
    throw new Error(
      `Could not read product counts from D1 "${target.db}" (wrangler exit ${res.status}).\n${hint}\n\n${res.stderr}`,
    );
  }
  return parseWranglerJson<RawDriftRow>(res.stdout)[0]?.results ?? [];
}

/** One execute, so the recompute and its freshness stamp land together. */
function applyFix(target: Target, productIds: string[], columns: RetiredColumns): void {
  const statements = fixStatements(productIds, columns);
  if (statements.length === 0) return;
  const sql = statements.join('\n');
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--command', sql],
    {
      stdio: 'inherit',
    },
  );
  if (res.error) {
    if (wranglerMissing(res.error)) throw new Error(`\`wrangler\` not found. ${WRANGLER_HINT}`);
    throw res.error;
  }
  if (res.status !== 0) throw new Error(`--fix recompute failed (wrangler exit ${res.status}).`);
}

// ─── PostHog ─────────────────────────────────────────────────────────────────

/**
 * POST the `aeci.product_counts.drift` gauge (count of drifted products) to the
 * PostHog OTLP metrics intake.
 *
 * The shared `submitGauge` (`packages/shared/src/posthog.ts`) is bound to a
 * Worker `ctx`/`Request`, so the CLI posts directly with the same OTLP envelope:
 * a `gauge` (no `aggregationTemporality` — OTLP gauges are temporality-free),
 * `asDouble` on the data point, `stringValue` on the attributes, and the same
 * resource dimensions the Worker sends so the series lines up in PostHog.
 *
 * Auth is the publishable `phc_` project token (`POSTHOG_PROJECT_KEY`), the same
 * key that authenticates all three intakes — there is no secret to provision.
 * Best-effort: observability never fails the reconcile.
 */
async function emitDriftGauge(value: number, env: string): Promise<void> {
  const projectKey = process.env.POSTHOG_PROJECT_KEY;
  if (!projectKey) return;
  const host = (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/+$/, '');
  const timeUnixNano = `${Date.now() * 1_000_000}`;
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const payload = {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            attr('service.name', 'aeci-api'),
            attr('env', env),
            attr('app', 'aeci'),
            attr('service', 'aeci-api'),
            attr('worker', 'aeci-api'),
            attr('source', 'worker'),
            attr('locale', 'en-US'),
          ],
        },
        scopeMetrics: [
          {
            scope: { name: 'aeci-worker' },
            metrics: [
              {
                name: 'aeci.product_counts.drift',
                gauge: {
                  dataPoints: [
                    {
                      startTimeUnixNano: timeUnixNano,
                      timeUnixNano,
                      asDouble: value,
                      attributes: [attr('source', 'reconcile')],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
  try {
    const res = await fetch(`${host}/i/v1/metrics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${projectKey}` },
      body: JSON.stringify(payload),
    });
    if (!res.ok) console.warn(`PostHog gauge POST returned ${res.status}.`);
  } catch (err) {
    console.warn(`PostHog gauge POST failed: ${(err as Error).message}`);
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

function fmt(v: number | null): string {
  return v === null ? 'NULL' : String(v);
}

export async function main(argv: string[]): Promise<number> {
  const fix = argv.includes('--fix');
  const target = resolveTarget(argv);

  if (target.remote && !process.env.CLOUDFLARE_API_TOKEN) {
    console.warn('⚠  CLOUDFLARE_API_TOKEN is unset — wrangler --remote will fail to authenticate.');
  }
  if (target.label === 'production' && fix && !argv.includes('--allow-production')) {
    console.error(
      'Refusing to --fix PRODUCTION without --allow-production (real user content). Re-run with both flags if intended.',
    );
    return 1;
  }

  console.log(
    `Reconciling product counts on ${target.db}${target.remote ? ` (--env ${target.label}, remote)` : ' (local)'}…`,
  );
  const columns = retiredColumnsOf(target);
  let drift = evaluateDrift(runQuery(target, columns));

  if (drift.length > 0 && fix) {
    const ids = [...new Set(drift.map((d) => d.productId))];
    console.log(`Repairing ${ids.length} product(s) with --fix…`);
    applyFix(target, ids, columns);
    console.log(
      `Stamped updated_at on ${ids.length} product(s): the next search sync rewrites their records.`,
    );
    drift = evaluateDrift(runQuery(target, columns)); // re-check after repair
  }

  const driftedProducts = new Set(drift.map((d) => d.productId)).size;
  await emitDriftGauge(driftedProducts, target.label);

  if (drift.length === 0) {
    console.log('✓ No product-count drift.');
    return 0;
  }

  console.error(
    `✗ Product-count drift on ${driftedProducts} product(s) (${drift.length} field(s)):`,
  );
  for (const d of drift) {
    console.error(
      `  ${d.productId}  ${d.field}: stored=${fmt(d.stored)} expected=${fmt(d.expected)}`,
    );
  }
  if (!fix) {
    console.error('\nRepair (deliberate; never in CI) against the affected env:');
    console.error(
      `  RECONCILE_ENV=${target.label} CLOUDFLARE_API_TOKEN=… pnpm --filter @aeci/api db:reconcile-counts -- --fix`,
    );
    console.error('See docs/DATABASE_SCHEMA.md §11.2 and apps/api/src/lib/recompute-counts.ts.');
  }
  return 1;
}

// Entrypoint guard — importing this module (e.g. in tests) must not run main().
if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
