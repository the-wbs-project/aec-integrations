/**
 * reconcile-product-counts.ts — denormalized product-count drift guard (AECI-104
 * successor; ADR 0016 / AECI-253). On Postgres since AECI-2636 (ADR 0065, DRAFT pending
 * the go ruling AECI-2600).
 *
 * The drift RULE lives once in `src/lib/recompute-counts.ts` (`diffProductCounts`
 * / `findProductCountDrift`). This script is the CI/CLI CALLER: it runs the
 * equivalent aggregation against a deployed database, over a direct `pg` connection as
 * a named role (`scripts/lib/pg-script.ts`), then compares stored vs recomputed and
 * reports. The report runs as the `readonly` role, `--fix` as `app`.
 *
 * Drift = a product whose stored `integration_count` / `review_count` /
 * `rating_*_avg` disagree with a recompute from the source `integrations` /
 * `reviews` rows — i.e. a write path mutated those without the post-batch
 * `recomputeProductCounts()` landing. That recompute is a separate write AFTER the
 * mutating batch commits (recompute-counts.ts header), so a brief lag is expected and
 * this scheduled guard is the backstop.
 *
 * Scheduled daily, report-only, against staging + production by
 * `.github/workflows/reconcile-counts.yml`.
 *
 * `--fix` recomputes the drifted products' aggregates and, in the same transaction, stamps
 * their `updated_at` (AECI-2299, {@link fixStatements}). The 08:00 Algolia sync reads
 * `updated_at` as its watermark, so the stamp is what makes it rewrite each repaired
 * product's search record. Without it the record kept ranking on the old count.
 *
 * Usage (the connection string comes from `AECI_PG_URL_<TIER>_<ROLE>`; production needs
 * `--allow-production` on every run, a report included):
 *   # report-only (exit 1 on drift), role readonly:
 *   RECONCILE_ENV=staging pnpm --filter @aeci/api db:reconcile-counts
 *   # repair in place (deliberate; NEVER in CI), role app:
 *   RECONCILE_ENV=staging pnpm --filter @aeci/api db:reconcile-counts -- --fix
 *   # against the local Postgres:
 *   pnpm --filter @aeci/api db:reconcile-counts -- --local
 *
 * Emits the PostHog gauge `aeci.product_counts.drift` (count of drifted products;
 * 0 on a clean run) when POSTHOG_PROJECT_KEY is set, mirroring the Worker
 * `submitGauge` OTLP payload (packages/shared/src/posthog.ts) since that helper
 * is ctx/Request-bound.
 */

import { liveEvidencedPairSqlIf, liveIntegrationSqlIf } from '@aeci/shared/live-integration';
import { effectiveReviewRatingSql } from '@aeci/shared/seed-reviews';

import {
  diffProductCounts,
  type ExpectedProductCounts,
  type ProductCountDrift,
  type StoredProductCounts,
} from '../src/lib/recompute-counts';
import { recountStatements } from '../src/lib/retract-product';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import {
  describePgTarget,
  pgRows,
  pgTargetFor,
  pgTransaction,
  pgUrlEnvVar,
  productionRefusal,
  type PgTier,
} from './lib/pg-script';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';

// ─── The delivered-edge count, as raw SQL ────────────────────────────────────
// `integration_count` counts DELIVERED edges regardless of which table holds them
// (`STAGE_1_5_SPEC.md` §13.5), so both expressions below sum two subqueries:
// `integrations` where the product is an endpoint, plus `connector_evidenced_pairs`
// where it is an endpoint in either canonical slot OR the connector (§12.5 option B).
//
// Both arms count LIVE rows only (`retired_at IS NULL`): the `integrations` arm since
// AECI-1010, the evidenced arm since AECI-1091.
//
// Each live filter takes a column flag (`liveIntegrationSqlIf`, `liveEvidencedPairSqlIf`).
// On D1 `main()` probed each tier's DDL for them, because production's migrations lagged
// `main`. On Postgres every tier starts from one baseline with every column, so `main()`
// passes the migrated set. The flags stay for the specs that pin the older shapes.
//
// These two are sites 2 and 3 of the lockstep list (`LOCKSTEP_SITES` in
// `src/lib/count-lockstep.spec.ts`, which executes both), and they are the pair
// with the sharpest failure mode. `reconcile-counts.yml` runs this script daily: miss
// them and it reports 100% drift every morning, and `--fix` SILENTLY REVERTS the new
// rule across the whole catalogue — the recompute writing the old answer back over
// the right one. Kept as raw SQL (not Drizzle), so any change here has to be made
// twice on purpose;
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

/** Map raw rows → the shared `diffProductCounts` rule. Exported for tests. */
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
  /** The database tier the script connects to (`scripts/lib/pg-script.ts`). */
  tier: PgTier;
}

const RECONCILE_TIERS = ['staging', 'demo', 'production'] as const;

function resolveTarget(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Target {
  if (argv.includes('--local')) {
    return { label: env.TELEMETRY_ENV ?? 'development', tier: 'local' };
  }
  const tier = (env.RECONCILE_ENV ?? '').trim();
  if (!(RECONCILE_TIERS as readonly string[]).includes(tier)) {
    throw new Error(
      `Set RECONCILE_ENV=${RECONCILE_TIERS.join('|')} (or pass --local for the local Postgres). Got: ${tier || '(unset)'}.`,
    );
  }
  return { label: tier, tier: tier as PgTier };
}

// ─── Postgres I/O ────────────────────────────────────────────────────────────

/** Every column the drift query names. On D1 the script probed each tier's DDL, because
 *  production's migrations lagged `main`. Postgres starts from one baseline migration
 *  that carries them all (ADR 0065), so there is nothing to probe. */
const COLUMNS = MIGRATED;

async function readDrift(sdb: ScriptDb): Promise<RawDriftRow[]> {
  return pgRows<RawDriftRow>(sdb.client, driftQuery(COLUMNS));
}

/** One transaction, so the recompute and its freshness stamp land together. */
async function applyFix(sdb: ScriptDb, productIds: string[]): Promise<void> {
  const statements = fixStatements(productIds, COLUMNS);
  if (statements.length === 0) return;
  await pgTransaction(sdb.client, async () => {
    for (const statement of statements) await sdb.client.query(statement);
  });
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
async function emitDriftGauge(
  value: number,
  env: string,
  vars: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const projectKey = vars.POSTHOG_PROJECT_KEY;
  if (!projectKey) return;
  const host = (vars.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/+$/, '');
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

export interface ReconcileIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connected database, for a spec. The script opens and ends its own otherwise. */
  sdb?: ScriptDb;
}

export async function main(argv: string[], io: ReconcileIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const fix = argv.includes('--fix');
  const target = resolveTarget(argv, env);
  // Every production connection needs the flag, a report-only run included. The daily
  // workflow passes it on purpose, and its report runs as the read-only role.
  const refusal = productionRefusal(target.tier, argv.includes('--allow-production'));
  if (refusal) {
    console.error(refusal);
    return 1;
  }
  const pgTarget = pgTargetFor(target.tier, fix ? 'app' : 'readonly');
  console.log(`Reconciling product counts on ${describePgTarget(pgTarget)}…`);

  const sdb =
    io.sdb ?? (await openScriptDb(pgTarget, { env, applicationName: 'reconcile-product-counts' }));
  let drift: ProductCountDrift[];
  try {
    drift = evaluateDrift(await readDrift(sdb));
    if (drift.length > 0 && fix) {
      const ids = [...new Set(drift.map((d) => d.productId))];
      console.log(`Repairing ${ids.length} product(s) with --fix…`);
      await applyFix(sdb, ids);
      console.log(
        `Stamped updated_at on ${ids.length} product(s): the next search sync rewrites their records.`,
      );
      drift = evaluateDrift(await readDrift(sdb)); // re-check after repair
    }
  } finally {
    if (!io.sdb) await sdb.end();
  }

  const driftedProducts = new Set(drift.map((d) => d.productId)).size;
  await emitDriftGauge(driftedProducts, target.label, env);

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
      `  RECONCILE_ENV=${target.label} pnpm --filter @aeci/api db:reconcile-counts -- --fix${target.tier === 'production' ? ' --allow-production' : ''}`,
    );
    console.error(
      `  It connects as the app role, so export ${pgUrlEnvVar(target.tier, 'app')} first.`,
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
