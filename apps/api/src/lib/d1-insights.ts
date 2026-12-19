/**
 * Weekly D1 query-cost report (AECI-2264, `docs/OBSERVABILITY.md` "D1 query cost").
 *
 * On 2026-11-27 the taxonomy list reads were 82% of all rows read on production, and
 * nothing watched query cost, only errors. This reads the same Cloudflare GraphQL
 * datasets `wrangler d1 insights` reads, for the last seven whole UTC days, and turns
 * them into two alertable numbers:
 *
 * - `overBudget`: read queries that average more than {@link D1_READ_BUDGET_ROWS} rows
 *   per run, run at least {@link D1_BUDGET_MIN_RUNS} times, and are not on
 *   {@link D1_BUDGET_ALLOWLIST}.
 * - `growth`: total rows read this week over last week. Over
 *   {@link D1_WEEKLY_GROWTH_LIMIT} is the alert.
 *
 * The stats carry the SQL text only, never the request that ran it, so "public read"
 * cannot be read off a query. The budget therefore holds every read to 5,000 rows and
 * names its exceptions here, each with the reason it is not a public read (Chris's
 * ruling on AECI-2264, 2026-12-04). A new heavy read alerts until it is fixed or
 * listed.
 *
 * Pure transport plus pure evaluation. The fetch never throws: every failure comes
 * back as `{ ok: false }`, so the cron logs it and no-ops. The response body is read
 * on every path.
 */

export const D1_READ_BUDGET_ROWS = 5_000;
/** One-off operator queries run once or twice. A daily cron runs seven times. */
export const D1_BUDGET_MIN_RUNS = 5;
export const D1_WEEKLY_GROWTH_LIMIT = 1.5;
/** Query groups fetched, by total rows read. Enough to reach past the top heavy reads. */
export const D1_INSIGHTS_QUERY_LIMIT = 100;
/** Query groups logged to PostHog per run, by total rows read. */
export const D1_INSIGHTS_REPORT_TOP = 15;
/** SQL text kept in a log line. */
const QUERY_TEXT_MAX = 400;

/**
 * Reads the budget does not cover. `match` is a lowercase fragment of the
 * whitespace-collapsed, lowercased SQL. Every entry says why it is not a public read.
 * Add one only with that reason, and prefer fixing the query.
 */
export const D1_BUDGET_ALLOWLIST: ReadonlyArray<{ match: string; reason: string }> = [
  {
    match: '"page_views"',
    reason:
      'Analytics table. Read by the cron rollups, the admin traffic panels, the admin ' +
      'Insights Performance reads (lib/vendor-performance*.ts, AECI-940), home-stats and ' +
      'account erasure, never by a public read handler. The home-stats view rankings run ' +
      'on the 07:00 cron only since AECI-2379: 7 runs a week, not 113. Since AECI-2262 they ' +
      'read closed days from page_view_product_daily, and the 00:45 traffic-classify run ' +
      'rebuilds that rollup from the last 32 days.',
  },
  {
    match: '"page_view_classifications"',
    reason: 'Analytics table. Read by the traffic-classify cron and the admin panels only.',
  },
  {
    match: 'audit_log',
    reason: 'Operator table. Read by admin screens and ops scripts only.',
  },
  {
    match: '"job_runs"',
    reason: 'Operator table. Read by the System screen and the retention prune only.',
  },
  {
    match: 'select min(a, b), max(a, b)',
    reason: 'listCatalogUrls (lib/catalog-urls.ts): the sitemap and SEO build, in the background.',
  },
  {
    match: 'stored_integration_count',
    reason: 'The daily count reconciler (scripts/reconcile-product-counts.ts), run from CI.',
  },
  {
    match: 'count(distinct "anchor_id") from "claims"',
    reason: 'The admin catalog overview (lib/admin-catalog.ts), behind requireAdmin().',
  },
  {
    match: '"integrations_sourceproduct_productcategories"',
    reason:
      'computeMostActiveCategory (lib/home-stats.ts): every live edge with its endpoint ' +
      'categories, once per debounced home-stats run and the daily cron. Its size is the ' +
      'catalog by definition. Never on a request (AECI-2393).',
  },
  {
    match:
      '"promotion_status", "hidden_at", "updated_at", (select count(*) from product_vendors pv',
    reason:
      'buildVendorRequests (lib/algolia-sync.ts): the Algolia vendor records, with each ' +
      "vendor's reach count, after a promote or a vendor write. A queue job, never a " +
      'public read. The public vendor reads select other columns (AECI-2393).',
  },
  {
    match: 'as t, count(*) as n, 0 as e from',
    reason:
      'tableCounts (routes/admin-system.ts): the exact row count of every table, one ' +
      'UNION ALL per chunk, on the /admin/system screen behind requireAdmin() (AECI-2475).',
  },
  {
    match: 'select count(*) from "recrawl_submissions"',
    reason:
      'The recrawl history total on /admin/reindex (routes/admin-reindex.ts), behind ' +
      'requireAdmin(). Its size is the submission log (AECI-2475).',
  },
  {
    match: 'as bytes from "',
    reason:
      'measure (apps/datatool/src/copy.ts): count(*) and summed column bytes per table, ' +
      'run by the Access-gated datatool before an env-to-env copy. Operator-only (AECI-2475).',
  },
  {
    match:
      '"claims_dataobject") as "dataobject", (select json_array("id", "mechanism_name", ' +
      '"source_product_id", "target_product_id", "mechanism_kind", "powered_by_product_id",',
    reason:
      'The attestation detector sweep (lib/attestation-detectors.ts): every vendor-attested ' +
      'claim on a live integration, with its endpoints. The daily cron only (AECI-2534).',
  },
  {
    match:
      '"source_product_id" in (select "id" from "products" where "products"."promotion_status" = ?) ' +
      'and "integrations"."target_product_id" in (select "id" from "products" where ' +
      '"products"."promotion_status" = ?)',
    reason:
      'Algolia index membership, both endpoints promoted: the 09:00 drift check and orphan ' +
      'sweep (lib/algolia-drift-deps.ts) and the sync job (lib/algolia-sync.ts). Background ' +
      'only. Must keep the sync rule byte for byte, so it is listed, not rewritten (AECI-2534).',
  },
  {
    match: 'select i."id" as id from "integrations" i where',
    reason:
      'scripts/reconcile-algolia-drift.ts: the post-deploy Algolia check deploy.yml runs ' +
      'from CI, once per deploy (AECI-2534).',
  },
  {
    match: 'from "page_view_product_daily"',
    reason:
      'Analytics rollup of page_views. Read by the home-stats view rankings on the 07:00 ' +
      'cron (countProductViewsSince, lib/page-view-product-daily.ts), never by a request ' +
      '(AECI-2534).',
  },
  {
    match: 'select rowid as __rid, * from "',
    reason:
      'readPages (apps/datatool/src/copy.ts): the chunked row read of an env-to-env copy in ' +
      'the Access-gated datatool. Operator-only (AECI-2534).',
  },
  {
    match: 'count(*) as n from attestations a join claims c on c.id = a.claim_id',
    reason:
      'scripts/ops/2026-09-stranded-row-audit/audit.mjs: the daily promote strand audit, ' +
      'run from GitHub Actions (AECI-2534).',
  },
];

export type D1InsightsCredentials = {
  apiToken: string | undefined;
  accountId: string | undefined;
  databaseId: string | undefined;
};

export type D1InsightsWindow = {
  /** Inclusive start of this week, a UTC midnight (ISO). */
  startIso: string;
  /** Exclusive end of this week, a UTC midnight (ISO). */
  endIso: string;
  /** Inclusive start of last week, a UTC midnight (ISO). */
  previousStartIso: string;
};

export type D1QueryGroup = {
  query: string;
  runs: number;
  rowsRead: number;
  rowsWritten: number;
  durationMs: number;
  avgRowsRead: number;
};

export type D1InsightsData = {
  queries: D1QueryGroup[];
  rowsReadThisWeek: number;
  rowsReadLastWeek: number;
  readQueriesThisWeek: number;
};

export type D1InsightsOutcome = ({ ok: true } & D1InsightsData) | { ok: false; message: string };

const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';

const D1_INSIGHTS_QUERY = `query D1WeeklyInsights($account: String!, $db: String!, $start: Time!, $end: Time!, $startDate: Date!, $endDate: Date!, $prevStartDate: Date!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      queries: d1QueriesAdaptiveGroups(
        limit: ${D1_INSIGHTS_QUERY_LIMIT}
        filter: { datetimeHour_geq: $start, datetimeHour_lt: $end, databaseId: $db }
        orderBy: [sum_rowsRead_DESC]
      ) {
        count
        sum { rowsRead rowsWritten queryDurationMs }
        dimensions { query }
      }
      thisWeek: d1AnalyticsAdaptiveGroups(
        limit: 10
        filter: { date_geq: $startDate, date_lt: $endDate, databaseId: $db }
      ) {
        sum { rowsRead readQueries }
      }
      lastWeek: d1AnalyticsAdaptiveGroups(
        limit: 10
        filter: { date_geq: $prevStartDate, date_lt: $startDate, databaseId: $db }
      ) {
        sum { rowsRead }
      }
    }
  }
}`;

type Totals = Array<{ sum?: { rowsRead?: number; readQueries?: number } }>;
type GraphQLResponse = {
  data?: {
    viewer?: {
      accounts?: Array<{
        queries?: Array<{
          count?: number;
          sum?: { rowsRead?: number; rowsWritten?: number; queryDurationMs?: number };
          dimensions?: { query?: string };
        }>;
        thisWeek?: Totals;
        lastWeek?: Totals;
      }>;
    };
  };
  errors?: Array<{ message?: string }>;
};

/** The seven whole UTC days before `now`'s UTC midnight, and the seven before those. */
export function previousWeekWindow(now: Date): D1InsightsWindow {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const day = 24 * 60 * 60 * 1000;
  return {
    startIso: new Date(end - 7 * day).toISOString(),
    endIso: new Date(end).toISOString(),
    previousStartIso: new Date(end - 14 * day).toISOString(),
  };
}

const sumOf = (rows: Totals | undefined, key: 'rowsRead' | 'readQueries') =>
  (rows ?? []).reduce((total, r) => total + (r.sum?.[key] ?? 0), 0);

/** Fetch this week's top queries and both weeks' totals. Never throws. */
export async function fetchD1Insights(
  fetchImpl: typeof fetch,
  creds: D1InsightsCredentials,
  window: D1InsightsWindow,
): Promise<D1InsightsOutcome> {
  if (!creds.apiToken || !creds.accountId || !creds.databaseId) {
    return { ok: false, message: 'cf_credentials_missing' };
  }
  try {
    const res = await fetchImpl(GRAPHQL_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${creds.apiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        query: D1_INSIGHTS_QUERY,
        variables: {
          account: creds.accountId,
          db: creds.databaseId,
          start: window.startIso,
          end: window.endIso,
          startDate: window.startIso.slice(0, 10),
          endDate: window.endIso.slice(0, 10),
          prevStartDate: window.previousStartIso.slice(0, 10),
        },
      }),
    });
    // Read the body on every path, so a failed call releases its connection.
    let body: GraphQLResponse | undefined;
    try {
      body = (await res.json()) as GraphQLResponse;
    } catch {
      body = undefined;
    }
    const errors = body?.errors
      ?.map((e) => e.message)
      .filter(Boolean)
      .join('; ');
    if (!res.ok) return { ok: false, message: errors || `cf_http_${res.status}` };
    if (errors) return { ok: false, message: errors };
    const account = body?.data?.viewer?.accounts?.[0];
    if (!account) return { ok: false, message: 'cf_no_account_data' };

    const queries = (account.queries ?? []).map((g) => {
      const runs = g.count ?? 0;
      const rowsRead = g.sum?.rowsRead ?? 0;
      return {
        query: g.dimensions?.query ?? '',
        runs,
        rowsRead,
        rowsWritten: g.sum?.rowsWritten ?? 0,
        durationMs: g.sum?.queryDurationMs ?? 0,
        avgRowsRead: runs > 0 ? rowsRead / runs : 0,
      };
    });
    return {
      ok: true,
      queries,
      rowsReadThisWeek: sumOf(account.thisWeek, 'rowsRead'),
      rowsReadLastWeek: sumOf(account.lastWeek, 'rowsRead'),
      readQueriesThisWeek: sumOf(account.thisWeek, 'readQueries'),
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'cf_network_error' };
  }
}

/** Lowercased, whitespace collapsed: the form the allowlist matches against. */
export function normaliseQuery(query: string): string {
  return query.replace(/\s+/g, ' ').trim().toLowerCase();
}

const isRead = (normalised: string) => /^(select|with)\b/.test(normalised);

/** The allowlist entry that exempts this query, if any. */
export function allowlistEntryFor(query: string): (typeof D1_BUDGET_ALLOWLIST)[number] | undefined {
  const q = normaliseQuery(query);
  return D1_BUDGET_ALLOWLIST.find((entry) => q.includes(entry.match));
}

export type D1InsightsEvaluation = {
  overBudget: D1QueryGroup[];
  /** This week's rows read over last week's. Null when last week read nothing. */
  growth: number | null;
  growthOverLimit: boolean;
};

export function evaluateD1Insights(data: D1InsightsData): D1InsightsEvaluation {
  const overBudget = data.queries.filter((g) => {
    if (g.runs < D1_BUDGET_MIN_RUNS || g.avgRowsRead <= D1_READ_BUDGET_ROWS) return false;
    if (!isRead(normaliseQuery(g.query))) return false;
    return !allowlistEntryFor(g.query);
  });
  const growth = data.rowsReadLastWeek > 0 ? data.rowsReadThisWeek / data.rowsReadLastWeek : null;
  return {
    overBudget,
    growth,
    growthOverLimit: growth !== null && growth > D1_WEEKLY_GROWTH_LIMIT,
  };
}

/**
 * The SQL text for a log line: string literals replaced by `?`, whitespace collapsed,
 * cut to fit. App-built queries bind their values, but an operator's ad-hoc query can
 * carry a literal email or id, and that must not reach PostHog Logs.
 */
export function queryForLog(query: string): string {
  const q = query
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
  return q.length > QUERY_TEXT_MAX ? `${q.slice(0, QUERY_TEXT_MAX)}…` : q;
}
