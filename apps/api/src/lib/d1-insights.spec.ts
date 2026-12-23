import { describe, expect, it, vi } from 'vitest';

import {
  D1_BUDGET_MIN_RUNS,
  D1_READ_BUDGET_ROWS,
  allowlistEntryFor,
  evaluateD1Insights,
  fetchD1Insights,
  previousWeekWindow,
  queryForLog,
  type D1InsightsData,
  type D1QueryGroup,
} from './d1-insights';

const CREDS = { apiToken: 't', accountId: 'acct', databaseId: 'db' };
const WINDOW = previousWeekWindow(new Date('2026-12-07T02:30:00Z'));

const group = (query: string, runs: number, avg: number): D1QueryGroup => ({
  query,
  runs,
  rowsRead: runs * avg,
  rowsWritten: 0,
  durationMs: 1,
  avgRowsRead: avg,
});

const data = (queries: D1QueryGroup[], thisWeek = 100, lastWeek = 100): D1InsightsData => ({
  queries,
  rowsReadThisWeek: thisWeek,
  rowsReadLastWeek: lastWeek,
  readQueriesThisWeek: 10,
});

describe('previousWeekWindow', () => {
  it('covers the seven whole UTC days before the run, and the seven before those', () => {
    expect(WINDOW).toEqual({
      startIso: '2026-11-30T00:00:00.000Z',
      endIso: '2026-12-07T00:00:00.000Z',
      previousStartIso: '2026-11-23T00:00:00.000Z',
    });
  });
});

describe('evaluateD1Insights', () => {
  it('flags a read over budget that runs often enough and is not allowlisted', () => {
    const heavy = group('select "id", "slug" from "vendors" order by "name"', 66, 9_879);
    const result = evaluateD1Insights(data([heavy]));
    expect(result.overBudget).toEqual([heavy]);
  });

  it('holds a read at exactly the budget, and one run below the minimum, under budget', () => {
    const atBudget = group('select * from "products"', 50, D1_READ_BUDGET_ROWS);
    const rare = group('select * from "products" where 1', D1_BUDGET_MIN_RUNS - 1, 500_000);
    expect(evaluateD1Insights(data([atBudget, rare])).overBudget).toEqual([]);
  });

  it('does not hold writes to the read budget', () => {
    const recount = group(
      'update "taxonomy_audiences" set "product_count" = (select 1)',
      172,
      122_301,
    );
    expect(evaluateD1Insights(data([recount])).overBudget).toEqual([]);
  });

  it('exempts allowlisted reads, matching across case and whitespace', () => {
    const analytics = group(
      'WITH "attributable_views" AS (SELECT "product_id"\n   FROM "page_views" WHERE 1)',
      106,
      421_367,
    );
    const sitemap = group('select min(a,  b), max(a, b) from (select 1)', 48, 16_863);
    expect(allowlistEntryFor(analytics.query)?.reason).toMatch(/AECI-2379/);
    expect(evaluateD1Insights(data([analytics])).overBudget).toEqual([]);
    // A fragment that differs in more than whitespace is not a match.
    expect(allowlistEntryFor('select min(a, c) from t')).toBeUndefined();
    expect(allowlistEntryFor(sitemap.query)?.reason).toMatch(/listCatalogUrls/);
  });

  it('exempts the two background reads AECI-2393 found, and not the public vendor list', () => {
    // Production SQL text, trimmed (the weekly report, 2026-12).
    const category = group(
      'select "id", (select json_array((select coalesce(json_group_array(json_array("category_id")), json_array()) as "data" from "product_categories" "integrations_sourceProduct_productCategories" where 1)) as "data") as "sourceProduct" from "integrations" "integrations"',
      133,
      24_911,
    );
    const algoliaVendors = group(
      'select "id", "slug", "website", "promotion_status", "hidden_at", "updated_at", (SELECT count(*) FROM product_vendors pv JOIN products vp ON vp.id = pv.product_id WHERE 1) as "product_count" from "vendors" "vendors" where "vendors"."id" in (?, ?)',
      66,
      9_879,
    );
    expect(allowlistEntryFor(category.query)?.reason).toMatch(/computeMostActiveCategory/);
    expect(allowlistEntryFor(algoliaVendors.query)?.reason).toMatch(/buildVendorRequests/);
    expect(evaluateD1Insights(data([category, algoliaVendors])).overBudget).toEqual([]);
    // The public vendor list selects no `promotion_status`, so it stays on the budget.
    expect(
      allowlistEntryFor(
        'select "id", "slug", "created_at", "updated_at", (SELECT count(*) FROM product_vendors pv JOIN products vp ON 1) as "product_count" from "vendors" "vendors"',
      ),
    ).toBeUndefined();
    // The live count is not allowlisted. `GET /api/integrations` sent it until AECI-2394 retired it.
    expect(
      allowlistEntryFor(
        'select count(*) from "integrations" where ("integrations"."retired_at" is null)',
      ),
    ).toBeUndefined();
  });

  it('exempts the three operator reads AECI-2475 found, with their production text', () => {
    // Shapes copied from the 2026-12-10 production run, trimmed.
    const tableCounts =
      'SELECT \'acceptance_chain_exports\' AS t, COUNT(*) AS n, 0 AS e FROM "acceptance_chain_exports" UNION ALL SELECT \'acceptance_chain_rows\' AS t, COUNT(*) AS n, 0 AS e FROM "acceptance_chain_rows"';
    const recrawlTotal = 'select count(*) from "recrawl_submissions"';
    const datatoolBytes =
      'SELECT count(*) AS n, coalesce(sum(coalesce(length("id"),0)+coalesce(length("slug"),0)),0) AS bytes FROM "connector_catalog_surfaces"';
    const datatoolRows = 'SELECT count(*) AS n, 0 AS bytes FROM "connector_catalogs"';
    expect(allowlistEntryFor(tableCounts)?.reason).toMatch(/tableCounts/);
    expect(allowlistEntryFor(recrawlTotal)?.reason).toMatch(/admin-reindex/);
    expect(allowlistEntryFor(datatoolBytes)?.reason).toMatch(/datatool/);
    expect(allowlistEntryFor(datatoolRows)?.reason).toMatch(/datatool/);
    // A public count over a catalog table is still on the budget.
    expect(allowlistEntryFor('select count(*) from "products" where 1')).toBeUndefined();
    const evaluation = evaluateD1Insights(
      data([tableCounts, recrawlTotal, datatoolBytes].map((q) => group(q, 20, 13_000))),
    );
    expect(evaluation.overBudget).toEqual([]);
  });

  it('exempts the background reads AECI-2534 found, with their production text', () => {
    // Copied from the 2026-12-14 run on all three envs, trimmed at the log's cut.
    const detectors =
      'select "id", "integration_id", "direction", "origin", (select json_array("slug", "name") as "data" from (select * from "taxonomy_data_objects" "claims_dataObject" where "claims_dataObject"."id" = "claims"."data_object_id" limit ?) "claims_dataObject") as "dataObject", (select json_array("id", "mechanism_name", "source_product_id", "target_product_id", "mechanism_kind", "powered_by_product_id", (select 1))';
    const promotedEdges =
      '"integrations"."source_product_id" in (select "id" from "products" where "products"."promotion_status" = ?) and "integrations"."target_product_id" in (select "id" from "products" where "products"."promotion_status" = ?) and ("integrations"."retired_at" is null)';
    const driftCount = `select count(*) from "integrations" where (${promotedEdges})`;
    const driftIds = `select "id" from "integrations" where (${promotedEdges})`;
    const reconcileScript = `SELECT i."id" AS id FROM "integrations" i
  WHERE i."source_product_id" IN (SELECT "id" FROM "products" WHERE "promotion_status" = 'promoted')`;
    const productViews =
      'select "product_id", sum("views") from "page_view_product_daily" where ("page_view_product_daily"."day" >= ?) group by "page_view_product_daily"."product_id"';
    const datatoolCopy =
      'SELECT rowid AS __rid, * FROM "recrawl_submission_causes" WHERE rowid > ? ORDER BY rowid LIMIT ?';
    const strandAudit =
      'SELECT c.integration_id AS integration_id, count(*) AS n FROM attestations a JOIN claims c ON c.id = a.claim_id WHERE c.integration_id IS NOT NULL GROUP BY c.integration_id';
    expect(allowlistEntryFor(detectors)?.reason).toMatch(/attestation-detectors/);
    expect(allowlistEntryFor(driftCount)?.reason).toMatch(/algolia-drift-deps/);
    expect(allowlistEntryFor(driftIds)?.reason).toMatch(/algolia-drift-deps/);
    expect(allowlistEntryFor(reconcileScript)?.reason).toMatch(/reconcile-algolia-drift/);
    expect(allowlistEntryFor(productViews)?.reason).toMatch(/countProductViewsSince/);
    expect(allowlistEntryFor(datatoolCopy)?.reason).toMatch(/datatool/);
    expect(allowlistEntryFor(strandAudit)?.reason).toMatch(/stranded-row-audit/);
    const evaluation = evaluateD1Insights(
      data(
        [
          detectors,
          driftCount,
          driftIds,
          reconcileScript,
          productViews,
          datatoolCopy,
          strandAudit,
        ].map((q) => group(q, 10, 12_000)),
      ),
    );
    expect(evaluation.overBudget).toEqual([]);
    // A public claim read without the detector's integration columns stays on the budget.
    expect(
      allowlistEntryFor(
        'select "id", "origin", (select json_array("slug", "name") as "data" from (select * from "taxonomy_data_objects" "claims_dataObject" where 1) "claims_dataObject") as "dataObject" from "claims"',
      ),
    ).toBeUndefined();
  });

  it('reports growth, and flags it only above 1.5', () => {
    expect(evaluateD1Insights(data([], 150, 100))).toMatchObject({
      growth: 1.5,
      growthOverLimit: false,
    });
    expect(evaluateD1Insights(data([], 151, 100)).growthOverLimit).toBe(true);
  });

  it('reports no growth when last week read nothing', () => {
    expect(evaluateD1Insights(data([], 10, 0))).toMatchObject({
      growth: null,
      growthOverLimit: false,
    });
  });
});

describe('fetchD1Insights', () => {
  const ok = (body: unknown, status = 200) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it('refuses to call Cloudflare without every credential', async () => {
    const fetchImpl = vi.fn();
    const outcome = await fetchD1Insights(fetchImpl, { ...CREDS, databaseId: undefined }, WINDOW);
    expect(outcome).toEqual({ ok: false, message: 'cf_credentials_missing' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends the window and ids, and maps groups and both weeks', async () => {
    const fetchImpl = ok({
      data: {
        viewer: {
          accounts: [
            {
              queries: [
                {
                  count: 4,
                  sum: { rowsRead: 40_000, rowsWritten: 0, queryDurationMs: 12.5 },
                  dimensions: { query: 'select 1' },
                },
              ],
              thisWeek: [{ sum: { rowsRead: 300, readQueries: 7 } }, { sum: { rowsRead: 100 } }],
              lastWeek: [{ sum: { rowsRead: 250 } }],
            },
          ],
        },
      },
    });
    const outcome = await fetchD1Insights(fetchImpl, CREDS, WINDOW);
    expect(outcome).toEqual({
      ok: true,
      queries: [
        {
          query: 'select 1',
          runs: 4,
          rowsRead: 40_000,
          rowsWritten: 0,
          durationMs: 12.5,
          avgRowsRead: 10_000,
        },
      ],
      rowsReadThisWeek: 400,
      rowsReadLastWeek: 250,
      readQueriesThisWeek: 7,
    });
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(init.headers.authorization).toBe('Bearer t');
    const body = JSON.parse(init.body as string);
    expect(body.variables).toEqual({
      account: 'acct',
      db: 'db',
      start: '2026-11-30T00:00:00.000Z',
      end: '2026-12-07T00:00:00.000Z',
      startDate: '2026-11-30',
      endDate: '2026-12-07',
      prevStartDate: '2026-11-23',
    });
    expect(body.query).toContain('d1QueriesAdaptiveGroups');
    expect(body.query).toContain('d1AnalyticsAdaptiveGroups');
  });

  it('returns a GraphQL error carried on a 200 as a failure', async () => {
    const outcome = await fetchD1Insights(
      ok({ data: null, errors: [{ message: 'not authorized for that account' }] }),
      CREDS,
      WINDOW,
    );
    expect(outcome).toEqual({ ok: false, message: 'not authorized for that account' });
  });

  it('returns a non-2xx without a JSON body as a failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('<html>', { status: 502 }));
    expect(await fetchD1Insights(fetchImpl, CREDS, WINDOW)).toEqual({
      ok: false,
      message: 'cf_http_502',
    });
  });

  it('returns a network error as a failure instead of throwing', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('connection reset'));
    expect(await fetchD1Insights(fetchImpl, CREDS, WINDOW)).toEqual({
      ok: false,
      message: 'connection reset',
    });
  });
});

describe('queryForLog', () => {
  it('collapses whitespace and cuts long SQL', () => {
    expect(queryForLog('select\n   1')).toBe('select 1');
    expect(queryForLog("select id from profiles where email = 'a@b.test' or note = 'it''s'")).toBe(
      'select id from profiles where email = ? or note = ?',
    );
    expect(queryForLog(`select ${'x'.repeat(500)}`)).toHaveLength(401);
  });
});
