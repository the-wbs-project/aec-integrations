// purge-tags.mjs — the edge-cache tags a retraction run must purge, and the call that
// purges them (AECI-2352).
//
// Before AECI-2352 the run printed "POST /admin/purge with the tags the README lists" and
// left the operator to build the list by hand. A module page carries its platform's
// `product:` tag, so a missed endpoint left a stale row on every module page of that
// platform (`STAGE_1_5_SPEC.md` §14.12). The run now derives the list itself and calls
// `POST /admin/purge` on the tier, the way `ops:rename-slug` does. Without
// `ADMIN_PURGE_TOKEN` in the shell it prints the exact calls instead.
//
// `retractionPurgeTags` and `purgeSlugsSql` are pure, and are tested by
// `apps/api/src/test/retraction-consumer-repair.spec.ts`, because `scripts/ops/**` has no
// test harness of its own.

import { sqlIdList } from './derived-repair.mjs';

/** The SSR host of each remote tier. A copy of `TIER_HOSTS` in `apps/api/src/lib/rename-slug.ts`. */
export const TIER_HOSTS = {
  staging: 'https://staging.aecintegrations.com',
  demo: 'https://demo.aecintegrations.com',
  production: 'https://www.aecintegrations.com',
};

/**
 * Tags per request. `POST /admin/purge` accepts 500, but Workers Cache takes at most 100
 * operations a `ctx.cache.purge()` call (`CACHE_STRATEGY.md` §1). At 100 a request is one
 * call, so a failed request names exactly the tags that were not purged.
 */
export const PURGE_TAGS_PER_REQUEST = 100;

/**
 * The slugs behind the product and vendor tags: every product on a deleted row (both
 * endpoints and the connector), and every vendor of those products. The vendors are the
 * ones `vendorStampSql` stamps, because each vendor page shows a count the delete moved.
 * Read after the deletes: the products and vendors themselves are never deleted.
 */
export function purgeSlugsSql(productIds) {
  if (productIds.length === 0) return null;
  const ph = sqlIdList(productIds);
  return (
    `SELECT 'product' AS kind, p."slug" AS slug FROM "products" p WHERE p."id" IN (${ph}) ` +
    `UNION SELECT 'vendor' AS kind, v."slug" AS slug FROM "vendors" v ` +
    `JOIN "product_vendors" pv ON pv."vendor_id" = v."id" WHERE pv."product_id" IN (${ph})`
  );
}

/** `pair:{min}__{max}`. A copy of `pairCacheTag` in `apps/api/src/routes/promote-pair.ts`. */
export function pairTag(a, b) {
  const [min, max] = a <= b ? [a, b] : [b, a];
  return `pair:${min}__${max}`;
}

/**
 * Every tag the run must purge, sorted and without repeats:
 * `product:` for both endpoints and the connector, `vendor:` for their vendors, and
 * `pair:` for each deleted row's pair page. `deletedRows` are the plan rows the run
 * deleted (`aSlug`, `bSlug`). `slugRows` is what `purgeSlugsSql` read.
 */
export function retractionPurgeTags(deletedRows, slugRows) {
  const tags = new Set();
  for (const { kind, slug } of slugRows) {
    if (slug && (kind === 'product' || kind === 'vendor')) tags.add(`${kind}:${slug}`);
  }
  for (const row of deletedRows) {
    if (row.aSlug && row.bSlug) tags.add(pairTag(String(row.aSlug), String(row.bSlug)));
  }
  return [...tags].sort();
}

/** The tags in request-sized groups. */
export function purgeRequests(tags) {
  const out = [];
  for (let i = 0; i < tags.length; i += PURGE_TAGS_PER_REQUEST) {
    out.push(tags.slice(i, i + PURGE_TAGS_PER_REQUEST));
  }
  return out;
}

/** The `curl` an operator runs for one group, when the run could not purge it. */
export function purgeCommand(envName, tags) {
  return (
    `curl -sS -X POST '${TIER_HOSTS[envName]}/admin/purge?source=ops-retraction-consumer' ` +
    `-H "authorization: Bearer $ADMIN_PURGE_TOKEN" -H 'content-type: application/json' ` +
    `--data '${JSON.stringify({ tags })}'`
  );
}

/**
 * `POST /admin/purge` on the tier, one request per group. Returns the groups that were not
 * purged, so the report can print their calls. Staging and demo sit behind Cloudflare
 * Access, so they also need `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
 */
export async function purgeTier(envName, tags, { fetchImpl = fetch, env = process.env } = {}) {
  const groups = purgeRequests(tags);
  const host = TIER_HOSTS[envName];
  if (!host || !env.ADMIN_PURGE_TOKEN) return groups;
  const headers = {
    authorization: `Bearer ${env.ADMIN_PURGE_TOKEN}`,
    'content-type': 'application/json',
  };
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers['cf-access-client-id'] = env.CF_ACCESS_CLIENT_ID;
    headers['cf-access-client-secret'] = env.CF_ACCESS_CLIENT_SECRET;
  }
  const failed = [];
  for (const group of groups) {
    try {
      const res = await fetchImpl(`${host}/admin/purge?source=ops-retraction-consumer`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tags: group }),
      });
      // Read the body either way, so the connection is released.
      const text = await res.text();
      if (res.status !== 200) {
        console.error(`✗ Cache: POST /admin/purge answered ${res.status}. ${text.slice(0, 300)}`);
        failed.push(group);
      }
    } catch (err) {
      console.error(`✗ Cache: POST /admin/purge failed. ${err?.message ?? err}`);
      failed.push(group);
    }
  }
  return failed;
}
