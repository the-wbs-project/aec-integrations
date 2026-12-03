/**
 * reconcile-algolia-drift.ts — operator-invokable Algolia index-drift report +
 * orphan sweep for a DEPLOYED D1 (AECI-266; §23.1 / CICD_PLAN §3.2).
 *
 * The orphan-removal RULE lives once in the DI'd core `src/lib/algolia-orphans.ts`
 * (`sweepAlgoliaOrphans`) — the same core the 09:00 Worker drift cron runs. This
 * script is the CI/CLI CALLER: it builds the authoritative promoted-id SETS from a
 * deployed D1 — which a plain Node process can only reach through
 * `wrangler d1 execute --remote`, not a Worker `env.DB` binding — then browses each
 * Algolia index and deletes the objects with no promoted D1 row (the orphans the
 * watermark sync structurally can't see to delete).
 *
 * Drift (per entity) = promoted-rows(D1) − objects(Algolia). Negative drift =
 * orphans → this removes them. Positive drift = records MISSING from the index →
 * NOT this tool's job; the report surfaces it. The 08:00 incremental sync repairs
 * those only while the row's own `updated_at` is inside that run's watermark
 * window, so an older record needs a full rebuild (the datatool's
 * `POST /api/reindex`) rather than another sync (AECI-789).
 *
 * **Or a watermark reset, which is cheaper than either (AECI-880).** Writing the
 * epoch sentinel into one entity's field of the `algolia_sync_watermark` row makes
 * the next 08:00 run sweep that entity's whole membership, without clearing the
 * index — so search keeps serving throughout, which `POST /api/reindex` cannot
 * promise. That is the right repair for a positive drift whose rows are simply
 * older than every window that has ever run. See `db:algolia-reset-watermark`
 * (`scripts/algolia-reset-watermark.ts`, AECI-1960) and `docs/SEARCH_RANKING.md` §1.2.
 *
 * Default is a DRY-RUN (report only, delete nothing). `--apply` removes orphans;
 * the core's safety cap refuses an unexpectedly large purge unless `--force`.
 *
 * Usage:
 *   # report-only (dry-run) against a deployed env — needs CLOUDFLARE_API_TOKEN + ALGOLIA_*:
 *   ALGOLIA_APP_ID=… ALGOLIA_ADMIN_KEY=<per-env management key> CLOUDFLARE_API_TOKEN=… \
 *     pnpm --filter @aeci/api db:reconcile-algolia-drift -- --env staging
 *   # demo has its own D1 and demo_* indexes (AECI-2023); no extra guard flag:
 *   … pnpm --filter @aeci/api db:reconcile-algolia-drift -- --env demo
 *   # remove the orphans (deliberate):
 *   … pnpm --filter @aeci/api db:reconcile-algolia-drift -- --env staging --apply
 *   # large/intended purge that exceeds the safety cap:
 *   … --env staging --apply --force
 *   # production --apply requires the extra guard flag:
 *   … --env production --apply --allow-production
 *   # against the seeded local D1 (no token; for testing the query). Reads
 *   # staging_* (AECI-1268); `--apply` is refused unless ALGOLIA_ALLOW_LOCAL_WRITES=true:
 *   pnpm --filter @aeci/api db:reconcile-algolia-drift -- --local
 *
 * Emits the gauges `aeci.algolia.index_drift` (signed, per entity — the existing
 * §23.1 check) and `aeci.algolia.orphans_removed` (per entity) when POSTHOG_PROJECT_KEY is
 * set, mirroring the Worker `submitGauge` payload (that helper is ctx/Request-bound).
 */

import { spawnSync } from 'node:child_process';

import { DEFAULT_LOCALE, type AlgoliaEnv } from '@aeci/shared/algolia';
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
  VENDORS_DDL_QUERY,
  visibleProductSqlIf,
  visibleVendorSqlIf,
} from '@aeci/shared/listing-visibility';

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

// ─── Authoritative promoted-id queries ───────────────────────────────────────
// Plain `SELECT id` — only the membership rule, no transforms (that's what keeps
// the orphan path ADR-0016-safe). The integration query reproduces the
// both-endpoints-promoted filter `algolia-sync` / `drizzleDriftCounter` use.
// AECI-1238: a hidden listing is in no id set. The column is DDL-probed per table,
// like `retired_at`: without migration `0113` no row is hidden.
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
 * exact string against the test D1 to hold the three together.
 *
 * Exported for that spec. The connector's own promotion is deliberately not a
 * condition — see `algolia-sync.ts` for why.
 *
 * Both arms are LIVE rows only: a retired `integrations` row (AECI-1010) or a
 * retired evidenced pair (AECI-1091) is not a member, so `--apply` removes its
 * record. Each filter is DDL-probed on its own table (`liveIntegrationSqlIf`,
 * `liveEvidencedPairSqlIf`): the CLI reaches deployed tiers whose migrations can lag,
 * and without the column no row of that table is retired.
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
  /** D1 database name (`wrangler.jsonc` `d1_databases[].database_name`). */
  db: string;
  /** Extra wrangler flags selecting local vs remote+env. */
  flags: string[];
  remote: boolean;
  /** The Algolia env whose index set (`<prefix>_<entity>`) is swept. */
  algoliaEnv: AlgoliaEnv;
}

export function resolveTarget(argv: string[]): Target {
  if (argv.includes('--local')) {
    // The local D1 keeps its local-only name. `development` folds onto staging_*
    // since the preview tier retired (AECI-1268), so `--local --apply` would delete
    // staging objects that the thin local seed lacks. `main` refuses that below.
    return {
      label: 'development',
      db: 'aeci-app-preview',
      flags: ['--local'],
      remote: false,
      algoliaEnv: 'development',
    };
  }
  const env = (readValueFlag(argv, '--env') ?? process.env.RECONCILE_ENV ?? '').trim();
  // AECI-2023: demo has its own D1 (`aeci-app-demo`) and its own `demo_*` indexes.
  // Only production needs `--allow-production` to apply (see `main`).
  if (env !== 'staging' && env !== 'demo' && env !== 'production') {
    throw new Error(
      `Set --env staging|demo|production (or RECONCILE_ENV), or pass --local for the seeded local D1. Got: ${env || '(unset)'}.`,
    );
  }
  return {
    label: env,
    db: `aeci-app-${env}`,
    flags: ['--env', env, '--remote'],
    remote: true,
    algoliaEnv: env,
  };
}

// ─── Wrangler I/O ────────────────────────────────────────────────────────────

interface D1ExecResult<T> {
  results: T[];
  success: boolean;
}

/** `wrangler d1 execute --json` prints `[{results, success, meta}, …]`; tolerate a
 *  leading banner by parsing from the first `[`. (Mirrors reconcile-product-counts.ts.) */
function parseWranglerJson<T>(stdout: string): D1ExecResult<T>[] {
  const start = stdout.indexOf('[');
  if (start === -1) throw new Error(`Unexpected wrangler output (no JSON):\n${stdout}`);
  return JSON.parse(stdout.slice(start)) as D1ExecResult<T>[];
}

function wranglerMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

const WRANGLER_HINT =
  'Run via pnpm so wrangler is on PATH:\n  pnpm --filter @aeci/api db:reconcile-algolia-drift';

function queryIds(target: Target, sql: string): Set<string> {
  return new Set(queryRows<{ id: string }>(target, sql).map((r) => r.id));
}

function queryRows<T>(target: Target, sql: string): T[] {
  const res = spawnSync(
    'wrangler',
    ['d1', 'execute', target.db, ...target.flags, '--json', '--command', sql],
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
      `Could not read promoted ids from D1 "${target.db}" (wrangler exit ${res.status}).\n${hint}\n\n${res.stderr}`,
    );
  }
  return parseWranglerJson<T>(res.stdout)[0]?.results ?? [];
}

/** Whether `hidden_at` exists on the target's table yet (AECI-1238, `0113`). An
 *  empty read throws ("could not check"). */
function hiddenColumnOn(target: Target, table: 'products' | 'vendors'): boolean {
  const ddl = queryRows<{ sql: string }>(
    target,
    table === 'products' ? PRODUCTS_DDL_QUERY : VENDORS_DDL_QUERY,
  );
  return ddlHasHiddenColumn(listingDdlOrThrow(ddl[0]?.sql, table));
}

/** A `PromotedIdProvider` backed by `wrangler d1 execute` (the deployed-D1 reach a
 *  Node process has, since there's no Worker `env.DB` binding here). */
function wranglerPromotedIds(target: Target): PromotedIdProvider {
  return {
    productIds: async () => queryIds(target, productIdsSql(hiddenColumnOn(target, 'products'))),
    vendorIds: async () => queryIds(target, vendorIdsSql(hiddenColumnOn(target, 'vendors'))),
    integrationIds: async () => {
      // AECI-1010 / AECI-1091: probe `retired_at` on each table first. An empty
      // read throws ("could not check").
      const ddl = queryRows<{ sql: string }>(target, INTEGRATIONS_DDL_QUERY);
      const pairsDdl = queryRows<{ sql: string }>(target, EVIDENCED_PAIRS_DDL_QUERY);
      return queryIds(
        target,
        integrationIdsSql({
          integrations: ddlHasRetiredColumn(integrationsDdlOrThrow(ddl[0]?.sql)),
          vetoed: ddlHasVetoedColumn(integrationsDdlOrThrow(ddl[0]?.sql)),
          evidencedPairs: ddlHasRetiredColumn(evidencedPairsDdlOrThrow(pairsDdl[0]?.sql)),
          productsHidden: hiddenColumnOn(target, 'products'),
        }),
      );
    },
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

export async function main(argv: string[]): Promise<number> {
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
  if (target.remote && !process.env.CLOUDFLARE_API_TOKEN) {
    console.warn('⚠  CLOUDFLARE_API_TOKEN is unset — wrangler --remote will fail to authenticate.');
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
      'Refusing --local --apply: the local D1 is compared against staging_* (AECI-1268), so ' +
        'this would delete staging objects the local seed lacks. Dry-run is fine. Set ' +
        'ALGOLIA_ALLOW_LOCAL_WRITES=true only if you mean to write staging_*.',
    );
    return 1;
  }
  if (target.label === 'production' && apply && !argv.includes('--allow-production')) {
    console.error(
      'Refusing to --apply against PRODUCTION without --allow-production (live search index). Re-run with both flags if intended.',
    );
    return 1;
  }

  console.log(
    `Algolia orphan sweep on ${target.db} (algolia env ${target.algoliaEnv}, locale ${locale})${
      target.remote ? `, remote --env ${target.label}` : ', local'
    } — ${apply ? (force ? 'APPLY --force' : 'APPLY') : 'dry-run'}…`,
  );

  const result = await sweepAlgoliaOrphans(
    {
      ids: wranglerPromotedIds(target),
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
    console.log('✓ No Algolia orphans — every index object maps to a promoted D1 row.');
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
