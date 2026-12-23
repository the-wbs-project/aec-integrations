/**
 * `GET /api/admin/system` (AECI-580 / P1.6, extended by AECI-583 / P3.1) against
 * the in-memory D1 harness.
 *
 * The centre of gravity is the AC's failure mode — **the screen must not report
 * "fine" for want of data** — and AECI-583 sharpened rather than relaxed it. `ok`
 * is now reachable, but only from a `job_runs` row that actually says so, which
 * makes the negative cases the load-bearing ones:
 *
 *   - with no `job_runs` rows the ten read `unknown`/`derived` exactly as they
 *     did in P1.6, and no row reports an outcome (the "a newly added cron must
 *     still render honestly" AC);
 *   - an OPEN row (`finished_at IS NULL`) reports `in_flight` with a null outcome
 *     **even when an outcome is stored**, so an interrupted run cannot render as
 *     `ok`;
 *   - a stored value the enum does not recognize reads as no-outcome, not as
 *     itself.
 *
 * The rest covers the `?recompute=1` contract (§13 D8), the single-drift-call
 * guarantee, the watermark + orphan-sweep reads, and the D1 size/row-count block.
 *
 * One caveat worth knowing before adding cases here: **this harness is
 * better-sqlite3, not D1**, and the two differ on limits. The row-count query hit
 * `SQLITE_MAX_COMPOUND_SELECT` (5 on D1, 500 here) during local verification —
 * green suite, 500 in the browser. The last case in the D1-footprint block guards
 * that by asserting query shape rather than result.
 */

import { AdminSystemResponseSchema, type AdminSystemResponse } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { jobRuns, products, statsCache, vendors } from '../db/schema';
import { HOME_STATS_REFRESHED_KEY } from '../lib/home-stats';
import type { Env } from '../env';
import type { AlgoliaIndexDrift } from '../lib/algolia-drift';
import { ALGOLIA_WATERMARK_KEY } from '../lib/algolia-sync';
import { CRON_JOBS, CRON_SCHEDULES } from '../lib/cron-schedules';
import { CHECKS as ALL_DQ_CHECKS } from '../lib/data-quality';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createAdminSystemHandler, type AdminSystemDeps } from './admin-system';

const NOW = new Date('2026-08-13T05:00:00.000Z');

/** Never hits the network: `logo_404` probes logo URLs with `fetch`. Every product
 *  in these fixtures is logo-less, but the seam is injected regardless so a
 *  future fixture change cannot start making real requests from a unit test. */
const NO_FETCH: typeof fetch = () =>
  Promise.reject(new Error('the data-quality logo probe must not reach the network in specs'));

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

function call(query = '', env: Env = TEST_ENV, deps: AdminSystemDeps = {}) {
  return buildAppWithHandler({
    method: 'get',
    path: '/api/admin/system',
    handler: createAdminSystemHandler(t.factory, {
      now: () => NOW,
      fetchImpl: NO_FETCH,
      // No Algolia credentials by default — `createDriftRunner`'s production
      // behaviour on local, and what the drift check reads as "skipped".
      driftRunnerFor: () => undefined,
      ...deps,
    }),
  }).request(`/api/admin/system${query}`, {}, env, fakeExecutionContext());
}

async function system(query = '', env?: Env, deps?: AdminSystemDeps): Promise<AdminSystemResponse> {
  const res = await call(query, env, deps);
  expect(res.status).toBe(200);
  return AdminSystemResponseSchema.parse(await res.json());
}

const codes = (body: AdminSystemResponse) => body.notes.map((n) => n.code);

/** Seed a §7.2 run row. Written through raw SQL so a spec can store a value the
 *  application layer would refuse — which is the point of the untrusted-input
 *  cases below. */
async function seedRun(
  job: string,
  startedAt: string,
  over: { finishedAt?: string; outcome?: string; detail?: unknown } = {},
) {
  await t.run(
    'INSERT INTO job_runs (job, started_at, finished_at, outcome, detail) VALUES (?, ?, ?, ?, ?)',
    job,
    startedAt,
    over.finishedAt ?? null,
    over.outcome ?? null,
    over.detail === undefined ? null : JSON.stringify(over.detail),
  );
}

const cron = (body: AdminSystemResponse, job: string) =>
  body.crons.find((r) => r.job === job) ?? expect.fail(`no cron row for ${job}`);

describe('GET /api/admin/system — cron liveness never reports a passing state', () => {
  it('returns all thirty-four crons as `unknown` on an empty database', async () => {
    const body = await system();

    expect(body.crons).toHaveLength(34);
    expect(body.crons.map((r) => r.job)).toEqual([
      'metrics-snapshot',
      'vendor-snapshot',
      'traffic-classify',
      'stripe-reconcile',
      'asn-registry',
      'd1-insights',
      'link-check',
      'retention-prune',
      'legal-retention-prune',
      'data-quality',
      'analytics-digest',
      'moderation-snapshot',
      'home-stats',
      'algolia-sync',
      'algolia-drift',
      'attestation-notify',
      'entitlement-expiry',
      'protest-reply-reminder',
      'legal-first-effective-notice',
      'gsc-inspect',
      'claim-owner-fallback',
      'request-confirmation-expiry',
      'vendor-claim-nudge',
      'brand-asset-removal',
      'acceptance-evidence-removal',
      'acceptance-chain',
      'search-ingest',
      'search-console-pages',
      'request-reconcile',
      'sitemap-rebuild',
      'plan-snapshot',
      'waf-poll',
      'indexnow-drain',
      'claim-stale-check',
    ]);
    for (const row of body.crons) {
      expect(row.source).toBe('unknown');
      expect(row.last_run_at).toBeNull();
      expect(row.last_outcome).toBeNull();
      expect(row.duration_ms).toBeNull();
      expect(row.derived_from).toBeNull();
      expect(row.run_state).toBeNull();
    }
  });

  it('reports NO outcome for a derived or unknown row, however seeded the database', async () => {
    await t.db.insert(statsCache).values([
      { key: 'home.total_products', value: 3, computedAt: '2026-08-13T01:00:00.000Z' },
      {
        key: ALGOLIA_WATERMARK_KEY,
        value: { product: '2026-08-13T02:00:00.000Z' },
        computedAt: '2026-08-13T02:00:00.000Z',
      },
    ]);

    const body = await system();
    // The P1.6 AC, and still the guard for "a newly added cron with no rows yet
    // must render honestly": with no `job_runs` rows nothing is knowable beyond
    // "it ran", and a derived stamp attests to the run, not to its success.
    expect(body.crons.every((r) => r.last_outcome === null)).toBe(true);
    expect(body.crons.some((r) => r.source === 'job_runs')).toBe(false);
  });

  it('carries `cron_liveness_unavailable` naming how many rows are unknown', async () => {
    const body = await system();
    const note = body.notes.find((n) => n.code === 'cron_liveness_unavailable');
    expect(note).toBeDefined();
    expect(note?.severity).toBe('warn');
    expect(note?.params).toEqual({ unknown: 34, total: 34 });
  });

  it('derives home-stats + algolia-sync from D1 once their artifacts exist, and leaves the other thirty-two unknown', async () => {
    await t.db.insert(statsCache).values([
      { key: 'home.total_products', value: 3, computedAt: '2026-08-13T01:00:00.000Z' },
      { key: 'home.total_vendors', value: 2, computedAt: '2026-08-13T01:05:00.000Z' },
      {
        key: ALGOLIA_WATERMARK_KEY,
        value: { product: '2026-08-13T02:00:00.000Z', vendor: '2026-08-13T02:00:00.000Z' },
        computedAt: '2026-08-13T02:30:00.000Z',
      },
    ]);

    const body = await system();
    const byJob = Object.fromEntries(body.crons.map((r) => [r.job, r]));

    expect(byJob['home-stats']).toMatchObject({
      source: 'derived',
      // MAX across the `home.*` rows only — the newer watermark row is not the
      // home-stats job's output (AECI-1509).
      last_run_at: '2026-08-13T01:05:00.000Z',
      last_outcome: null,
      derived_from: 'stats_cache.computed_at',
    });
    expect(byJob['algolia-sync']).toMatchObject({
      source: 'derived',
      last_run_at: '2026-08-13T02:30:00.000Z',
      last_outcome: null,
      derived_from: `stats_cache['${ALGOLIA_WATERMARK_KEY}'].computed_at`,
    });

    const stillUnknown = body.crons.filter((r) => r.source === 'unknown').map((r) => r.job);
    expect(stillUnknown).toEqual([
      'metrics-snapshot',
      'vendor-snapshot',
      'traffic-classify',
      'stripe-reconcile',
      'asn-registry',
      'd1-insights',
      'link-check',
      'retention-prune',
      'legal-retention-prune',
      'data-quality',
      'analytics-digest',
      'moderation-snapshot',
      'algolia-drift',
      'attestation-notify',
      'entitlement-expiry',
      'protest-reply-reminder',
      'legal-first-effective-notice',
      'gsc-inspect',
      'claim-owner-fallback',
      'request-confirmation-expiry',
      'vendor-claim-nudge',
      'brand-asset-removal',
      'acceptance-evidence-removal',
      'acceptance-chain',
      'search-ingest',
      'search-console-pages',
      'request-reconcile',
      'sitemap-rebuild',
      'plan-snapshot',
      'waf-poll',
      'indexnow-drain',
      'claim-stale-check',
    ]);
    expect(body.notes.find((n) => n.code === 'cron_liveness_unavailable')?.params).toEqual({
      unknown: 32,
      total: 34,
    });
  });

  it('keeps algolia-sync `unknown` when only the home-stats rows exist — an absent stamp is not evidence', async () => {
    await t.db
      .insert(statsCache)
      .values([{ key: 'home.total_products', value: 3, computedAt: '2026-08-13T01:00:00.000Z' }]);

    const body = await system();
    const byJob = Object.fromEntries(body.crons.map((r) => [r.job, r]));
    expect(byJob['home-stats'].source).toBe('derived');
    expect(byJob['algolia-sync']).toMatchObject({
      source: 'unknown',
      last_run_at: null,
      derived_from: null,
    });
  });

  it('reports each schedule from the same constants `scheduled.ts` dispatches on', async () => {
    const body = await system();
    for (const row of body.crons) {
      expect(row.schedule).toBe(CRON_SCHEDULES[row.job]);
    }
    // Spot-check the two the spec text names explicitly (§5.6).
    const byJob = Object.fromEntries(body.crons.map((r) => [r.job, r]));
    expect(byJob['data-quality'].schedule).toBe('0 4 * * *');
    expect(byJob['request-reconcile'].schedule).toBe('*/15 * * * *');
  });
});

describe('GET /api/admin/system — ?recompute=1 (§13 D8)', () => {
  it('omits both items by default when nothing has been stored yet', async () => {
    const body = await system();

    expect(body.recomputed).toBe(false);
    // Null because no 04:00 run has stored a result — not because the default
    // view refuses to show one. See the job_runs cases below.
    expect(body.data_quality).toBeNull();
    expect(body.algolia.drift).toBeNull();
    expect(codes(body)).toContain('requires_recompute');
  });

  it('tags a recomputed result as live, stamped with the request clock', async () => {
    const body = await system('?recompute=1');
    expect(body.data_quality).toMatchObject({
      source: 'live',
      computed_at: NOW.toISOString(),
    });
  });

  it('writes nothing while recomputing — the endpoint stays a pure read', async () => {
    await system('?recompute=1');

    // §6 / §13 D8: `?recompute=1` re-runs the checks but must not record a run.
    expect(await t.db.select().from(jobRuns)).toHaveLength(0);
  });

  it('runs every data-quality check when asked, in digest order', async () => {
    const body = await system('?recompute=1');

    expect(body.recomputed).toBe(true);
    expect(body.data_quality).not.toBeNull();
    expect(body.data_quality?.checks.map((c) => c.id)).toEqual([
      'products_without_vendor',
      // AECI-962 — a live taxonomy term with no description, the shape promote's
      // mint wrote until AECI-1048 removed it (AECI-926).
      'taxonomy_missing_description',
      // AECI-592 — one invariant guard, replacing the two unreachable status checks
      // (`ready_products_unpromoted` and `broken_integration_refs`).
      'promotion_status_invariant',
      'vendors_without_products',
      'reviews_missing_anonymized_at',
      'stale_stats_cache',
      'duplicate_vendors',
      'duplicate_products',
      // AECI-1056 — two indexable pages with one <title>, and pages on the default
      // meta description.
      'duplicate_page_titles',
      'default_meta_description',
      'logo_404',
      'algolia_index_drift',
      // AECI-1867 — unclaimed search records that still carry a logo.
      'algolia_unclaimed_logo',
      // AECI-1908 — vendor-maintained records no vendor owns.
      'maintained_by_without_owner',
      // AECI-1354 — the `verified` mirror against live licenses. The only mirror
      // check since AECI-1375 retired `entitlement_mirror_drift`.
      'license_mirror_drift',
      // AECI-2259: cached product and pair API reads against a fresh build.
      'api_cache_drift',
      // AECI-2257: stored taxonomy term counts against a live recompute.
      'taxonomy_count_drift',
      // AECI-1614: the public "until {date}" mirrors.
      'plan_end_mirror_drift',
      // AECI-1623: an open suspension or a refund waiting on the operator.
      'vendor_suspension_past_window',
      'termination_refund_unsettled',
      // AECI-868 / AECI-876 — the two telemetry tripwires, last in digest order.
      // They watch the two independent paths Cloudflare context reaches D1 by:
      // the SSR arrival write (`page_views`) and the lead-capture write
      // (`mailing_list`).
      'arrival_cf_coverage',
      'retired_integration_unclaimed',
      'vetoed_at_mismatch',
      'vendor_integration_unclaimed',
      'landing_cf_coverage',
      // AECI-1418 — the review app does not know a vendor we sent.
      'ownership_sync_unknown_vendor',
      // AECI-1238 — a product on the public site under a hidden vendor.
      'product_live_under_hidden_vendor',
      // AECI-1238 — a value under review past its decision window, no status reply.
      'field_hide_decision_overdue',
      // AECI-2270 — a "not offered" pair AECi holds still live past its retract-by date.
      'pair_contest_retraction_overdue',
      // AECI-1689 — an upcoming agreement version due within 30 days with no publish.
      'legal_agreement_unpublished',
      // AECI-1689 review — a published agreement row whose date the entry no longer names.
      'legal_agreement_date_moved',
      // AECI-1914 — acceptances and grants of a deleted vendor with no deletion record.
      'acceptance_without_retention_date',
      // AECI-1621 — a plan-change ranking snapshot unwritten 24 hours after it was due.
      'plan_snapshot_overdue',
      // AECI-1944 — a counter-notice overdue, in its restore window, or not forwarded.
      'dmca_restore_due',
      // AECI-1455 — the review app's mirror of an owned vendor differs from the live
      // record. Skipped here: the test env sets no ownership receiver.
      'review_mirror_drift',
      // AECI-1715 — the browser report tripwire. Skipped here: the test env sets no
      // BROWSER_EVIDENCE_ENABLED.
      'browser_evidence_coverage',
      // AECI-762 — no AI crawler row for three closed days on a tier that had them.
      'ai_crawler_rows_absent',
      // AECI-936 — the Google per-page pull: no Sunday run, stale data, a hole.
      'search_console_pull_missed',
      'search_console_stale',
      'search_console_gaps',
      // AECI-940 — the daily outbound click export: stale, or a day missing.
      'outbound_clicks_stale',
      'outbound_clicks_gaps',
      // AECI-1060 — the weekly outbound dead-link check; empty until it has run.
      'outbound_links_dead',
      'outbound_links_unverifiable',
    ]);
    expect(codes(body)).not.toContain('requires_recompute');
  });

  it('reports a check with findings as failing, and a skipped check as NOT failing', async () => {
    // A vendor with no products trips `vendors_without_products`; nothing trips the
    // rest. `algolia_index_drift` is skipped (no Algolia credentials) and must not
    // inflate `failing`.
    await t.db
      .insert(vendors)
      // The description keeps it off `default_meta_description` (AECI-1056), so one
      // check fails, not two.
      .values({
        slug: 'orphan-co',
        companyName: 'Orphan Co',
        description: 'A vendor with no products yet.',
        promotionStatus: 'promoted',
      });

    const body = await system('?recompute=1');
    const byId = Object.fromEntries((body.data_quality?.checks ?? []).map((c) => [c.id, c]));

    expect(byId['vendors_without_products']).toMatchObject({ count: 1, severity: 'warn' });
    expect(byId['vendors_without_products'].sample).toEqual(['Orphan Co (orphan-co)']);
    // AECI-1951: the sample links to the record on the wire.
    expect(byId['vendors_without_products'].sample_links).toEqual([
      expect.stringMatching(/^\/admin\/vendors\/[^/]+$/),
    ]);
    expect(byId['algolia_index_drift'].skipped).toBe(true);
    expect(body.data_quality?.failing).toBe(1);
  });

  it('reports a clean check as count 0 rather than omitting it — the UI renders that as passing', async () => {
    const body = await system('?recompute=1');
    const byId = Object.fromEntries((body.data_quality?.checks ?? []).map((c) => [c.id, c]));

    expect(byId['products_without_vendor']).toMatchObject({ count: 0, sample: [] });
    expect(byId['products_without_vendor'].error).toBeUndefined();
    expect(byId['products_without_vendor'].skipped).toBeUndefined();
    expect(body.data_quality?.failing).toBe(0);
  });

  it('invokes the Algolia drift runner exactly ONCE — the check and the drift panel share it', async () => {
    const rows: AlgoliaIndexDrift[] = [
      { entity: 'products', indexName: 'aeci_preview_products', database: 5, algolia: 4, drift: 1 },
      { entity: 'vendors', indexName: 'aeci_preview_vendors', database: 2, algolia: 2, drift: 0 },
    ];
    const runDrift = vi.fn(() => Promise.resolve(rows));

    const body = await system('?recompute=1', TEST_ENV, { driftRunnerFor: () => runDrift });

    expect(runDrift).toHaveBeenCalledTimes(1);
    expect(body.algolia.drift).toEqual({
      drifted: 1,
      indexes: [
        {
          entity: 'products',
          index_name: 'aeci_preview_products',
          database: 5,
          algolia: 4,
          drift: 1,
        },
        {
          entity: 'vendors',
          index_name: 'aeci_preview_vendors',
          database: 2,
          algolia: 2,
          drift: 0,
        },
      ],
    });
    // The same numbers reach `algolia_index_drift`, from the same single call.
    const drift = body.data_quality?.checks.find((c) => c.id === 'algolia_index_drift');
    expect(drift?.count).toBe(1);
    expect(drift?.skipped).toBeUndefined();
  });

  it('notes absent Algolia credentials rather than reporting zero drift', async () => {
    const body = await system('?recompute=1');
    expect(body.algolia.drift).toBeNull();
    expect(codes(body)).toContain('algolia_credentials_absent');
  });

  it('reports drift as unknown (null) when the drift call throws, without 500-ing the screen', async () => {
    const runDrift = vi.fn(() => Promise.reject(new Error('algolia unreachable')));

    const body = await system('?recompute=1', TEST_ENV, { driftRunnerFor: () => runDrift });

    expect(body.algolia.drift).toBeNull();
    // The real cause rides the errored check, so no misleading credentials note.
    expect(codes(body)).not.toContain('algolia_credentials_absent');
    expect(body.data_quality?.checks.find((c) => c.id === 'algolia_index_drift')?.error).toContain(
      'algolia unreachable',
    );
  });
});

describe('GET /api/admin/system — Algolia state', () => {
  it('returns a null watermark when the sync has never run', async () => {
    const body = await system();
    expect(body.algolia.watermark).toBeNull();
  });

  it('returns the per-entity watermark and the row stamp', async () => {
    await t.db.insert(statsCache).values({
      key: ALGOLIA_WATERMARK_KEY,
      value: {
        vendor: '2026-08-13T02:00:00.000Z',
        product: '2026-08-13T02:00:00.000Z',
        integration: '2026-08-12T02:00:00.000Z',
      },
      computedAt: '2026-08-13T02:30:00.000Z',
    });

    const body = await system();
    expect(body.algolia.watermark).toEqual({
      computed_at: '2026-08-13T02:30:00.000Z',
      entities: [
        { entity: 'integration', watermark: '2026-08-12T02:00:00.000Z' },
        { entity: 'product', watermark: '2026-08-13T02:00:00.000Z' },
        { entity: 'vendor', watermark: '2026-08-13T02:00:00.000Z' },
      ],
    });
  });

  it('reports the orphan sweep as unrecorded — with no note — when no drift run has stored one', async () => {
    const body = await system('?recompute=1');
    // Null means "no record", never "clean". The old `orphan_sweep_not_persisted`
    // note is gone: since AECI-583 the sweep IS persisted, so claiming otherwise
    // would be false.
    expect(body.algolia.orphan_sweep).toBeNull();
    expect(codes(body)).not.toContain('orphan_sweep_not_persisted');
  });

  it('renders the sweep stored by the last 09:00 drift run', async () => {
    await seedRun('algolia-drift', '2026-08-13T09:00:00.000Z', {
      finishedAt: '2026-08-13T09:00:30.000Z',
      outcome: 'ok',
      detail: {
        job: 'algolia-drift',
        report: { ran: true, drifted: [] },
        sweep: {
          ran: true,
          ok: true,
          totalOrphans: 7,
          totalDeleted: 5,
          entities: [
            {
              entity: 'products',
              indexName: 'aeci_products',
              indexCount: 100,
              promotedCount: 95,
              orphans: 5,
              deleted: 5,
              skippedBySafetyCap: false,
              ok: true,
            },
            {
              entity: 'vendors',
              indexName: 'aeci_vendors',
              indexCount: 50,
              promotedCount: 48,
              orphans: 2,
              deleted: 0,
              skippedBySafetyCap: true,
              ok: true,
            },
          ],
        },
      },
    });

    const body = await system();
    expect(body.algolia.orphan_sweep).toMatchObject({
      ran_at: '2026-08-13T09:00:30.000Z',
      ok: true,
      total_orphans: 7,
      total_deleted: 5,
      // The `--force` signal an operator acts on.
      capped: 1,
    });
    expect(body.algolia.orphan_sweep?.indexes[1]).toMatchObject({
      index_name: 'aeci_vendors',
      orphans: 2,
      deleted: 0,
      skipped_by_safety_cap: true,
    });
  });

  it('reports a sweep that crashed as unrecorded rather than as a clean one', async () => {
    await seedRun('algolia-drift', '2026-08-13T09:00:00.000Z', {
      finishedAt: '2026-08-13T09:00:05.000Z',
      outcome: 'failed',
      detail: {
        job: 'algolia-drift',
        report: { ran: true, drifted: [] },
        sweep: { ran: false, reason: 'browse failed' },
      },
    });

    expect((await system()).algolia.orphan_sweep).toBeNull();
  });

  it('omits an unparseable sweep payload and says so, rather than reporting it in part', async () => {
    await seedRun('algolia-drift', '2026-08-13T09:00:00.000Z', {
      finishedAt: '2026-08-13T09:00:05.000Z',
      outcome: 'ok',
      detail: { job: 'algolia-drift', report: { ran: true, drifted: [] }, sweep: { ran: true } },
    });

    const body = await system();
    expect(body.algolia.orphan_sweep).toBeNull();
    expect(codes(body)).toContain('stored_result_unreadable');
  });
});

describe('GET /api/admin/system — data quality served from the last stored run', () => {
  const CHECKS = [
    {
      id: 'promotion_status_invariant',
      label: "Catalog rows not at promotion_status='promoted'",
      severity: 'error',
      count: 2,
      sample: ['a'],
    },
    { id: 'logo_404', label: 'Logo 404s', severity: 'warn', count: 0, sample: [], skipped: true },
  ];

  const seedDq = async (startedAt: string, finishedAt: string, checks: unknown = CHECKS) =>
    await seedRun('data-quality', startedAt, {
      finishedAt,
      outcome: 'failed',
      detail: { job: 'data-quality', durationMs: 900, checks, email: 'sent' },
    });

  it('replays the stored result on the DEFAULT view, under the run’s own timestamp', async () => {
    await seedDq('2026-08-13T04:00:00.000Z', '2026-08-13T04:01:00.000Z');

    const body = await system();
    expect(body.data_quality).toMatchObject({
      source: 'job_runs',
      // The run's finish stamp, NOT the response's `generated_at` — a stored
      // result shown under the response clock claims a freshness it lacks.
      computed_at: '2026-08-13T04:01:00.000Z',
      failing: 1,
    });
    expect(body.data_quality?.checks.map((c) => c.id)).toEqual([
      'promotion_status_invariant',
      'logo_404',
    ]);
    expect(body.generated_at).toBe(NOW.toISOString());
  });

  it('counts findings and errors as failing, and a skipped check as not', async () => {
    await seedDq('2026-08-13T04:00:00.000Z', '2026-08-13T04:01:00.000Z');
    // One check with findings, one skipped → exactly one failing.
    expect((await system()).data_quality?.failing).toBe(1);
  });

  it('keeps yesterday’s result visible while today’s run is still in flight', async () => {
    await seedDq('2026-08-12T04:00:00.000Z', '2026-08-12T04:01:00.000Z');
    await seedRun('data-quality', '2026-08-13T04:00:00.000Z');

    // Blanking a good result for the few minutes the cron is running would be a
    // worse lie than showing it with its stamp.
    expect((await system()).data_quality?.computed_at).toBe('2026-08-12T04:01:00.000Z');
  });

  it('is superseded by ?recompute=1', async () => {
    await seedDq('2026-08-13T04:00:00.000Z', '2026-08-13T04:01:00.000Z');

    const body = await system('?recompute=1');
    expect(body.data_quality?.source).toBe('live');
    expect(body.data_quality?.checks).toHaveLength(ALL_DQ_CHECKS.length);
  });

  it.each([
    ['a non-array payload', { not: 'an array' }],
    ['an empty result set', []],
    ['rows that are not checks', [{ id: 'x' }]],
  ])('omits %s entirely and says so, rather than reporting it in part', async (_label, checks) => {
    await seedDq('2026-08-13T04:00:00.000Z', '2026-08-13T04:01:00.000Z', checks);

    const body = await system();
    expect(body.data_quality).toBeNull();
    expect(codes(body)).toContain('stored_result_unreadable');
  });
});

describe('GET /api/admin/system — cron liveness from job_runs (§7.2 / AECI-583)', () => {
  it('reports a completed run with its outcome and duration', async () => {
    await seedRun('waf-poll', '2026-08-13T04:00:00.000Z', {
      finishedAt: '2026-08-13T04:00:02.500Z',
      outcome: 'ok',
    });

    const row = cron(await system(), 'waf-poll');
    expect(row).toMatchObject({
      source: 'job_runs',
      last_run_at: '2026-08-13T04:00:00.000Z',
      last_outcome: 'ok',
      duration_ms: 2500,
      derived_from: null,
      run_state: 'complete',
    });
  });

  it('beats the derived fallback — a real record always wins over an inference', async () => {
    await t.db.insert(statsCache).values({
      key: 'home.total_products',
      value: 3,
      computedAt: '2026-08-13T01:00:00.000Z',
    });
    await seedRun('home-stats', '2026-08-13T07:00:00.000Z', {
      finishedAt: '2026-08-13T07:00:01.000Z',
      outcome: 'failed',
    });

    const row = cron(await system(), 'home-stats');
    expect(row.source).toBe('job_runs');
    expect(row.last_run_at).toBe('2026-08-13T07:00:00.000Z');
    expect(row.derived_from).toBeNull();
    expect(row.last_outcome).toBe('failed');
  });

  it('keeps the derived fallback for a job that has not run since instrumentation shipped', async () => {
    await t.db.insert(statsCache).values({
      key: 'home.total_products',
      value: 3,
      computedAt: '2026-08-13T01:00:00.000Z',
    });
    await seedRun('waf-poll', '2026-08-13T04:00:00.000Z', {
      finishedAt: '2026-08-13T04:00:01.000Z',
      outcome: 'ok',
    });

    // Only `waf-poll` has a row; `home-stats` must still show its inference
    // rather than regressing to "unknown".
    expect(cron(await system(), 'home-stats')).toMatchObject({
      source: 'derived',
      derived_from: 'stats_cache.computed_at',
    });
  });

  it('renders an unfinished run as in flight, never as ok', async () => {
    await seedRun('data-quality', '2026-08-13T04:00:00.000Z');

    const row = cron(await system(), 'data-quality');
    expect(row).toMatchObject({
      source: 'job_runs',
      last_run_at: '2026-08-13T04:00:00.000Z',
      last_outcome: null,
      duration_ms: null,
      run_state: 'in_flight',
    });
  });

  it('refuses an outcome on an OPEN row even when one is stored', async () => {
    // A row can only be written this way by something other than `withJobRun`.
    // The guard is structural precisely so it does not depend on the writer.
    await seedRun('data-quality', '2026-08-13T04:00:00.000Z', { outcome: 'ok' });

    const row = cron(await system(), 'data-quality');
    expect(row.last_outcome).toBeNull();
    expect(row.run_state).toBe('in_flight');
  });

  it('reads an unrecognized stored outcome as no outcome', async () => {
    // The CHECK constraint refuses this value today, so suspend it to reach the
    // read-side guard. Belt and braces on purpose: the column and the wire enum
    // are two vocabularies that a future migration could let drift, and the
    // screen must degrade to "no outcome" rather than emit an unvalidatable one.
    // On Postgres: drop the CHECK, seed, and put it back `NOT VALID`, so it holds for
    // new rows and leaves this one alone (SQLite's `ignore_check_constraints`).
    await t.run('ALTER TABLE job_runs DROP CONSTRAINT job_runs_outcome_check');
    try {
      await seedRun('waf-poll', '2026-08-13T04:00:00.000Z', {
        finishedAt: '2026-08-13T04:00:01.000Z',
        outcome: 'partial',
      });
    } finally {
      await t.run(
        "ALTER TABLE job_runs ADD CONSTRAINT job_runs_outcome_check CHECK (outcome IN ('ok', 'failed', 'skipped')) NOT VALID",
      );
    }

    const row = cron(await system(), 'waf-poll');
    expect(row.last_outcome).toBeNull();
    expect(row.run_state).toBe('complete');
  });

  it('falls back to unknown — and still validates — when a stored stamp is not a date', async () => {
    await seedRun('waf-poll', 'yesterday-ish', { finishedAt: 'x', outcome: 'ok' });

    // `system()` parses through `AdminSystemResponseSchema`, so this failing to
    // validate IS the assertion: a bad stamp must never reach the wire.
    expect(cron(await system(), 'waf-poll')).toMatchObject({
      source: 'unknown',
      last_run_at: null,
    });
  });

  it('reports the newest run when a job has several', async () => {
    await seedRun('waf-poll', '2026-08-13T02:00:00.000Z', {
      finishedAt: '2026-08-13T02:00:01.000Z',
      outcome: 'failed',
    });
    await seedRun('waf-poll', '2026-08-13T04:00:00.000Z', {
      finishedAt: '2026-08-13T04:00:01.000Z',
      outcome: 'ok',
    });
    await seedRun('waf-poll', '2026-08-13T03:00:00.000Z', {
      finishedAt: '2026-08-13T03:00:01.000Z',
      outcome: 'failed',
    });

    expect(cron(await system(), 'waf-poll').last_outcome).toBe('ok');
  });

  it('drops the cron_liveness_unavailable note once every job has a row', async () => {
    // Driven off CRON_JOBS rather than a second hand-written list: this test's
    // whole claim is "every job has a row", and a literal here would silently stop
    // covering the eleventh cron the day one is added.
    for (const job of CRON_JOBS) {
      await seedRun(job, '2026-08-13T04:00:00.000Z', {
        finishedAt: '2026-08-13T04:00:01.000Z',
        outcome: 'ok',
      });
    }

    const body = await system();
    expect(codes(body)).not.toContain('cron_liveness_unavailable');
    expect(body.crons.every((r) => r.source === 'job_runs')).toBe(true);
  });

  it('never scans job_runs — every read is a bounded per-job seek', async () => {
    // The read must not grow with the table: retention is 90 days and the */15
    // reconcile alone writes ~9k rows into that window. Assert query SHAPE, since
    // the harness would happily scan without complaint (cf. the compound-SELECT
    // note in this file's header).
    const seen: string[] = [];
    const stop = t.onStatement((sql) => {
      // Only the liveness reads. `tableCounts` legitimately selects `count(*)
      // FROM "job_runs"` too — it enumerates every user table — and that one IS
      // a UNION, chunked at D1's compound-SELECT limit.
      if (/from\s+"?job_runs"?/i.test(sql) && !/count\(\*\)/i.test(sql)) seen.push(sql);
    });

    await system();
    stop();

    expect(seen.length).toBeGreaterThan(0);
    for (const sql of seen) {
      expect(sql.toLowerCase()).toContain('limit');
      expect(sql.toLowerCase()).not.toContain('union');
    }
  });
});

describe('GET /api/admin/system — D1 footprint', () => {
  it('counts every user table and excludes SQLite/D1 internals + the migration ledger', async () => {
    await t.db.insert(vendors).values([
      { slug: 'a-co', companyName: 'A Co', promotionStatus: 'promoted' },
      { slug: 'b-co', companyName: 'B Co', promotionStatus: 'promoted' },
    ]);
    await t.db
      .insert(products)
      .values({ slug: 'a-app', name: 'A App', promotionStatus: 'promoted' });

    const body = await system();
    const byTable = Object.fromEntries(body.database.tables.map((r) => [r.table, r.rows]));

    expect(byTable['vendors']).toBe(2);
    expect(byTable['products']).toBe(1);
    expect(byTable['reviews']).toBe(0);
    expect(Object.keys(byTable)).not.toContain('d1_migrations');
    expect(Object.keys(byTable).some((n) => n.startsWith('sqlite_'))).toBe(false);
    expect(Object.keys(byTable).some((n) => n.startsWith('_cf_'))).toBe(false);
  });

  // AECI-1484: the default load reads `page_views` and `audit_log` from an estimate
  // rather than a `COUNT(*)` that walks the whole table. On Postgres the estimate is the
  // planner's `pg_class.reltuples` as of the last `ANALYZE` (`tableRowEstimate`), so the
  // specs `ANALYZE` where the old ones relied on the rowid range. It matches the count
  // once analyzed, a delete shows only at the next `ANALYZE`, and only `?recompute=1`
  // counts the two tables.
  describe('estimated big tables (AECI-1484)', () => {
    async function seedBigTables(): Promise<void> {
      const pv = 'INSERT INTO page_views (path, created_at) VALUES (?, ?)';
      for (let i = 0; i < 6; i++) await t.run(pv, `/p/${i}`, `2026-10-0${i + 1}T00:00:00.000Z`);
      const al =
        "INSERT INTO audit_log (id, actor_type, action, created_at) VALUES (?, 'system', 'x.y', ?)";
      for (let i = 0; i < 4; i++) {
        await t.run(
          al,
          `00000000-0000-4000-8000-00000000090${i}`,
          `2026-10-0${i + 1}T00:00:00.000Z`,
        );
      }
    }
    /** What autovacuum does on a deployed tier: refresh the planner's row counts. */
    const analyze = () => t.exec('ANALYZE page_views; ANALYZE audit_log');
    const rowFor = (body: AdminSystemResponse, table: string) =>
      body.database.tables.find((r) => r.table === table);

    it('marks both as estimated and matches the true count once analyzed', async () => {
      await seedBigTables();
      await analyze();
      const body = await system();
      expect(rowFor(body, 'page_views')).toEqual({ table: 'page_views', rows: 6, estimated: true });
      expect(rowFor(body, 'audit_log')).toEqual({ table: 'audit_log', rows: 4, estimated: true });
      // Every other table is counted and carries no marker.
      expect(body.database.tables.filter((r) => r.estimated).map((r) => r.table)).toEqual([
        'audit_log',
        'page_views',
      ]);
    });

    it('matches the count after an oldest-first prune, once analyzed', async () => {
      await seedBigTables();
      await t.exec("DELETE FROM page_views WHERE created_at < '2026-10-03'");
      await analyze();
      expect(rowFor(await system(), 'page_views')?.rows).toBe(4);
    });

    it('reads 0 for an empty table, not null', async () => {
      // The reset DELETEs rows but keeps the planner's counts, so analyze the empty tables.
      await analyze();
      const body = await system();
      expect(rowFor(body, 'page_views')).toEqual({ table: 'page_views', rows: 0, estimated: true });
      expect(rowFor(body, 'audit_log')).toEqual({ table: 'audit_log', rows: 0, estimated: true });
    });

    it('lags a delete until the next ANALYZE; ?recompute=1 counts exactly, unmarked', async () => {
      await seedBigTables();
      await analyze();
      await t.exec("DELETE FROM page_views WHERE path = '/p/2'");
      expect(rowFor(await system(), 'page_views')?.rows).toBe(6);
      const exact = await system('?recompute=1');
      expect(rowFor(exact, 'page_views')).toEqual({ table: 'page_views', rows: 5 });
      expect(rowFor(exact, 'audit_log')).toEqual({ table: 'audit_log', rows: 4 });
      expect(exact.database.tables.some((r) => r.estimated)).toBe(false);
    });

    it('issues no COUNT(*) over either table on the default load', async () => {
      const statements: string[] = [];
      const stop = t.onStatement((query) => statements.push(query));
      try {
        await system();
      } finally {
        stop();
      }
      const counted = statements.join('\n');
      expect(counted).not.toMatch(/COUNT\(\*\) AS n, 0 AS e FROM "page_views"/);
      expect(counted).not.toMatch(/COUNT\(\*\) AS n, 0 AS e FROM "audit_log"/);
      expect(counted).toContain("FROM pg_class WHERE oid = to_regclass('page_views')");
    });
  });

  it('name-orders the tables', async () => {
    const names = (await system()).database.tables.map((r) => r.table);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it('reports size as unknown rather than estimating it when D1 does not supply one', async () => {
    // better-sqlite3's `run()` returns no `meta.size_after`, which is exactly the
    // production "unknowable" branch.
    expect((await system()).database.size_bytes).toBeNull();
  });

  it('reports the size D1 supplies', async () => {
    const body = await system('', TEST_ENV, { dbSizeProbe: () => Promise.resolve(19_030_016) });
    expect(body.database.size_bytes).toBe(19_030_016);
  });

  /**
   * Regression guard for a limit this harness CANNOT reproduce.
   *
   * D1 compiles SQLite with `SQLITE_MAX_COMPOUND_SELECT = 5`; better-sqlite3
   * ships the stock 500. A single 28-term `UNION ALL` therefore passes every
   * assertion above and 500s on the first real request with `D1_ERROR: too many
   * terms in compound SELECT` — which is exactly what happened during AECI-580's
   * local verification. Since the failure is invisible to the engine these specs
   * run on, assert the query SHAPE instead of the result.
   */
  it('never emits a compound SELECT wider than D1 allows (5 terms)', async () => {
    const statements: string[] = [];
    const stop = t.onStatement((query) => statements.push(query));

    try {
      const body = await system();
      // The fixture DB really does have enough tables for this to matter.
      expect(body.database.tables.length).toBeGreaterThan(5);

      const unions = statements.filter((s) => s.includes('UNION ALL'));
      expect(unions.length).toBeGreaterThan(1); // i.e. it chunked rather than emitting one wide union
      for (const s of unions) {
        // n terms == n-1 `UNION ALL` separators.
        expect(s.split('UNION ALL').length).toBeLessThanOrEqual(5);
      }
    } finally {
      stop();
    }
  });
});

describe('GET /api/admin/system — version + freshness', () => {
  it('reports the API Worker build vars', async () => {
    const env = {
      ENV: 'staging',
      COMMIT_SHA: 'abc1234',
      DEPLOYED_AT: '2026-08-13T04:00:00.000Z',
    } as Env;

    const body = await system('', env);
    expect(body.version).toEqual({
      sha: 'abc1234',
      deployed_at: '2026-08-13T04:00:00.000Z',
      environment: 'staging',
    });
  });

  it('falls back to sentinels when the deploy vars were never injected', async () => {
    const body = await system('', { ENV: 'staging' } as Env);
    expect(body.version).toEqual({
      sha: 'unknown',
      deployed_at: '1970-01-01T00:00:00.000Z',
      environment: 'staging',
    });
  });

  it('reports an empty stats_cache as stale with null age, not as fresh', async () => {
    const body = await system();
    expect(body.stats_freshness).toEqual({ computed_at: null, age_hours: null, stale: true });
  });

  it('computes stats freshness against the injected clock', async () => {
    await t.db
      .insert(statsCache)
      .values({ key: 'home.total_products', value: 3, computedAt: '2026-08-13T01:00:00.000Z' });

    const body = await system();
    expect(body.stats_freshness).toEqual({
      computed_at: '2026-08-13T01:00:00.000Z',
      age_hours: 4,
      stale: false,
    });
  });

  it('ignores the non-home.* rows a promote keeps fresh (AECI-1509)', async () => {
    await t.db.insert(statsCache).values([
      { key: 'home.total_products', value: 3, computedAt: '2026-08-11T01:00:00.000Z' },
      {
        key: HOME_STATS_REFRESHED_KEY,
        value: { at: '2026-08-13T04:59:00.000Z' },
        computedAt: '2026-08-13T04:59:00.000Z',
      },
    ]);

    const body = await system();
    expect(body.stats_freshness).toMatchObject({
      computed_at: '2026-08-11T01:00:00.000Z',
      stale: true,
    });
  });

  it('stamps generated_at from the injected clock and reports a live source', async () => {
    const body = await system();
    expect(body.generated_at).toBe(NOW.toISOString());
    expect(body.source).toBe('live');
  });
});
