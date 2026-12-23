/**
 * reconcile-algolia-drift.ts: operator-invokable Algolia index-drift report and orphan
 * sweep for a deployed app database (AECI-266; §23.1 / CICD_PLAN §3.2). Postgres since
 * AECI-2636 (DRAFT for the AECI-2594 move).
 *
 * The orphan-removal RULE lives once in the DI'd core `src/lib/algolia-orphans.ts`
 * (`sweepAlgoliaOrphans`), the same core the 09:00 Worker drift cron runs. This script
 * is the CI/CLI CALLER. It builds the authoritative promoted-id SETS from the tier's
 * Postgres database, which a plain Node process reaches directly as the `readonly` role
 * through `scripts/lib/pg-script.ts`, then browses each Algolia index and deletes the
 * objects with no promoted row (the orphans the watermark sync structurally can't see
 * to delete).
 *
 * Drift (per entity) = promoted rows − objects in Algolia. Negative drift = orphans,
 * which this removes. Positive drift = records MISSING from the index. That is NOT this
 * tool's job; the report surfaces it. The 08:00 incremental sync repairs those only
 * while the row's own `updated_at` is inside that run's watermark window, so an older
 * record needs a full rebuild (`POST /api/reindex`) rather than another sync (AECI-789).
 *
 * **Or a watermark reset, which is cheaper than either (AECI-880).** Writing the epoch
 * sentinel into one entity's field of the `algolia_sync_watermark` row makes the next
 * 08:00 run sweep that entity's whole membership, without clearing the index. See
 * `db:algolia-reset-watermark` (`scripts/algolia-reset-watermark.ts`, AECI-1960) and
 * `docs/SEARCH_RANKING.md` §1.2.
 *
 * Default is a DRY-RUN (report only, delete nothing). `--apply` removes orphans; the
 * core's safety cap refuses an unexpectedly large purge unless `--force`.
 *
 * The database read needs `AECI_PG_URL_<TIER>_READONLY` (for example
 * `AECI_PG_URL_STAGING_READONLY`). The Algolia delete is the only write, and it goes to
 * Algolia, so the database role stays read-only even under `--apply`.
 *
 * Usage:
 *   # report-only (dry-run) against a deployed tier:
 *   ALGOLIA_APP_ID=… ALGOLIA_ADMIN_KEY=<per-env management key> AECI_PG_URL_STAGING_READONLY=… \
 *     pnpm --filter @aeci/api db:reconcile-algolia-drift -- --env staging
 *   # demo has its own database and demo_* indexes (AECI-2023):
 *   … pnpm --filter @aeci/api db:reconcile-algolia-drift -- --env demo
 *   # remove the orphans (deliberate):
 *   … pnpm --filter @aeci/api db:reconcile-algolia-drift -- --env staging --apply
 *   # large/intended purge that exceeds the safety cap:
 *   … --env staging --apply --force
 *   # production needs --allow-production for any run, a dry run included:
 *   … --env production --allow-production [--apply]
 *   # against the local database (`AECI_PG_URL_LOCAL_READONLY`). Reads staging_*
 *   # (AECI-1268); `--apply` is refused unless ALGOLIA_ALLOW_LOCAL_WRITES=true:
 *   pnpm --filter @aeci/api db:reconcile-algolia-drift -- --local
 *
 * Emits the gauges `aeci.algolia.index_drift` (signed, per entity, the existing §23.1
 * check) and `aeci.algolia.orphans_removed` (per entity) when POSTHOG_PROJECT_KEY is set,
 * mirroring the Worker `submitGauge` payload (that helper is ctx/Request-bound).
 */

import { DEFAULT_LOCALE, type AlgoliaEnv } from '@aeci/shared/algolia';
import { liveEvidencedPairSqlIf, liveIntegrationSqlIf } from '@aeci/shared/live-integration';
import { visibleProductSqlIf, visibleVendorSqlIf } from '@aeci/shared/listing-visibility';

import {
  createAlgoliaDeleteClient,
  createAlgoliaObjectIdClient,
  DEFAULT_SAFETY_CAP,
  formatOrphanTable,
  sweepAlgoliaOrphans,
  type OrphanSweepResult,
  type PromotedIdProvider,
} from '../src/lib/algolia-orphans';
import { algoliaWritesAllowed } from '../src/lib/algolia-write-guard';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import {
  describePgTarget,
  pgRows,
  pgTargetFor,
  productionRefusal,
  type PgQueryable,
  type PgTarget,
  type PgTier,
} from './lib/pg-script';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';

// ─── Authoritative promoted-id queries ───────────────────────────────────────
// Plain `SELECT id` — only the membership rule, no transforms (that's what keeps
// the orphan path ADR-0016-safe). The integration query reproduces the
// both-endpoints-promoted filter `algolia-sync` / `drizzleDriftCounter` use.
// AECI-1238: a hidden listing is in no id set. The column flags stay for the shared
// `*SqlIf` builders, but the Postgres baseline has every column, so the script passes
// true for each (the D1-era DDL probes for lagging migrations went with D1, AECI-2636).
export function productIdsSql(hiddenColumn = true): string {
  return `SELECT "id" AS id FROM "products" WHERE "promotion_status" = 'promoted' AND ${visibleProductSqlIf('"products"', hiddenColumn)};`;
}
export function vendorIdsSql(hiddenColumn = true): string {
  return `SELECT "id" AS id FROM "vendors" WHERE "promotion_status" = 'promoted' AND ${visibleVendorSqlIf('"vendors"', hiddenColumn)};`;
}
export const PRODUCT_IDS_SQL = productIdsSql();
export const VENDOR_IDS_SQL = vendorIdsSql();

/**
 * The `integrations` INDEX is fed by TWO tables (AECI-721 / §13.5 site 16), so this
 * set unions both arms. `UNION ALL`, not `UNION`: the ids are distinct by
 * construction (separate tables, uuid primary keys), and `UNION` would only buy a
 * needless sort.
 *
 * **Omitting an arm here is not a wrong number, it is a deletion.** This set is the
 * CLI's authoritative membership and `--apply` removes every index object outside
 * it — which is what AECI-789 fixed. Keep it byte-for-byte the rule
 * `drizzlePromotedIds` (`src/lib/algolia-drift-deps.ts`) and `buildIntegrationRequests`
 * (`src/lib/algolia-sync.ts`) apply; `src/lib/count-lockstep.spec.ts` runs this
 * exact string against the test database to hold the three together.
 *
 * Exported for that spec. The connector's own promotion is deliberately not a
 * condition — see `algolia-sync.ts` for why.
 *
 * Both arms are LIVE rows only: a retired `integrations` row (AECI-1010) or a
 * retired evidenced pair (AECI-1091) is not a member, so `--apply` removes its
 * record (`liveIntegrationSqlIf`, `liveEvidencedPairSqlIf`). The column flags default
 * to true. On Postgres every tier starts from one baseline, so no column can be missing.
 */
export function integrationIdsSql(
  columns: {
    integrations: boolean;
    evidencedPairs: boolean;
    productsHidden?: boolean;
    vetoed?: boolean;
  } = {
    integrations: true,
    evidencedPairs: true,
    productsHidden: true,
    vetoed: true,
  },
): string {
  return `SELECT i."id" AS id FROM "integrations" i
  WHERE i."source_product_id" IN (SELECT "id" FROM "products" WHERE "promotion_status" = 'promoted')
    AND i."target_product_id" IN (SELECT "id" FROM "products" WHERE "promotion_status" = 'promoted')
    AND ${liveIntegrationSqlIf('i', columns.integrations, columns.productsHidden ?? true, columns.vetoed ?? true)}
UNION ALL
SELECT cep."id" AS id FROM "connector_evidenced_pairs" cep
  WHERE cep."product_a_id" IN (SELECT "id" FROM "products" WHERE "promotion_status" = 'promoted')
    AND cep."product_b_id" IN (SELECT "id" FROM "products" WHERE "promotion_status" = 'promoted')
    AND ${liveEvidencedPairSqlIf('cep', columns.evidencedPairs, columns.productsHidden ?? true, columns.vetoed ?? true)};`;
}
export const INTEGRATION_IDS_SQL = integrationIdsSql();

// ─── Arg + target resolution ─────────────────────────────────────────────────

function readValueFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

export interface Target {
  /** Telemetry `env` dimension + display label. */
  label: string;
  /** The Postgres tier the promoted ids are read from. */
  tier: PgTier;
  /** True for a deployed tier, false for `--local`. */
  remote: boolean;
  /** The Algolia env whose index set (`<prefix>_<entity>`) is swept. */
  algoliaEnv: AlgoliaEnv;
}

export function resolveTarget(argv: string[]): Target {
  if (argv.includes('--local')) {
    // `development` folds onto staging_* since the preview tier retired (AECI-1268), so
    // `--local --apply` would delete staging objects that the thin local seed lacks.
    // `main` refuses that below.
    return { label: 'development', tier: 'local', remote: false, algoliaEnv: 'development' };
  }
  const env = (readValueFlag(argv, '--env') ?? process.env.RECONCILE_ENV ?? '').trim();
  // AECI-2023: demo has its own database and its own `demo_*` indexes.
  if (env !== 'staging' && env !== 'demo' && env !== 'production') {
    throw new Error(
      `Set --env staging|demo|production (or RECONCILE_ENV), or pass --local for the local database. Got: ${env || '(unset)'}.`,
    );
  }
  return { label: env, tier: env, remote: true, algoliaEnv: env };
}

/** The database target: the tier's read-only role. `--apply` writes only to Algolia. */
export function pgTargetOf(target: Target): PgTarget {
  return pgTargetFor(target.tier, 'readonly');
}

// ─── Postgres I/O ────────────────────────────────────────────────────────────

async function queryIds(client: PgQueryable, sql: string): Promise<Set<string>> {
  return new Set((await pgRows<{ id: string }>(client, sql)).map((r) => r.id));
}

/** A `PromotedIdProvider` over the tier's database (a Node process has no Worker
 *  binding, so it connects directly as the read-only role). */
export function pgPromotedIds(client: PgQueryable): PromotedIdProvider {
  return {
    productIds: () => queryIds(client, PRODUCT_IDS_SQL),
    vendorIds: () => queryIds(client, VENDOR_IDS_SQL),
    integrationIds: () => queryIds(client, INTEGRATION_IDS_SQL),
  };
}

// ─── PostHog ─────────────────────────────────────────────────────────────────

/**
 * POST the per-entity `aeci.algolia.index_drift` (signed `promoted − indexed`)
 * and `aeci.algolia.orphans_removed` gauges to the PostHog OTLP metrics intake.
 *
 * The shared `submitGauge` (`packages/shared/src/posthog.ts`) is bound to a
 * Worker `ctx`/`Request`, so the CLI posts directly with the same OTLP envelope.
 * `aeci.algolia.index_drift` is one of the twelve heartbeat series the AECI-647
 * liveness sweep watches (`observability/posthog/project-config.json`), so this
 * emit is load-bearing, not decorative — dropping it turns the `algolia-drift`
 * liveness check red.
 *
 * Auth is the publishable `phc_` project token (`POSTHOG_PROJECT_KEY`).
 * Best-effort: observability never fails the run.
 */
async function emitGauges(result: OrphanSweepResult, env: string): Promise<void> {
  const projectKey = process.env.POSTHOG_PROJECT_KEY;
  if (!projectKey) return;
  const host = (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/+$/, '');
  const timeUnixNano = `${Date.now() * 1_000_000}`;
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const point = (value: number, entity: string, indexName: string) => ({
    startTimeUnixNano: timeUnixNano,
    timeUnixNano,
    asDouble: value,
    attributes: [attr('source', 'reconcile'), attr('entity', entity), attr('index', indexName)],
  });
  const metrics = [
    {
      name: 'aeci.algolia.index_drift',
      gauge: {
        dataPoints: result.entities.map((e) =>
          point(e.promotedCount - e.indexCount, e.entity, e.indexName),
        ),
      },
    },
    {
      name: 'aeci.algolia.orphans_removed',
      gauge: {
        dataPoints: result.entities.map((e) => point(e.deleted, e.entity, e.indexName)),
      },
    },
  ];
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
        scopeMetrics: [{ scope: { name: 'aeci-worker' }, metrics }],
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

export interface DriftIo {
  /** An open database for the target (a spec passes the test database's). */
  sdb?: ScriptDb;
  env?: Readonly<Record<string, string | undefined>>;
}

export async function main(argv: string[], io: DriftIo = {}): Promise<number> {
  const apply = argv.includes('--apply');
  const force = argv.includes('--force');
  const locale = readValueFlag(argv, '--locale') ?? DEFAULT_LOCALE;
  const target = resolveTarget(argv);

  const appId = process.env.ALGOLIA_APP_ID;
  const apiKey = process.env.ALGOLIA_ADMIN_KEY;
  if (!appId || !apiKey) {
    // Graceful skip (exit 0) — matches algolia:apply-settings and keeps the
    // report-only CI step non-blocking when ALGOLIA_* are unset.
    console.warn(
      '⚠  ALGOLIA_APP_ID / ALGOLIA_ADMIN_KEY unset — skipping Algolia orphan sweep (no-op).',
    );
    return 0;
  }
  const refusal = productionRefusal(target.tier, argv.includes('--allow-production'));
  if (refusal) {
    console.error(`${refusal} (live search index)`);
    return 1;
  }
  if (
    !target.remote &&
    apply &&
    !algoliaWritesAllowed({
      ENV: 'development',
      ALGOLIA_ALLOW_LOCAL_WRITES: process.env.ALGOLIA_ALLOW_LOCAL_WRITES,
    })
  ) {
    console.error(
      'Refusing --local --apply: the local database is compared against staging_* (AECI-1268), so ' +
        'this would delete staging objects the local seed lacks. Dry-run is fine. Set ' +
        'ALGOLIA_ALLOW_LOCAL_WRITES=true only if you mean to write staging_*.',
    );
    return 1;
  }
  const pgTarget = pgTargetOf(target);
  console.log(
    `Algolia orphan sweep on ${describePgTarget(pgTarget)} (algolia env ${target.algoliaEnv}, locale ${locale}): ${
      apply ? (force ? 'APPLY --force' : 'APPLY') : 'dry-run'
    }…`,
  );

  const sdb =
    io.sdb ??
    (await openScriptDb(pgTarget, { env: io.env, applicationName: 'reconcile-algolia-drift' }));
  let result: OrphanSweepResult;
  try {
    result = await sweepAlgoliaOrphans(
      {
        ids: pgPromotedIds(sdb.client),
        browse: createAlgoliaObjectIdClient(appId, apiKey),
        remove: createAlgoliaDeleteClient({ appId, apiKey }),
      },
      {
        env: target.algoliaEnv,
        locale,
        apply,
        safetyCap: { ...DEFAULT_SAFETY_CAP, override: force },
      },
    );
  } finally {
    if (!io.sdb) await sdb.end();
  }

  console.log(formatOrphanTable(result));
  for (const e of result.entities) {
    if (e.orphanIds.length > 0) {
      console.log(`  ${e.indexName} orphan objectIDs: ${e.orphanIds.join(', ')}`);
    }
  }

  await emitGauges(result, target.label);

  const failed = result.entities.filter((e) => !e.ok);
  const capped = result.entities.filter((e) => e.skippedBySafetyCap);

  if (failed.length > 0) {
    console.error(
      `✗ ${failed.length} index(es) errored: ${failed.map((e) => `${e.indexName} (${e.error})`).join(', ')}`,
    );
    return 1;
  }
  if (capped.length > 0) {
    // Only reachable under --apply: the cap refused a large purge.
    console.error(
      `✗ ${capped.length} index(es) exceeded the safety cap (${capped.map((e) => e.indexName).join(', ')}). Re-run with --force if this purge is intended.`,
    );
    return 1;
  }
  if (result.totalOrphans === 0) {
    console.log('✓ No Algolia orphans — every index object maps to a promoted row.');
    return 0;
  }
  if (apply) {
    console.log(`✓ Removed ${result.totalDeleted} orphan object(s) across ${target.algoliaEnv}.`);
    return 0;
  }
  // Dry-run with orphans: report-only (exit 0 preserves the non-blocking CI
  // contract; the PostHog gauges + liveness sweep are the alert). Re-run with --apply.
  console.log(
    `Found ${result.totalOrphans} orphan object(s) (dry-run). Re-run with --apply to remove them.`,
  );
  return 0;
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
